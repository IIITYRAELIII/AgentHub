import { retainedReceiptUserDisplay, userDisplayText } from "../../domain/user-message-display.mjs";
import { responseAnnotationFields } from "../../domain/response-annotation-prompt.mjs";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { AsyncSqliteMutationQueue, sqliteContention } from "./async-sqlite-mutation-queue.mjs";
import { committedAnswerReferences } from "./ready-answer-index.mjs";
import { TaskSyncHistoryWriter } from "./task-sync-history-writer.mjs";
import { configureHistoryRecoveryChecks, saveHistoryRecoveryChecks } from "./history-recovery-checks.mjs";
import { TaskHistoryRecoveryReader } from "./task-history-recovery-reader.mjs";
import { TerminalProjectionReader } from "./terminal-projection-reader.mjs";
import { journalHistoryFingerprint } from "./terminal-history-proof.mjs";
import {
  chatResultWriter, configureChatResultIndex, readChatResultPage, readChatResultRevision,
} from "./chat-result-index.mjs";
import { configureChatResultChronology, writeChatResultChronology } from "./chat-result-chronology.mjs";
import { historyChronologyAnchors, historyTurnTimestamp, sqliteHistoryTimestamp } from "../../domain/history-chronology.mjs";

import { userTaskReferencePromptDetails } from "../../application/task-history.mjs";
import { MAX_MESSAGE_ATTACHMENTS } from "../../domain/attachment-files.mjs";
import { projectUserMessageAttachments } from "../../domain/task-board-task.mjs";
import { normalizedNativeTraceOrder, preserveRunActivityNativeOrder, retainPartialAnswerGroups } from "../../domain/run-activity.mjs";
import { catalogTaskKey } from "../../domain/task-catalog-identity.mjs";
import { CHAT_HISTORY_VISIBILITY } from "../../domain/history-page-visibility.mjs";
import { isCodexAutoCompactionTurnId } from "../../domain/codex-internal-turn.mjs";
import {
  mergeCanonicalUserMessages, mergedUserMessageSnapshotAuthority,
  rebaseActiveCodexUsers, userMessageSnapshotAuthority,
} from "../../domain/canonical-user-messages.mjs";
import { withoutClaudeManagedTranscriptDuplicates } from "../../domain/claude-transcript.mjs";
import { applyTerminalFailureFields, retainedTerminalFailure, terminalFailureFields, terminalFailureRevision } from "../../domain/provider-terminal-failure.mjs";
import { mergeTerminalResponseAttachments } from "../../domain/provider-run-terminal.mjs";
import {
  interstreamOriginAuthor,
  normalizeInterstreamOrigin,
} from "../../domain/interstream-message.mjs";
import { normalizedCodexResponseAnnotationReferences, normalizedResponseAnnotationTarget, preferredResponseAnnotationTarget, retainedResponseAnnotationTarget } from "../../domain/codex-response-annotation.mjs";
import { normalizedResponseAnnotations, normalizedResponseAnnotationItemId } from "../../domain/response-annotation-source.mjs";
import {
  durableUserCommandItemId,
  indexedDurableMessageMetadata,
  indexedDurableMessageMetadataWithEvidence,
  withDurableMessageMetadata,
} from "../../domain/stream-message-pin.mjs";

const FORMAT_VERSION = 1;
const TASK_SCHEMA_VERSION = 16;
const MODEL_BACKFILL_VERSION = "1";
const SUBAGENT_MODEL_BACKFILL_VERSION = "1";
const SEARCH_BACKFILL_VERSION = "5";
const TERMINAL_HISTORY_BACKFILL_VERSION = "4";
const TERMINAL_USER_RECOVERY_VERSION = 3;
const DEFAULT_HISTORY_LIMIT = 50;
const STORED_HISTORY_ANSWER_CHARS = 40_000;
const STORED_HISTORY_USER_MESSAGE_CHARS = 12_000;
const DEFAULT_RUNNING_FRESHNESS_MS = 10 * 60 * 1000;
const DEFAULT_TASK_LIMIT = 1_000;
const TERMINAL_IDENTITY_RECOVERY_LIMIT = 200;
const TERMINAL_IDENTITY_RECOVERY_PAYLOAD_MAX_BYTES = 2 * 1024 * 1024;
const TERMINAL_IDENTITY_RECOVERY_TOTAL_BYTES = 4 * 1024 * 1024;
const TERMINAL_IDENTITY_RECOVERY_INSPECTION_BYTES = 8 * 1024 * 1024;
const RETAINED_ROLLOUT_LOOKUPS_PER_PAGE = 2;
const RETAINED_ROLLOUT_RETRY_MS = 60_000;
const RETAINED_ROLLOUT_RETRY_LIMIT = 128;

function cleanText(value, limit) {
  return String(value ?? "").trim().slice(0, limit);
}

function persistedCodexSubagentAuthor(model) {
  const value = cleanText(model, 100);
  if (!value) return "Субагент (модель неизвестна)";
  const family = /(?:^|[-_/])(sol|terra|luna)(?:$|[-_/])/iu.exec(value)?.[1];
  const name = family
    ? `${family[0].toUpperCase()}${family.slice(1).toLowerCase()}`
    : value.replace(/^gpt-/iu, "GPT-");
  return `Субагент (${name})`;
}

function cleanAttachments(attachments) {
  let files = 0;
  let taskReferences = 0;
  return (Array.isArray(attachments) ? attachments.slice() : [])
    .reverse()
    .filter((attachment) => attachment?.kind === "task" ? ++taskReferences <= 8 : ++files <= MAX_MESSAGE_ATTACHMENTS)
    .reverse()
    .flatMap((attachment) => {
      if (attachment?.kind === "task") {
        const taskId = cleanText(attachment.taskId, 300);
        if (!taskId) return [];
        return [{
          kind: "task",
          taskId,
          title: cleanText(attachment.title, 160) || "Task",
          workflowStatus: cleanText(attachment.workflowStatus, 40) || "new",
          workspaceId: cleanText(attachment.workspaceId, 300) || null,
          intent: cleanText(attachment.intent, 20) || "context",
        }];
      }
      const id = cleanText(attachment?.id, 300);
      return id ? [{
        id,
        name: cleanText(attachment?.name, 300),
        type: cleanText(attachment?.type, 100),
      }] : [];
    });
}

function cleanResponseAnnotations(annotations) {
  return normalizedResponseAnnotations(annotations);
}

function storedUserAnnotationFields(row, provider, clientUserMessageId) {
  let stored;
  try { stored = JSON.parse(row.response_annotations_json); } catch { /* Corrupt metadata is omitted. */ }
  const explicit = stored?.version === 1 && Array.isArray(stored.annotations);
  // Old rows encoded both omission and an empty array as []. Only a complete
  // container in this exact user row can restore the old unstamped projection.
  // Retire this compatibility when pre-versioned rows no longer need to open.
  const annotations = explicit ? stored.annotations : Array.isArray(stored) && stored.length ? stored : undefined;
  return responseAnnotationFields({
    responseAnnotations: annotations,
    responseAnnotationRequest: row.response_annotation_request || undefined,
  }, provider === "codex" && clientUserMessageId ? row.text : "");
}

function cleanResponseAnnotationReferences(references) {
  return normalizedCodexResponseAnnotationReferences(references);
}

function storedResponseAnnotationReferences(value) {
  try {
    const parsed = JSON.parse(String(value));
    const explicit = parsed?.version === 1 && Array.isArray(parsed.references);
    const references = cleanResponseAnnotationReferences(explicit ? parsed.references : parsed);
    // Old rows wrote [] for both missing and empty metadata. Keep that legacy
    // enrichment boundary; new explicit empty pairs use the existing column's
    // versioned JSON form, without a startup rewrite or another state owner.
    return explicit || references.length ? references : null;
  } catch { return null; }
}

function cleanActivities(activities) {
  return (Array.isArray(activities) ? activities : [])
    .map((activity) => ({
      id: cleanText(activity?.id, 200),
      type: cleanText(activity?.type, 40),
      label: cleanText(activity?.label, 500),
      detail: cleanText(activity?.detail, 4_000),
      status: cleanText(activity?.status, 40),
      ...(activity?.time ? { time: cleanText(activity.time, 80) } : {}),
      ...(normalizedResponseAnnotationItemId(activity?.sourceItemId)
        ? { sourceItemId: normalizedResponseAnnotationItemId(activity.sourceItemId) } : {}),
      ...(normalizedResponseAnnotationTarget(activity?.exchangeAfterUser)
        ? { exchangeAfterUser: normalizedResponseAnnotationTarget(activity.exchangeAfterUser) } : {}),
      ...(normalizedNativeTraceOrder(activity?.nativeOrder)
        ? { nativeOrder: normalizedNativeTraceOrder(activity.nativeOrder) } : {}),
    }))
    .filter((activity) => activity.id || activity.label);
}

function cleanActivityGroups(groups) {
  return (Array.isArray(groups) ? groups : []).flatMap((group, index) => {
    const reasoning = cleanText(group?.reasoning, 40_000);
    const activities = cleanActivities(group?.activities);
    if (!reasoning && !activities.length) return [];
    return [{
      id: cleanText(group?.id, 300) || `group:${index}`,
      ...(normalizedResponseAnnotationTarget(group?.responseAnnotationTarget)
        ? { responseAnnotationTarget: normalizedResponseAnnotationTarget(group.responseAnnotationTarget) } : {}),
      ...(Object.hasOwn(group ?? {}, "exchangeAfterUser")
        ? { exchangeAfterUser: normalizedResponseAnnotationTarget(group.exchangeAfterUser) } : {}),
      ...(normalizedNativeTraceOrder(group?.nativeOrder) ? { nativeOrder: normalizedNativeTraceOrder(group.nativeOrder) } : {}),
      ...(normalizedResponseAnnotationItemId(group?.sourceItemId) ? { sourceItemId: normalizedResponseAnnotationItemId(group.sourceItemId) } : {}),
      reasoning,
      activities,
      ...(group?.phase === "commentary" || group?.phase === "partial_answer" ? { phase: group.phase } : {}),
      ...(Number(group?.omittedGroupsBefore) > 0
        ? { omittedGroupsBefore: Math.min(1_000_000, Math.floor(Number(group.omittedGroupsBefore))) } : {}),
      ...(Number(group?.omittedActivities) > 0
        ? { omittedActivities: Math.min(1_000_000, Math.floor(Number(group.omittedActivities))) } : {}),
    }];
  });
}

function withoutPromptlessAnswerEchoes(history) {
  const values = [];
  for (const item of history) {
    const previous = values.at(-1);
    const hasUserMessage = item.messages.some((message) => message.role === "user");
    const duplicateAnswer = Boolean(
      item.completed
      && previous?.completed
      && item.answer
      && item.answer === previous.answer
    );
    if (!item.prompt && !hasUserMessage && duplicateAnswer) continue;
    values.push(item);
  }
  return values;
}

function withoutRepeatedClientMessages(history) {
  const seen = new Set();
  return history.map((turn) => ({
    ...turn,
    messages: turn.messages.filter((message) => {
      const id = String(message?.clientUserMessageId ?? "").trim();
      if (!id) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }),
  }));
}

function withoutInternalContextTurns(history) {
  return history.filter((turn) => (
    !String(turn?.prompt ?? "").trim().startsWith("<codex_internal_context")
  ));
}

function preserveUserDisplay(existingHistory, history, task) {
  const displays = new Map();
  for (const turn of existingHistory ?? []) {
    for (const message of turn.messages ?? []) {
      const identity = { provider: task.provider, threadId: task.threadId, clientUserMessageId: message.clientUserMessageId };
      if (message.role === "user" && userDisplayText(message.userDisplay, identity) !== null) {
        displays.set(message.clientUserMessageId, message.userDisplay);
      }
    }
  }
  return (history ?? []).map((turn) => ({ ...turn, messages: (turn.messages ?? []).map((message) => {
    const display = message.role === "user" ? displays.get(message.clientUserMessageId) : null;
    return display ? { ...message, userDisplay: structuredClone(display) } : message;
  }) }));
}

function cleanHistory(history, limit, { provider = "" } = {}) {
  const source = String(provider).trim().toLowerCase() === "claude"
    ? withoutClaudeManagedTranscriptDuplicates(history)
    : (Array.isArray(history) ? history : []);
  const cleaned = source
    .map((item) => {
      const promptOrigin = normalizeInterstreamOrigin(item?.promptOrigin);
      const promptAuthor = interstreamOriginAuthor(promptOrigin)
        || cleanText(item?.promptAuthor, 1_000);
      const sourceMessages = Array.isArray(item?.messages) ? item.messages : [];
      const messagesTruncated = sourceMessages.length > 100;
      return {
        id: cleanText(item?.id, 100),
        ...(item?.operationKind ? { operationKind: cleanText(item.operationKind, 40) } : {}),
        prompt: cleanText(item?.prompt, 12_000),
        ...(promptAuthor ? { promptAuthor } : {}),
        ...(promptOrigin ? { promptOrigin } : {}),
        answer: cleanText(item?.answer, STORED_HISTORY_ANSWER_CHARS),
        status: cleanText(item?.status, 40),
        active: item?.active === true,
        completed: item?.completed === true,
        ...terminalFailureFields(item),
        ...(item?.userMessageAuthority === "terminal-ledger"
          ? { userMessageAuthority: "terminal-ledger" }
          : {}),
        ...(item?.userMessageAuthority === "terminal-ledger"
          && Number.isSafeInteger(item?.userMessageRecoveryVersion) && item.userMessageRecoveryVersion >= 2
          ? { userMessageRecoveryVersion: item.userMessageRecoveryVersion }
          : {}),
        ...(item?.userMessageSnapshotAuthority === "complete" && !messagesTruncated
          ? { userMessageSnapshotAuthority: "complete" }
          : {}),
        promptAnnotations: cleanResponseAnnotations(item?.promptAnnotations),
        ...(cleanText(item?.promptRequest, 12_000)
          ? { promptRequest: cleanText(item.promptRequest, 12_000) }
          : {}),
        ...(item?.startedAt ? { startedAt: cleanText(item.startedAt, 80) } : {}),
        ...(item?.completedAt ? { completedAt: cleanText(item.completedAt, 80) } : {}),
        ...(Number.isSafeInteger(item?.completedAtRevision) && item.completedAtRevision > 0
          ? { completedAtRevision: item.completedAtRevision } : {}),
        attachments: cleanAttachments(item?.attachments),
        activities: cleanActivities(item?.activities),
        ...(cleanActivityGroups(item?.activityGroups).length
          ? { activityGroups: cleanActivityGroups(item.activityGroups) }
          : {}),
        messages: sourceMessages
        .slice(-100)
        .flatMap((message) => {
          const role = cleanText(message?.role, 20);
          const text = cleanText(message?.text, role === "agent" ? STORED_HISTORY_ANSWER_CHARS : STORED_HISTORY_USER_MESSAGE_CHARS);
          if (!["user", "agent"].includes(role)) return [];
          const attachments = cleanAttachments(message?.attachments);
          if (!text && (role !== "user" || !attachments.length)) return [];
          const itemId = cleanText(message?.itemId, 200);
          const kind = cleanText(message?.kind, 40);
          const rawAuthor = cleanText(message?.author, 1_000);
          const agentThreadId = cleanText(message?.agentThreadId, 100);
          const hasSubagentMetadata = kind === "subagent"
            || agentThreadId
            || /^Субагент(?:\s*·|\s*\()/iu.test(rawAuthor);
          const misattributedSubagent = role === "agent"
            && hasSubagentMetadata
            && kind !== "subagent"
            && !agentThreadId
            && !itemId.includes(":subagent:");
          const origin = !misattributedSubagent && role === "user"
            ? normalizeInterstreamOrigin(message?.origin)
            : null;
          const author = interstreamOriginAuthor(origin) || rawAuthor;
          return [{
            itemId,
            ...(message?.clientUserMessageId
              ? { clientUserMessageId: cleanText(message.clientUserMessageId, 200) }
              : {}),
            ...(message?.sourceOccurrenceId
              ? { sourceOccurrenceId: cleanText(message.sourceOccurrenceId, 200) }
              : {}),
            role,
            text,
            ...(role === "user" && userDisplayText(message.userDisplay, {
              provider, threadId: message.userDisplay?.threadId,
              clientUserMessageId: message.clientUserMessageId,
            }) !== null ? { userDisplay: { ...message.userDisplay, text: cleanText(message.userDisplay.text, 12_000) } } : {}),
            ...(!misattributedSubagent && author
              ? { author }
              : {}),
            ...(!misattributedSubagent && (origin || kind)
              ? { kind: origin ? "interstream" : kind }
              : {}),
            ...(origin ? { origin } : {}),
            ...(!misattributedSubagent && agentThreadId
              ? { agentThreadId }
              : {}),
            ...(!misattributedSubagent && cleanText(message?.model, 100)
              ? { model: cleanText(message.model, 100) }
              : {}),
            ...(message?.phase ? { phase: cleanText(message.phase, 40) } : {}),
            ...(message?.time ? { time: cleanText(message.time, 80) } : {}),
            ...(role === "user" ? responseAnnotationFields(message,
              provider === "codex" && message.clientUserMessageId ? message.text : "") : { responseAnnotations: [] }),
            ...(Array.isArray(message?.responseAnnotationReferences)
              ? {
                responseAnnotationReferences: cleanResponseAnnotationReferences(
                  message.responseAnnotationReferences,
                ),
              }
              : {}),
            ...(cleanText(message?.responseAnnotationRequest, 12_000)
              ? { responseAnnotationRequest: cleanText(message.responseAnnotationRequest, 12_000) }
              : {}),
            attachments,
          }];
        }),
      };
    });
  const normalized = withoutRepeatedClientMessages(cleaned);
  return withoutPromptlessAnswerEchoes(withoutInternalContextTurns(normalized)).slice(-limit);
}

function normalizedStoredHistory(history, limit, { provider, threadId }) {
  const cleaned = cleanHistory(history, limit, { provider });
  const canonical = cleaned.map((turn) => withDurableMessageMetadata(turn, {
    provider,
    threadId,
  }));
  return cleanHistory(canonical, limit, { provider });
}

const TERMINAL_TURN_STATUSES = new Set([
  "completed",
  "failed",
  "stopped",
  "interrupted",
  "aborted",
  "cancelled",
  "canceled",
]);

function isTerminalHistoryTurn(turn) {
  const status = String(turn?.status ?? "").trim().toLowerCase();
  return turn?.completed === true || TERMINAL_TURN_STATUSES.has(status);
}

function terminalHistoryTurns(history) {
  const terminals = new Map();
  for (const turn of Array.isArray(history) ? history : []) {
    const id = String(turn?.id ?? "").trim();
    if (id && isTerminalHistoryTurn(turn)) terminals.set(id, structuredClone(turn));
  }
  return terminals;
}

function appendRecoveredUserFiles(attachments, observedAttachments) {
  if (!observedAttachments?.length) return attachments;
  const retained = cleanAttachments(attachments);
  const files = retained.filter((attachment) => attachment.kind !== "task");
  const fileIds = new Set(files.map((attachment) => attachment.id));
  let fileCount = files.length;
  const originalLength = retained.length;
  for (const attachment of cleanAttachments(observedAttachments)) {
    if (attachment.kind === "task" || fileIds.has(attachment.id)) continue;
    if (fileCount >= MAX_MESSAGE_ATTACHMENTS) break;
    retained.push(attachment);
    fileIds.add(attachment.id);
    fileCount += 1;
  }
  return retained.length === originalLength ? attachments : retained;
}

function uniqueObservedUser(message, observations) {
  const id = String(message.clientUserMessageId ?? "").trim();
  if (!id) return null;
  const matches = observations.filter((candidate) => candidate?.role === "user"
    && String(candidate.clientUserMessageId ?? "").trim() === id);
  if (matches.length !== 1) return null;
  const observed = matches[0];
  if (message.sourceOccurrenceId && observed.sourceOccurrenceId
    && message.sourceOccurrenceId !== observed.sourceOccurrenceId) return null;
  return observed;
}

function preserveTerminalHistory(terminals, history, allowFileRecovery) {
  const reconciled = (Array.isArray(history) ? history : []).map((turn) => {
    const terminal = terminals.get(String(turn?.id ?? "").trim());
    const incomingIsTerminal = isTerminalHistoryTurn(turn);
    if (turn?.completedAtRevision > 0 && terminal?.completedAtRevision > turn.completedAtRevision) return terminal;
    if (terminal?.userMessageAuthority === "terminal-ledger" && incomingIsTerminal) {
      return {
        ...turn,
        prompt: terminal.prompt,
        promptAuthor: terminal.promptAuthor,
        promptOrigin: terminal.promptOrigin,
        promptAnnotations: terminal.promptAnnotations,
        promptRequest: terminal.promptRequest,
        attachments: terminal.attachments,
        userMessageAuthority: "terminal-ledger",
        userMessageRecoveryVersion: terminal.userMessageRecoveryVersion,
        messages: [
          ...(Array.isArray(terminal.messages) ? terminal.messages : [])
            .filter((message) => message?.role === "user")
            .map((message) => {
              const retained = structuredClone(message);
              if (!allowFileRecovery) return retained;
              const observed = uniqueObservedUser(message, turn.messages ?? []);
              const files = appendRecoveredUserFiles(message.attachments, observed?.attachments);
              if (files !== message.attachments && allowFileRecovery(message.clientUserMessageId)) {
                retained.attachments = files;
              }
              return retained;
            }),
          ...(Array.isArray(turn?.messages) ? turn.messages : [])
            .filter((message) => message?.role !== "user")
            .map((message) => structuredClone(message)),
        ],
      };
    }
    return terminal && !incomingIsTerminal ? structuredClone(terminal) : turn;
  });
  const retained = new Set(reconciled.map(turn => String(turn?.id ?? "").trim()));
  for (const [id, terminal] of terminals) {
    // An independently committed turn can be absent from an older Thread snapshot.
    if (retained.has(id) || !(terminal.completedAtRevision > 0) || isCodexAutoCompactionTurnId(id)) continue;
    const at = Date.parse(terminal.startedAt || terminal.completedAt);
    const successor = reconciled.findIndex(turn => Date.parse(turn.startedAt || turn.completedAt) > at);
    reconciled.splice(successor < 0 ? reconciled.length : successor, 0, terminal);
  }
  return reconciled;
}

function canonicalTerminalAgentSource(existingMessages, turnId, incomingMessage) {
  if (incomingMessage?.role !== "agent") return null;
  const incomingItemId = String(incomingMessage?.itemId ?? "").trim();
  if (![`${turnId}:agent:final`, `${turnId}:rollout-agent:final`].includes(incomingItemId)) {
    return null;
  }
  const exactSyntheticIds = [
    `${turnId}:agent:live`,
    `${turnId}:agent:final`,
    `${turnId}:rollout-agent:live`,
    `${turnId}:rollout-agent:final`,
  ];
  const candidates = existingMessages.filter((message) => {
    if (message?.role !== "agent" || message?.kind === "subagent") return false;
    if (String(message?.agentThreadId ?? "").trim()) return false;
    if (!cleanResponseAnnotationReferences(message?.responseAnnotationReferences).length) return false;
    const itemId = String(message?.itemId ?? "").trim();
    return exactSyntheticIds.includes(itemId) || itemId.startsWith("msg_");
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function preserveDurableResponseAnnotations(existingHistory, incomingHistory) {
  const existingTurns = new Map((Array.isArray(existingHistory) ? existingHistory : []).flatMap((turn) => {
    const id = String(turn?.id ?? "").trim();
    return id ? [[id, turn]] : [];
  }));
  return (Array.isArray(incomingHistory) ? incomingHistory : []).map((turn) => {
    const existingTurn = existingTurns.get(String(turn?.id ?? "").trim());
    if (!existingTurn) return turn;
    const byItemId = new Map();
    for (const message of Array.isArray(existingTurn.messages) ? existingTurn.messages : []) {
      const itemId = String(message?.itemId ?? "").trim();
      if (itemId) byItemId.set(itemId, message);
    }
    const next = { ...turn };
    const projectedGroups = preserveRunActivityNativeOrder(existingTurn.activityGroups, turn.activityGroups ?? []);
    const groups = retainPartialAnswerGroups(existingTurn.activityGroups, projectedGroups);
    if (groups.length) next.activityGroups = groups.map((group) => {
      const nativeId = normalizedResponseAnnotationItemId(group?.sourceItemId);
      const matches = nativeId ? (existingTurn.activityGroups ?? []).filter(previous => (
        previous.id === group.id && previous.sourceItemId === nativeId
      )) : [];
      const target = preferredResponseAnnotationTarget(matches.length === 1 ? matches[0].responseAnnotationTarget : null,
        group.responseAnnotationTarget);
      const previousGroup = matches.length === 1 ? matches[0] : null;
      const exchangeAfterUser = group.exchangeAfterUser ?? (!previousGroup?.nativeOrder ? previousGroup?.exchangeAfterUser : null);
      return { ...group, ...(target ? { responseAnnotationTarget: target } : {}),
        ...(exchangeAfterUser ? { exchangeAfterUser } : {}) };
    });
    if (Array.isArray(turn?.messages)) {
      next.messages = turn.messages.map((message) => {
        const itemId = String(message?.itemId ?? "").trim();
        const existingMessage = itemId ? byItemId.get(itemId) : null;
        if (message.role === "user") {
          const id = message.clientUserMessageId;
          if (!id || Array.isArray(message.responseAnnotations) || !Array.isArray(existingMessage?.responseAnnotations)
            || existingMessage.role !== "user" || existingMessage.clientUserMessageId !== id
            || ![existingTurn.messages, turn.messages].every(messages =>
              messages.filter(candidate => candidate.role === "user" && candidate.clientUserMessageId === id).length === 1)) {
            return message;
          }
          return { ...message, responseAnnotations: existingMessage.responseAnnotations,
            responseAnnotationRequest: message.responseAnnotationRequest ?? existingMessage.responseAnnotationRequest };
        }
        const terminalSource = existingMessage ?? canonicalTerminalAgentSource(
          Array.isArray(existingTurn.messages) ? existingTurn.messages : [],
          String(turn?.id ?? "").trim(),
          message,
        );
        let responseAnnotationReferences = Array.isArray(message?.responseAnnotationReferences)
          ? message.responseAnnotationReferences
          : terminalSource?.responseAnnotationReferences;
        if (existingMessage && (existingTurn.messages ?? []).filter(candidate => candidate.itemId === itemId
          && candidate.role === message.role).length === 1 && Array.isArray(responseAnnotationReferences)) {
          const previous = cleanResponseAnnotationReferences(existingMessage.responseAnnotationReferences);
          responseAnnotationReferences = responseAnnotationReferences.map(reference => {
            const target = preferredResponseAnnotationTarget(retainedResponseAnnotationTarget(previous, reference),
              reference.target);
            return target ? { ...reference, target } : reference;
          });
        }
        return {
          ...message,
          ...(Array.isArray(responseAnnotationReferences)
            ? { responseAnnotationReferences }
            : {}),
        };
      });
    }
    return next;
  });
}

function preserveDurableAttachments(existingHistory, incomingHistory) {
  const existingTurns = new Map((Array.isArray(existingHistory) ? existingHistory : []).flatMap((turn) => {
    const id = String(turn?.id ?? "").trim();
    return id ? [[id, turn]] : [];
  }));
  return (Array.isArray(incomingHistory) ? incomingHistory : []).map((turn) => {
    const existingTurn = existingTurns.get(String(turn?.id ?? "").trim());
    if (!existingTurn) return turn;
    const byItemId = new Map();
    const byClientId = new Map();
    for (const message of Array.isArray(existingTurn.messages) ? existingTurn.messages : []) {
      const itemId = String(message?.itemId ?? "").trim();
      const clientId = String(message?.clientUserMessageId ?? "").trim();
      if (itemId) byItemId.set(itemId, message);
      if (clientId) byClientId.set(clientId, message);
    }
    const next = { ...turn };
    if (!(Array.isArray(turn?.attachments) && turn.attachments.length)
      && Array.isArray(existingTurn.attachments) && existingTurn.attachments.length) {
      next.attachments = existingTurn.attachments;
    }
    if (Array.isArray(turn?.messages)) {
      next.messages = turn.messages.map((message) => {
        const itemId = String(message?.itemId ?? "").trim();
        const clientId = String(message?.clientUserMessageId ?? "").trim();
        const existingMessage = (clientId ? byClientId.get(clientId) : null)
          ?? (itemId ? byItemId.get(itemId) : null);
        if (!existingMessage || (Array.isArray(message?.attachments) && message.attachments.length)) {
          return message;
        }
        return { ...message, attachments: existingMessage.attachments };
      });
    }
    return next;
  });
}

function preserveDurableChronology(existingHistory, incomingHistory) {
  const existingTurns = new Map((Array.isArray(existingHistory) ? existingHistory : []).flatMap((turn) => {
    const id = String(turn?.id ?? "").trim();
    return id ? [[id, turn]] : [];
  }));
  return (Array.isArray(incomingHistory) ? incomingHistory : []).map((turn) => {
    const existingTurn = existingTurns.get(String(turn?.id ?? "").trim());
    if (!existingTurn) return turn;
    const existingMessages = new Map((Array.isArray(existingTurn.messages) ? existingTurn.messages : [])
      .flatMap((message) => {
        const itemId = String(message?.itemId ?? "").trim();
        const role = String(message?.role ?? "").trim();
        return itemId && role ? [[`${role}\0${itemId}`, message]] : [];
      }));
    const next = { ...turn };
    applyTerminalFailureFields(next, turn, turn.status, retainedTerminalFailure(existingTurn, terminalFailureRevision(turn)));
    if (!turn?.startedAt && existingTurn?.startedAt) next.startedAt = existingTurn.startedAt;
    if (existingTurn.completedAtRevision > (turn.completedAtRevision ?? 0)) {
      next.completedAt = existingTurn.completedAt;
      next.completedAtRevision = existingTurn.completedAtRevision;
    } else if (!turn?.completedAt && existingTurn?.completedAt) next.completedAt = existingTurn.completedAt;
    if (Array.isArray(turn?.messages)) {
      next.messages = turn.messages.map((message) => {
        if (message?.time) return message;
        const itemId = String(message?.itemId ?? "").trim();
        const role = String(message?.role ?? "").trim();
        const existingMessage = itemId && role ? existingMessages.get(`${role}\0${itemId}`) : null;
        return existingMessage?.time ? { ...message, time: existingMessage.time } : message;
      });
    }
    return next;
  });
}

function terminalSafeSnapshot(existing, snapshot, terminals) {
  const turnId = String(snapshot?.turnId ?? "").trim();
  if (snapshot?.active !== true || !turnId || !terminals.has(turnId)) return snapshot;

  const existingTurnId = String(existing?.turnId ?? "").trim();
  if (existing?.running === true && existingTurnId && !terminals.has(existingTurnId)) {
    return {
      active: true,
      turnId: existingTurnId,
      executionOwner: existing.executionOwner,
      activityAtMs: existing.lastActivityAtMs,
      stage: existing.stage,
      answer: existing.answer,
    };
  }

  return {
    active: false,
    turnId: "",
    executionOwner: null,
    activityAtMs: existing?.lastActivityAtMs,
    stage: existing?.stage,
    answer: existing?.answer,
  };
}

function persistedTask(value = {}, canonicalizeProjectRoot = (projectRoot) => projectRoot) {
  const provider = cleanText(value.provider, 20).toLowerCase();
  const threadId = cleanText(value.threadId, 100);
  if (!provider || !threadId) return null;
  const projectRoot = cleanText(value.projectRoot, 2_000);
  return {
    provider,
    threadId,
    projectRoot: cleanText(canonicalizeProjectRoot(projectRoot), 2_000),
    projectName: cleanText(value.projectName, 200),
    sessionCwd: cleanText(value.sessionCwd, 2_000) || null,
    title: cleanText(value.title ?? value.taskTitle, 200),
    model: cleanText(value.model ?? value.modelLabel, 100) || null,
    updatedAtMs: Number(value.updatedAtMs) || 0,
    running: value.running === true,
    executionOwner: cleanText(value.executionOwner, 40) || null,
    turnId: cleanText(value.turnId, 100) || null,
    lastActivityAtMs: Number(value.lastActivityAtMs) || null,
    stage: cleanText(value.stage, 1_000),
    answer: cleanText(value.answer, 40_000),
    syncedAtMs: Number(value.syncedAtMs) || 0,
    history: cleanHistory(value.history, DEFAULT_HISTORY_LIMIT, { provider }),
  };
}

function taskMetadata(value = {}) {
  const { history: _history, syncedAtMs: _syncedAtMs, ...metadata } = value;
  return metadata;
}

function taskMetadataChanged(previous, next) {
  return JSON.stringify(taskMetadata(previous)) !== JSON.stringify(taskMetadata(next));
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(String(value ?? "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value ?? "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function exactLedgerTerminalBinding(row, {
  provider,
  threadId,
  turnId,
  runId,
  clientUserMessageId,
}) {
  if (!row || String(row.client_user_message_id ?? "").trim() !== clientUserMessageId) return false;
  if (!TERMINAL_TURN_STATUSES.has(String(row.state ?? "").trim().toLowerCase())) return false;
  const item = parseJsonObject(row.item_json);
  const receipt = parseJsonObject(row.receipt_json);
  const receiptResult = parseJsonObject(receipt.result);
  const result = parseJsonObject(row.result_json);
  const allExact = (field, expected, normalize = (value) => value) => {
    const values = [result, receiptResult, receipt, item]
      .map((value) => String(value?.[field] ?? "").trim())
      .filter(Boolean)
      .map(normalize);
    return values.length > 0 && values.every((value) => value === normalize(expected));
  };
  return allExact("provider", provider, (value) => value.toLowerCase())
    && allExact("threadId", threadId)
    && allExact("turnId", turnId)
    && Boolean(runId)
    && allExact("runId", runId);
}

function rolloutUserOccurrence(message) {
  const occurrence = message?.sourceOccurrenceId;
  return /^codex-rollout:[0-9a-f]{64}$/u.test(occurrence ?? "") ? occurrence : "";
}

function needsTerminalHistoryIdentityRecovery(turn) {
  return turn.completed === true && turn.active !== true
    && (turn.userMessageRecoveryVersion ?? 0) < TERMINAL_USER_RECOVERY_VERSION;
}

function canRecoverRetainedRolloutUsers({ provider, turn }) {
  if (provider !== "codex" || turn?.completed !== true || turn.active === true
    || turn.userMessageAuthority !== "terminal-ledger") return false;
  const users = turn.messages.filter(message => message.role === "user");
  return users.some(message => !message.clientUserMessageId && rolloutUserOccurrence(message))
    && users.some(message => message.clientUserMessageId && !message.sourceOccurrenceId);
}

function terminalRolloutUserBindings(users, observations) {
  const bindings = new Map();
  for (const observed of observations) {
    const id = observed?.clientUserMessageId;
    const occurrence = rolloutUserOccurrence(observed);
    if (!id || !occurrence
      || observations.filter(message => message?.clientUserMessageId === id).length !== 1
      || observations.filter(message => rolloutUserOccurrence(message) === occurrence).length !== 1) continue;
    const commands = users.filter(message => message?.clientUserMessageId === id);
    const aliases = users.filter(message => rolloutUserOccurrence(message) === occurrence);
    if (commands.length === 1 && !commands[0].sourceOccurrenceId
      && aliases.length === 1 && !aliases[0].clientUserMessageId) {
      bindings.set(id, occurrence);
    }
  }
  return bindings;
}

function applyTerminalRolloutUserBindings(messages, bindings) {
  const aliases = new Set(bindings.values());
  return messages.flatMap(message => {
    if (message.role === "agent") return [message];
    const occurrence = bindings.get(message.clientUserMessageId);
    if (occurrence) return [{ ...message, sourceOccurrenceId: occurrence }];
    return !message.clientUserMessageId && aliases.has(rolloutUserOccurrence(message)) ? [] : [message];
  });
}

function allowsRecoveredUserFiles(receiptJson) {
  if (!receiptJson) return true;
  try {
    const receipt = JSON.parse(receiptJson);
    return Boolean(receipt && !Array.isArray(receipt.result?.attachments));
  } catch {
    return false;
  }
}

function recoverTerminalTurnMessages(turn, terminalPayload, ledgerStatement, identity, { rolloutUsers, inputAttachmentUsers } = {}) {
  if (turn?.userMessageRecoveryVersion > TERMINAL_USER_RECOVERY_VERSION) return turn;
  const history = terminalPayload?.history ?? {};
  const provider = String(identity?.provider ?? "").trim().toLowerCase();
  const threadId = String(identity?.threadId ?? "").trim();
  const turnId = String(identity?.turnId ?? "").trim();
  const runId = String(history?.id ?? "").trim();
  if (String(history?.provider ?? "").trim().toLowerCase() !== provider
    || String(history?.threadId ?? "").trim() !== threadId
    || String(history?.turnId ?? "").trim() !== turnId) return turn;
  let authoritativeUsers = Array.isArray(history.userMessages)
    ? history.userMessages.filter((message) => message?.role !== "agent")
    : [];
  const ids = authoritativeUsers
    .map((message) => String(message?.clientUserMessageId ?? "").trim())
    .filter(Boolean);
  if (!ids.length || new Set(ids).size !== ids.length) return turn;
  const ledgerRows = new Map(ids.map((id) => [id, ledgerStatement.get(id)]));
  if (!ids.every((clientUserMessageId) => exactLedgerTerminalBinding(
    ledgerRows.get(clientUserMessageId),
    { provider, threadId, turnId, runId, clientUserMessageId },
  ))) return turn;

  const currentMessages = Array.isArray(turn?.messages) ? turn.messages : [];
  const currentUsers = currentMessages.filter((message) => message.role === "user");
  if (inputAttachmentUsers) {
    let changed = false;
    const messages = currentMessages.map((message) => {
      const id = message.clientUserMessageId;
      if (message.role !== "user" || !uniqueObservedUser(message, currentUsers)
        || !ledgerRows.has(id) || !allowsRecoveredUserFiles(ledgerRows.get(id).receipt_json)) return message;
      const observed = uniqueObservedUser(message, inputAttachmentUsers);
      const attachments = appendRecoveredUserFiles(message.attachments, observed?.attachments);
      if (attachments === message.attachments) return message;
      changed = true;
      return { ...message, attachments };
    });
    return changed ? { ...turn, messages } : turn;
  }
  if (rolloutUsers) {
    // Both retained projections must identify the same command and the same
    // unkeyed occurrence. Recheck inside the writer and keep the Journal row's
    // established metadata, position and revision. The original terminal is evidence.
    const bindings = terminalRolloutUserBindings(authoritativeUsers, rolloutUsers);
    const currentBindings = terminalRolloutUserBindings(currentUsers, rolloutUsers);
    for (const [id, occurrence] of bindings) {
      if (currentBindings.get(id) !== occurrence) bindings.delete(id);
    }
    return bindings.size
      ? { ...turn, messages: applyTerminalRolloutUserBindings(currentMessages, bindings) }
      : turn;
  }
  if (provider === "codex" && turn?.userMessageAuthority === "terminal-ledger") {
    // Startup and page replay see the original terminal again. Retain an
    // exact occurrence already linked durably to the same ledger command.
    const bindings = terminalRolloutUserBindings(authoritativeUsers, currentUsers);
    if (bindings.size) authoritativeUsers = applyTerminalRolloutUserBindings(authoritativeUsers, bindings);
  }
  const currentAgents = currentMessages.filter((message) => message?.role !== "user");
  const recoveredUsers = authoritativeUsers.map((message) => {
    const id = String(message?.clientUserMessageId ?? "").trim();
    if (!id) return structuredClone(message);
    const receipt = parseJsonObject(ledgerRows.get(id)?.receipt_json);
    const receiptResult = parseJsonObject(receipt.result);
    const matches = currentUsers.filter((item) => String(item.clientUserMessageId ?? "").trim() === id);
    const current = matches.length === 1 ? matches[0] : null;
    const isRoot = id === String(history.clientUserMessageId ?? "").trim();
    let attachments = receiptResult.attachments;
    if (!Array.isArray(attachments)) {
      const sources = [message.attachments, current?.attachments, isRoot ? history.messageAttachments : undefined]
        .filter(Array.isArray);
      const prompt = userTaskReferencePromptDetails(message.text)
        ?? (isRoot ? userTaskReferencePromptDetails(history.promptPreview) : null);
      attachments = projectUserMessageAttachments(
        undefined, sources.find((source) => source.length) ?? [], ...sources, prompt?.references ?? [],
      );
      if (provider === "codex") {
        const observed = uniqueObservedUser(message, currentUsers);
        attachments = appendRecoveredUserFiles(attachments, observed?.attachments);
      }
    }
    const display = retainedReceiptUserDisplay(receipt, { provider, threadId, clientUserMessageId: id }) ?? current?.userDisplay;
    const metadata = responseAnnotationFields({
      responseAnnotations: current?.responseAnnotations?.length === 0
        ? current.responseAnnotations : message.responseAnnotations ?? current?.responseAnnotations,
      responseAnnotationRequest: current?.responseAnnotationRequest ?? message.responseAnnotationRequest,
    }, provider === "codex" ? message.text : "", receiptResult);
    return { ...structuredClone(message), ...metadata, ...(display ? { userDisplay: display } : {}),
      attachments: cleanAttachments(attachments) };
  });
  return {
    ...turn,
    userMessageAuthority: "terminal-ledger",
    userMessageRecoveryVersion: TERMINAL_USER_RECOVERY_VERSION,
    ...(String(history.promptPreview ?? "").trim() ? { prompt: history.promptPreview } : {}),
    messages: [
      ...recoveredUsers,
      ...currentAgents.map((message) => structuredClone(message)),
    ],
  };
}

function normalizedSearchTerms(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLocaleLowerCase("ru-RU")
    .split(/\s+/u)
    .map((term) => term.replaceAll('"', "").trim())
    .filter(Boolean);
}

function ftsSearchQuery(value) {
  return normalizedSearchTerms(value)
    .map((term) => `"${term.replaceAll('"', '""')}"*`)
    .join(" AND ");
}

function compactSearchSnippet(value, terms, limit = 220) {
  const text = String(value ?? "").replace(/\s+/gu, " ").trim();
  if (!text || text.length <= limit) return text;
  const normalized = text.normalize("NFKC").toLocaleLowerCase("ru-RU");
  const first = terms
    .map((term) => normalized.indexOf(term))
    .filter((index) => index >= 0)
    .sort((left, right) => left - right)[0] ?? 0;
  const start = Math.max(0, Math.min(first - Math.floor(limit / 3), text.length - limit));
  const end = Math.min(text.length, start + limit);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}

function searchDocumentKey({
  provider,
  threadId,
  turnId,
  itemId,
  role,
  source = "history",
  occurrence = "",
}) {
  return JSON.stringify([provider, threadId, turnId, itemId, role, source, String(occurrence)]);
}

function legacySearchDocumentKey({ provider, threadId, turnId, itemId, role }) {
  return JSON.stringify([provider, threadId, turnId, itemId, role]);
}

function isJournalCopyOfHistory(history, journal) {
  if (history.source !== "history" || journal.source !== "journal"
    || history.turn_thread_id !== journal.turn_thread_id || history.role !== journal.role) return false;
  if (history.message_key && journal.message_key) {
    // A legacy journal can retain an older body for the same synthetic slot.
    return (history.semantic_slot === "final" || history.semantic_slot === "prompt")
      && history.semantic_slot === journal.semantic_slot && history.message_key === journal.message_key;
  }
  return history.message_text === journal.message_text;
}

function parseInterstreamOrigin(value) {
  try {
    return normalizeInterstreamOrigin(JSON.parse(String(value ?? "{}")));
  } catch {
    return null;
  }
}

function searchHistoryFingerprint(history) {
  return createHash("sha256")
    .update(JSON.stringify(Array.isArray(history) ? history : []))
    .digest("hex");
}

function replaceChangedColumns(columns) {
  return `DO UPDATE SET ${columns.map(column => `${column} = excluded.${column}`).join(", ")}
    WHERE ${columns.map(column => `${column} IS NOT excluded.${column}`).join(" OR ")}`;
}

function migrateReceiptBackedUserItemIds(database) {
  const rows = database.prepare(`
    SELECT provider, thread_id, turn_position, position, client_user_message_id
    FROM task_read_model_messages
    WHERE role = 'user'
      AND trim(item_id) = ''
      AND trim(client_user_message_id) <> ''
    ORDER BY provider, thread_id, turn_position, position
  `).all();
  const collision = database.prepare(`
    SELECT 1 AS present FROM task_read_model_messages
    WHERE provider = ? AND thread_id = ? AND turn_position = ?
      AND item_id = ? AND position <> ?
    LIMIT 1
  `);
  const update = database.prepare(`
    UPDATE task_read_model_messages SET item_id = ?
    WHERE provider = ? AND thread_id = ? AND turn_position = ? AND position = ?
      AND role = 'user' AND trim(item_id) = '' AND client_user_message_id = ?
  `);
  for (const row of rows) {
    const itemId = durableUserCommandItemId(row.client_user_message_id);
    if (!itemId || collision.get(
      row.provider,
      row.thread_id,
      row.turn_position,
      itemId,
      row.position,
    )) continue;
    update.run(
      itemId,
      row.provider,
      row.thread_id,
      row.turn_position,
      row.position,
      row.client_user_message_id,
    );
  }
}

function journalRevision(identity) {
  const revision = Number(/^revision:(0|[1-9]\d*)$/u.exec(identity)?.[1]);
  return Number.isSafeInteger(revision) ? revision : null;
}

function compareJournalSearchOrder(left, right) {
  const a = left.completed_at_ms;
  const b = right.completed_at_ms;
  if (a !== b) {
    if (a === null) return -1;
    if (b === null) return 1;
    if (a < b) return -1;
    if (a > b) return 1;
  }
  return Buffer.compare(left.provider_order, right.provider_order)
    || Buffer.compare(left.thread_order, right.thread_order)
    || Buffer.compare(left.turn_order, right.turn_order);
}

function measureStartupWork(startSpan, stage, operation, metadata = {}) {
  if (!startSpan) return operation();
  const span = startSpan(stage);
  const cpuStart = process.cpuUsage();
  let outcome = "failed";
  try {
    const result = operation();
    outcome = "succeeded";
    return result;
  } finally {
    const cpu = process.cpuUsage(cpuStart);
    span.finish({ outcome, metadata: { ...metadata, processCpuMs: (cpu.user + cpu.system) / 1000 } });
  }
}

function configure(database) {
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 0;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS task_read_model_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS task_read_model_tasks (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      project_root TEXT NOT NULL,
      project_name TEXT NOT NULL,
      session_cwd TEXT,
      title TEXT NOT NULL,
      model TEXT,
      updated_at_ms INTEGER NOT NULL,
      running INTEGER NOT NULL CHECK (running IN (0, 1)),
      execution_owner TEXT,
      turn_id TEXT,
      last_activity_at_ms INTEGER,
      stage TEXT NOT NULL,
      answer TEXT NOT NULL,
      synced_at_ms INTEGER NOT NULL,
      PRIMARY KEY (provider, thread_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS task_read_model_tasks_updated
      ON task_read_model_tasks (updated_at_ms DESC);
    CREATE INDEX IF NOT EXISTS task_read_model_tasks_activity
      ON task_read_model_tasks (last_activity_at_ms DESC);
    CREATE TABLE IF NOT EXISTS task_terminal_history_receipts (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      terminal_revision INTEGER NOT NULL,
      input_fingerprint TEXT NOT NULL,
      display_fingerprint TEXT NOT NULL,
      client_ids_json TEXT NOT NULL,
      journal_proof_json TEXT,
      PRIMARY KEY (provider, thread_id, turn_id),
      FOREIGN KEY (provider, thread_id)
        REFERENCES task_read_model_tasks (provider, thread_id) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS task_read_model_turns (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      answer TEXT NOT NULL,
      status TEXT NOT NULL,
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      completed INTEGER NOT NULL CHECK (completed IN (0, 1)),
      terminal_failure_code TEXT NOT NULL DEFAULT '',
      terminal_failure_detail TEXT NOT NULL DEFAULT '',
      started_at TEXT,
      completed_at TEXT,
      prompt_author TEXT NOT NULL DEFAULT '',
      prompt_origin_json TEXT NOT NULL DEFAULT '{}',
      prompt_annotations_json TEXT NOT NULL DEFAULT '[]',
      prompt_request TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL,
      activities_json TEXT NOT NULL,
      activity_groups_json TEXT NOT NULL DEFAULT '[]',
      user_message_authority TEXT NOT NULL DEFAULT '',
      user_message_recovery_version INTEGER NOT NULL DEFAULT 0,
      completed_at_revision INTEGER NOT NULL DEFAULT 0,
      user_message_snapshot_authority TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (provider, thread_id, position),
      FOREIGN KEY (provider, thread_id)
        REFERENCES task_read_model_tasks (provider, thread_id) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS task_read_model_turns_id
      ON task_read_model_turns (provider, thread_id, id);
    CREATE TABLE IF NOT EXISTS task_read_model_messages (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_position INTEGER NOT NULL,
      position INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      client_user_message_id TEXT,
      source_occurrence_id TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL CHECK (role IN ('user', 'agent')),
      text TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT '',
      origin_json TEXT NOT NULL DEFAULT '{}',
      kind TEXT NOT NULL DEFAULT '',
      agent_thread_id TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      phase TEXT,
      time TEXT,
      response_annotations_json TEXT NOT NULL DEFAULT '[]',
      response_annotation_request TEXT NOT NULL DEFAULT '',
      response_annotation_references_json TEXT NOT NULL DEFAULT '[]',
      attachments_json TEXT NOT NULL,
      PRIMARY KEY (provider, thread_id, turn_position, position),
      FOREIGN KEY (provider, thread_id, turn_position)
        REFERENCES task_read_model_turns (provider, thread_id, position) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS task_read_model_annotation_batch
      ON task_read_model_messages(provider, thread_id, client_user_message_id)
      WHERE role = 'user' AND client_user_message_id <> '';
    CREATE TABLE IF NOT EXISTS task_message_search_documents (
      id INTEGER PRIMARY KEY,
      document_key TEXT NOT NULL UNIQUE,
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'agent')),
      client_user_message_id TEXT NOT NULL DEFAULT '',
      message_key TEXT NOT NULL DEFAULT '',
      source_alias TEXT NOT NULL DEFAULT '',
      semantic_slot TEXT NOT NULL DEFAULT '',
      pin_eligible INTEGER NOT NULL DEFAULT 0,
      message_text TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT '',
      annotation_text TEXT NOT NULL DEFAULT '',
      attachment_names TEXT NOT NULL DEFAULT '',
      occurred_at TEXT,
      occurred_at_ms INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL CHECK (source IN ('history', 'journal'))
    );
    CREATE INDEX IF NOT EXISTS task_message_search_identity
      ON task_message_search_documents(provider, thread_id, turn_id, item_id);
    CREATE INDEX IF NOT EXISTS task_message_search_time
      ON task_message_search_documents(occurred_at_ms DESC, document_key);
    CREATE TABLE IF NOT EXISTS task_message_search_threads (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('ready', 'failed')),
      completed_at_ms INTEGER NOT NULL,
      last_error TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (provider, thread_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS task_message_search_inputs (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      PRIMARY KEY (provider, thread_id)
    ) WITHOUT ROWID;
    CREATE VIRTUAL TABLE IF NOT EXISTS task_message_search_fts USING fts5(
      message_text,
      annotation_text,
      attachment_names,
      content='task_message_search_documents',
      content_rowid='id',
      tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS task_message_search_insert AFTER INSERT ON task_message_search_documents BEGIN
      INSERT INTO task_message_search_fts(rowid, message_text, annotation_text, attachment_names)
      VALUES (new.id, new.message_text, new.annotation_text, new.attachment_names);
    END;
    CREATE TRIGGER IF NOT EXISTS task_message_search_delete AFTER DELETE ON task_message_search_documents BEGIN
      INSERT INTO task_message_search_fts(task_message_search_fts, rowid, message_text, annotation_text, attachment_names)
      VALUES ('delete', old.id, old.message_text, old.annotation_text, old.attachment_names);
    END;
    CREATE TRIGGER IF NOT EXISTS task_message_search_update AFTER UPDATE ON task_message_search_documents BEGIN
      INSERT INTO task_message_search_fts(task_message_search_fts, rowid, message_text, annotation_text, attachment_names)
      VALUES ('delete', old.id, old.message_text, old.annotation_text, old.attachment_names);
      INSERT INTO task_message_search_fts(rowid, message_text, annotation_text, attachment_names)
      VALUES (new.id, new.message_text, new.annotation_text, new.attachment_names);
    END;
  `);
  configureHistoryRecoveryChecks(database);
  const historyReceiptColumns = database.prepare("PRAGMA table_info(task_terminal_history_receipts)").all();
  if (!historyReceiptColumns.some(column => column.name === "journal_proof_json")) {
    database.exec("ALTER TABLE task_terminal_history_receipts ADD COLUMN journal_proof_json TEXT");
  }
  const taskColumns = new Set(database.prepare(
    "PRAGMA table_info(task_read_model_tasks)",
  ).all().map((column) => String(column.name)));
  if (!taskColumns.has("model")) {
    database.exec("ALTER TABLE task_read_model_tasks ADD COLUMN model TEXT");
  }
  const turnColumns = new Set(database.prepare(
    "PRAGMA table_info(task_read_model_turns)",
  ).all().map((column) => String(column.name)));
  if (!turnColumns.has("terminal_failure_code")) {
    database.exec("ALTER TABLE task_read_model_turns ADD COLUMN terminal_failure_code TEXT NOT NULL DEFAULT ''");
  }
  if (!turnColumns.has("terminal_failure_detail")) {
    database.exec("ALTER TABLE task_read_model_turns ADD COLUMN terminal_failure_detail TEXT NOT NULL DEFAULT ''");
  }
  if (!turnColumns.has("prompt_annotations_json")) {
    database.exec("ALTER TABLE task_read_model_turns ADD COLUMN prompt_annotations_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!turnColumns.has("prompt_request")) {
    database.exec("ALTER TABLE task_read_model_turns ADD COLUMN prompt_request TEXT NOT NULL DEFAULT ''");
  }
  if (!turnColumns.has("activity_groups_json")) {
    database.exec("ALTER TABLE task_read_model_turns ADD COLUMN activity_groups_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!turnColumns.has("user_message_authority")) {
    database.exec("ALTER TABLE task_read_model_turns ADD COLUMN user_message_authority TEXT NOT NULL DEFAULT ''");
  }
  if (!turnColumns.has("completed_at_revision")) {
    database.exec("ALTER TABLE task_read_model_turns ADD COLUMN completed_at_revision INTEGER NOT NULL DEFAULT 0");
  }
  if (!turnColumns.has("user_message_recovery_version")) {
    database.exec("ALTER TABLE task_read_model_turns ADD COLUMN user_message_recovery_version INTEGER NOT NULL DEFAULT 0");
  }
  if (!turnColumns.has("user_message_snapshot_authority")) {
    database.exec("ALTER TABLE task_read_model_turns ADD COLUMN user_message_snapshot_authority TEXT NOT NULL DEFAULT ''");
  }
  const messageColumns = new Set(database.prepare(
    "PRAGMA table_info(task_read_model_messages)",
  ).all().map((column) => String(column.name)));
  if (!messageColumns.has("source_occurrence_id")) {
    database.exec("ALTER TABLE task_read_model_messages ADD COLUMN source_occurrence_id TEXT NOT NULL DEFAULT ''");
  }
  if (!messageColumns.has("response_annotations_json")) {
    database.exec("ALTER TABLE task_read_model_messages ADD COLUMN response_annotations_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!messageColumns.has("response_annotation_request")) {
    database.exec("ALTER TABLE task_read_model_messages ADD COLUMN response_annotation_request TEXT NOT NULL DEFAULT ''");
  }
  if (!messageColumns.has("response_annotation_references_json")) {
    database.exec("ALTER TABLE task_read_model_messages ADD COLUMN response_annotation_references_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!messageColumns.has("display_text")) {
    database.exec("ALTER TABLE task_read_model_messages ADD COLUMN display_text TEXT");
  }
  if (!turnColumns.has("prompt_author")) {
    database.exec("ALTER TABLE task_read_model_turns ADD COLUMN prompt_author TEXT NOT NULL DEFAULT ''");
  }
  if (!turnColumns.has("prompt_origin_json")) {
    database.exec("ALTER TABLE task_read_model_turns ADD COLUMN prompt_origin_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!messageColumns.has("author")) {
    database.exec("ALTER TABLE task_read_model_messages ADD COLUMN author TEXT NOT NULL DEFAULT ''");
  }
  if (!messageColumns.has("origin_json")) {
    database.exec("ALTER TABLE task_read_model_messages ADD COLUMN origin_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!messageColumns.has("kind")) {
    database.exec("ALTER TABLE task_read_model_messages ADD COLUMN kind TEXT NOT NULL DEFAULT ''");
  }
  if (!messageColumns.has("agent_thread_id")) {
    database.exec("ALTER TABLE task_read_model_messages ADD COLUMN agent_thread_id TEXT NOT NULL DEFAULT ''");
  }
  if (!messageColumns.has("model")) {
    database.exec("ALTER TABLE task_read_model_messages ADD COLUMN model TEXT NOT NULL DEFAULT ''");
  }
  database.exec(`
    UPDATE task_read_model_messages
    SET author = '', kind = '', agent_thread_id = '', model = ''
    WHERE provider = 'codex'
      AND instr(item_id, ':subagent:') = 0
      AND kind <> 'subagent'
      AND trim(agent_thread_id) = ''
      AND (
        kind = 'subagent'
        OR trim(agent_thread_id) <> ''
        OR author LIKE 'Субагент (%'
        OR author LIKE 'Субагент ·%'
      );
    UPDATE task_read_model_messages
    SET role = 'agent',
        author = CASE WHEN trim(author) = '' THEN 'Субагент (модель неизвестна)' ELSE author END,
        kind = 'subagent',
        agent_thread_id = CASE
          WHEN trim(agent_thread_id) = ''
          THEN substr(item_id, instr(item_id, ':subagent:') + length(':subagent:'))
          ELSE agent_thread_id
        END
    WHERE provider = 'codex' AND instr(item_id, ':subagent:') > 0
  `);
  const searchColumns = new Set(database.prepare(
    "PRAGMA table_info(task_message_search_documents)",
  ).all().map((column) => String(column.name)));
  if (!searchColumns.has("author")) {
    database.exec("ALTER TABLE task_message_search_documents ADD COLUMN author TEXT NOT NULL DEFAULT ''");
  }
  for (const [column, definition] of [
    ["client_user_message_id", "TEXT NOT NULL DEFAULT ''"],
    ["message_key", "TEXT NOT NULL DEFAULT ''"],
    ["source_alias", "TEXT NOT NULL DEFAULT ''"],
    ["semantic_slot", "TEXT NOT NULL DEFAULT ''"],
    ["pin_eligible", "INTEGER NOT NULL DEFAULT 0"],
  ]) {
    if (!searchColumns.has(column)) {
      database.exec(`ALTER TABLE task_message_search_documents ADD COLUMN ${column} ${definition}`);
    }
  }
  migrateReceiptBackedUserItemIds(database);
  database.exec(`
    CREATE TRIGGER IF NOT EXISTS task_read_model_subagent_insert
    AFTER INSERT ON task_read_model_messages
    WHEN new.provider = 'codex' AND instr(new.item_id, ':subagent:') > 0
      AND (new.role != 'agent' OR new.kind != 'subagent'
        OR trim(new.author) = '' OR trim(new.agent_thread_id) = '')
    BEGIN
      UPDATE task_read_model_messages
      SET role = 'agent',
          author = CASE WHEN trim(author) = '' THEN 'Субагент (модель неизвестна)' ELSE author END,
          kind = 'subagent',
          agent_thread_id = CASE
            WHEN trim(agent_thread_id) = ''
            THEN substr(item_id, instr(item_id, ':subagent:') + length(':subagent:'))
            ELSE agent_thread_id
          END
      WHERE provider = new.provider AND thread_id = new.thread_id
        AND turn_position = new.turn_position AND position = new.position;
    END;
    CREATE TRIGGER IF NOT EXISTS task_read_model_subagent_update
    AFTER UPDATE OF item_id, role, author, kind, agent_thread_id ON task_read_model_messages
    WHEN new.provider = 'codex' AND instr(new.item_id, ':subagent:') > 0
      AND (new.role != 'agent' OR new.kind != 'subagent'
        OR trim(new.author) = '' OR trim(new.agent_thread_id) = '')
    BEGIN
      UPDATE task_read_model_messages
      SET role = 'agent',
          author = CASE WHEN trim(author) = '' THEN 'Субагент (модель неизвестна)' ELSE author END,
          kind = 'subagent',
          agent_thread_id = CASE
            WHEN trim(agent_thread_id) = ''
            THEN substr(item_id, instr(item_id, ':subagent:') + length(':subagent:'))
            ELSE agent_thread_id
          END
      WHERE provider = new.provider AND thread_id = new.thread_id
        AND turn_position = new.turn_position AND position = new.position;
    END;
    CREATE TRIGGER IF NOT EXISTS task_message_search_subagent_insert
    AFTER INSERT ON task_message_search_documents
    WHEN new.provider = 'codex' AND instr(new.item_id, ':subagent:') > 0
      AND (new.role != 'agent' OR trim(new.author) = '')
    BEGIN
      UPDATE task_message_search_documents
      SET role = 'agent',
          author = CASE WHEN trim(author) = '' THEN 'Субагент (модель неизвестна)' ELSE author END
      WHERE id = new.id;
    END;
    CREATE TRIGGER IF NOT EXISTS task_message_search_subagent_update
    AFTER UPDATE OF item_id, role, author ON task_message_search_documents
    WHEN new.provider = 'codex' AND instr(new.item_id, ':subagent:') > 0
      AND (new.role != 'agent' OR trim(new.author) = '')
    BEGIN
      UPDATE task_message_search_documents
      SET role = 'agent',
          author = CASE WHEN trim(author) = '' THEN 'Субагент (модель неизвестна)' ELSE author END
      WHERE id = new.id;
    END;
  `);
  database.prepare(`
    INSERT INTO task_read_model_meta (key, value) VALUES ('schema_version', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(String(TASK_SCHEMA_VERSION));
  configureHistoryOrder(database);
  configureChatResultChronology(database);
  configureChatResultIndex(database);
}

function taskFromRow(row, history = []) {
  if (!row) return null;
  return {
    provider: String(row.provider),
    threadId: String(row.thread_id),
    projectRoot: String(row.project_root ?? ""),
    projectName: String(row.project_name ?? ""),
    sessionCwd: row.session_cwd ? String(row.session_cwd) : null,
    title: String(row.title ?? ""),
    model: row.model ? String(row.model) : null,
    updatedAtMs: Number(row.updated_at_ms) || 0,
    running: Number(row.running) === 1,
    executionOwner: row.execution_owner ? String(row.execution_owner) : null,
    turnId: row.turn_id ? String(row.turn_id) : null,
    lastActivityAtMs: Number(row.last_activity_at_ms) || null,
    stage: String(row.stage ?? ""),
    answer: String(row.answer ?? ""),
    syncedAtMs: Number(row.synced_at_ms) || 0,
    history,
  };
}

function normalizedHistoryReferences(references) {
  const known = new Set();
  return (Array.isArray(references) ? references : []).flatMap((reference, sourceOrder) => {
    const provider = cleanText(reference?.provider, 20).toLowerCase();
    const threadId = cleanText(reference?.threadId, 100);
    const key = `${provider}\0${threadId}`;
    if (!provider || !threadId || known.has(key)) return [];
    known.add(key);
    return [{ provider, threadId, sourceOrder }];
  });
}

function literalPrefixCondition(column, prefix, params) {
  const value = String(prefix ?? "").trim();
  if (!value) return "0";
  params.push(value, value);
  return `substr(${column}, 1, length(?)) = ?`;
}

function historyPageQuery(references, {
  hiddenProvider = "",
  hiddenTurnIdPrefixes = [],
  hiddenPrompts = [],
  hiddenAnswerPrefixes = [],
  hiddenClientUserMessageIdPrefixes = [],
  hiddenMessageTexts = [],
  hiddenMessageTextPrefixes = [],
  emptyCompletionText = "",
  completedOnly = false,
} = {}, positions = null) {
  const params = [];
  const referenceSql = references.map((reference) => {
    params.push(reference.provider, reference.threadId, reference.sourceOrder);
    return "(?, ?, ?)";
  }).join(", ");
  const hidden = [];
  for (const prefix of hiddenTurnIdPrefixes) {
    hidden.push(literalPrefixCondition("turns.id", prefix, params));
  }
  for (const prompt of hiddenPrompts) {
    const value = String(prompt ?? "").trim();
    if (!value) continue;
    params.push(value);
    hidden.push("trim(turns.prompt) = ?");
  }
  for (const prefix of hiddenAnswerPrefixes) {
    hidden.push(literalPrefixCondition("trim(turns.answer)", prefix, params));
  }
  for (const prefix of hiddenClientUserMessageIdPrefixes) {
    const condition = literalPrefixCondition("messages.client_user_message_id", prefix, params);
    hidden.push(`EXISTS (
      SELECT 1 FROM task_read_model_messages messages
      WHERE messages.provider = turns.provider AND messages.thread_id = turns.thread_id
        AND messages.turn_position = turns.position AND ${condition}
    )`);
  }
  for (const text of hiddenMessageTexts) {
    const value = String(text ?? "").trim();
    if (!value) continue;
    params.push(value);
    hidden.push(`EXISTS (
      SELECT 1 FROM task_read_model_messages messages
      WHERE messages.provider = turns.provider AND messages.thread_id = turns.thread_id
        AND messages.turn_position = turns.position AND trim(messages.text) = ?
    )`);
  }
  for (const prefix of hiddenMessageTextPrefixes) {
    const condition = literalPrefixCondition("trim(messages.text)", prefix, params);
    hidden.push(`EXISTS (
      SELECT 1 FROM task_read_model_messages messages
      WHERE messages.provider = turns.provider AND messages.thread_id = turns.thread_id
        AND messages.turn_position = turns.position AND ${condition}
    )`);
  }
  const completionText = String(emptyCompletionText ?? "").trim();
  if (completionText) {
    params.push(completionText);
    hidden.push(`(
      trim(turns.prompt) = '' AND trim(turns.answer) = ?
      AND NOT EXISTS (
        SELECT 1 FROM task_read_model_messages messages
        WHERE messages.provider = turns.provider AND messages.thread_id = turns.thread_id
          AND messages.turn_position = turns.position AND messages.role = 'user'
          AND (trim(messages.text) <> '' OR messages.attachments_json <> '[]')
      )
    )`);
  }
  let visibleSql = "1";
  const provider = cleanText(hiddenProvider, 20).toLowerCase();
  if (provider && hidden.length) {
    params.push(provider);
    visibleSql = `NOT (turns.provider = ? AND (${hidden.join(" OR ")}))`;
    const providerParam = params.pop();
    params.splice(references.length * 3, 0, providerParam);
  }
  const messageCountSql = `
    (
      SELECT COUNT(*) FROM task_read_model_messages messages
      WHERE messages.provider = turns.provider AND messages.thread_id = turns.thread_id
        AND messages.turn_position = turns.position AND messages.role = 'user'
        AND (trim(messages.text) <> '' OR messages.attachments_json <> '[]'
          OR turns.attachments_json <> '[]')
    )
    + (
      SELECT COUNT(*) FROM task_read_model_messages messages
      WHERE messages.provider = turns.provider AND messages.thread_id = turns.thread_id
        AND messages.turn_position = turns.position AND messages.kind = 'subagent'
        AND (trim(messages.text) <> '' OR messages.attachments_json <> '[]')
    )
    + CASE WHEN (turns.completed = 1 OR turns.active = 0) AND EXISTS (
      SELECT 1 FROM task_read_model_messages messages
      WHERE messages.provider = turns.provider AND messages.thread_id = turns.thread_id
        AND messages.turn_position = turns.position AND messages.role = 'agent'
        AND messages.kind <> 'subagent'
        AND (trim(messages.text) <> '' OR messages.attachments_json <> '[]')
    ) THEN 1 ELSE 0 END
    + CASE WHEN trim(turns.prompt) <> '' AND NOT EXISTS (
      SELECT 1 FROM task_read_model_messages messages
      WHERE messages.provider = turns.provider AND messages.thread_id = turns.thread_id
        AND messages.turn_position = turns.position AND messages.role = 'user'
        AND (trim(messages.text) <> '' OR messages.attachments_json <> '[]'
          OR turns.attachments_json <> '[]')
    ) THEN 1 ELSE 0 END
    + CASE WHEN trim(turns.answer) <> '' AND (turns.completed = 1 OR turns.active = 0)
      AND NOT EXISTS (
        SELECT 1 FROM task_read_model_messages messages
        WHERE messages.provider = turns.provider AND messages.thread_id = turns.thread_id
          AND messages.turn_position = turns.position AND messages.role = 'agent'
          AND messages.kind <> 'subagent'
          AND (trim(messages.text) <> '' OR messages.attachments_json <> '[]')
      ) THEN 1 ELSE 0 END
  `;
  const base = `WITH selected_threads(provider, thread_id, source_order) AS (
    VALUES ${referenceSql}
  ), base_turns AS MATERIALIZED (
    SELECT turns.provider, turns.thread_id, turns.position, selected_threads.source_order,
      COALESCE(
        julianday(turns.started_at),
        (
          SELECT MIN(candidate_time) FROM (
            SELECT julianday(messages.time) AS candidate_time
            FROM task_read_model_messages messages
            WHERE messages.provider = turns.provider AND messages.thread_id = turns.thread_id
              AND messages.turn_position = turns.position
            UNION ALL SELECT julianday(turns.completed_at)
          ) WHERE candidate_time IS NOT NULL
        )
      ) AS sort_time,
      ${messageCountSql} AS message_count
    FROM task_read_model_turns turns
    JOIN selected_threads ON selected_threads.provider = turns.provider
      AND selected_threads.thread_id = turns.thread_id
    WHERE ${visibleSql}${completedOnly ? " AND turns.completed = 1 AND turns.active = 0" : ""}
      ${positions ? `AND turns.position IN (${positions.map(() => "?").join(",")})` : ""}
  )`;
  if (positions) params.push(...positions);
  return { base, cte: base + HISTORY_CHRONOLOGY, params };
}

const HISTORY_CHRONOLOGY = `, turn_groups AS (
    SELECT base_turns.*,
      SUM(CASE WHEN sort_time IS NOT NULL THEN 1 ELSE 0 END) OVER (
        ORDER BY source_order, position ROWS UNBOUNDED PRECEDING
      ) AS previous_time_group,
      SUM(CASE WHEN sort_time IS NOT NULL THEN 1 ELSE 0 END) OVER (
        ORDER BY source_order DESC, position DESC ROWS UNBOUNDED PRECEDING
      ) AS next_time_group
    FROM base_turns
  ), visible_turns AS (
    SELECT turn_groups.*,
      COALESCE(
        sort_time,
        MAX(sort_time) OVER (PARTITION BY next_time_group),
        MAX(sort_time) OVER (PARTITION BY previous_time_group)
      ) AS chronology_anchor
    FROM turn_groups
  )`;

function hasHistoryTotals(database, { provider, threadId }) {
  return Boolean(database.prepare("SELECT 1 FROM chat_thread_totals WHERE provider=? AND thread_id=?")
    .get(provider, threadId));
}

function rebuildHistoryOrder(database, task, positions = null, projectResultDates = true) {
  const keys = [task.provider, task.threadId];
  const { base, params } = historyPageQuery([{ ...task, sourceOrder: 0 }], CHAT_HISTORY_VISIBILITY, positions);
  if (!positions) {
    database.prepare("DELETE FROM chat_turn_order WHERE provider = ? AND thread_id = ?").run(...keys);
  } else if (positions.length) {
    // An updated turn can become invisible while retaining its SQLite position.
    database.prepare(`DELETE FROM chat_turn_order WHERE provider = ? AND thread_id = ?
      AND position IN (SELECT value FROM json_each(?))`).run(...keys, JSON.stringify(positions));
  }
  database.prepare(`INSERT OR REPLACE INTO chat_turn_order (provider, thread_id, position, sort_time, message_count)
    ${base} SELECT provider, thread_id, position, sort_time, message_count FROM base_turns`).run(...params);
  database.prepare(`INSERT OR REPLACE INTO chat_thread_totals
    (provider, thread_id, turns, messages, earliest, latest, undated, first_time, last_time)
    SELECT ?, ?, COUNT(*), COALESCE(SUM(message_count), 0), MIN(sort_time), MAX(sort_time),
      COUNT(*) - COUNT(sort_time),
      (SELECT sort_time FROM chat_turn_order WHERE provider = ? AND thread_id = ?
        AND sort_time IS NOT NULL ORDER BY position LIMIT 1),
      (SELECT sort_time FROM chat_turn_order WHERE provider = ? AND thread_id = ?
        AND sort_time IS NOT NULL ORDER BY position DESC LIMIT 1)
    FROM chat_turn_order WHERE provider = ? AND thread_id = ?`).run(...keys, ...keys, ...keys, ...keys);
  if (projectResultDates) {
    const datedTurns = database.prepare(`
      SELECT t.id, o.sort_time FROM chat_turn_order o
      JOIN task_read_model_turns t USING (provider, thread_id, position)
      WHERE o.provider = ? AND o.thread_id = ?
      ORDER BY o.position
    `).all(...keys);
    writeChatResultChronology(database, ...keys, datedTurns.map(row => ({
      id: row.id, datedMs: sqliteHistoryTimestamp(row.sort_time),
    })));
  }
}

function configureHistoryOrder(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS chat_turn_order (
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, position INTEGER NOT NULL,
      sort_time REAL, message_count INTEGER NOT NULL,
      PRIMARY KEY (provider, thread_id, position),
      FOREIGN KEY (provider, thread_id, position)
        REFERENCES task_read_model_turns (provider, thread_id, position) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS chat_turn_order_time ON chat_turn_order(provider, thread_id, sort_time, position);
    CREATE TABLE IF NOT EXISTS chat_thread_totals (
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, turns INTEGER NOT NULL, messages INTEGER NOT NULL,
      earliest REAL, latest REAL, undated INTEGER NOT NULL, first_time REAL, last_time REAL,
      PRIMARY KEY (provider, thread_id),
      FOREIGN KEY (provider, thread_id) REFERENCES task_read_model_tasks(provider, thread_id) ON DELETE CASCADE
    ) WITHOUT ROWID;
  `);
  // An older writer or an offline import can change the same SQLite file. Invalidate
  // its summary in that very transaction until the history owner rebuilds the links.
  for (const [table, columns] of [
    ["turns", "position, id, prompt, answer, started_at, completed_at, active, completed, attachments_json, provider, thread_id"],
    ["messages", "turn_position, role, kind, text, time, attachments_json, provider, thread_id"],
  ]) {
    for (const event of ["INSERT", "DELETE", "UPDATE"]) {
      const invalidate = scope => `DELETE FROM chat_thread_totals
        WHERE provider = ${scope}.provider AND thread_id = ${scope}.thread_id;`;
      database.exec(`CREATE TRIGGER IF NOT EXISTS chat_turn_order_${table}_${event}
        AFTER ${event === "UPDATE" ? "UPDATE OF " + columns : event} ON task_read_model_${table}
        BEGIN ${event !== "INSERT" ? invalidate("OLD") : ""} ${event !== "DELETE" ? invalidate("NEW") : ""} END`);
    }
  }
}

function indexedChatPage(database, references, before, limit, measure) {
  const selected = refs => refs.map(() => "(?, ?, ?)").join(", ");
  const bindings = refs => refs.flatMap(ref => [ref.provider, ref.threadId, ref.sourceOrder]);
  const summaries = measure("history-thread-totals", () => database.prepare(`WITH refs(provider,thread_id,n) AS (VALUES ${selected(references)})
    SELECT refs.provider,refs.thread_id AS threadId,n AS sourceOrder,s.turns,s.messages,
      s.earliest,s.latest,s.undated,s.first_time,s.last_time,
      s.turns IS NULL AND EXISTS (SELECT 1 FROM task_read_model_turns t WHERE t.provider=refs.provider
        AND t.thread_id=refs.thread_id) AS dirty
    FROM refs LEFT JOIN chat_thread_totals s USING(provider,thread_id) ORDER BY n`).all(...bindings(references)));
  if (summaries.some(s => s.dirty)) return null;
  const threads = summaries.filter(s => s.turns > 0);
  const total = threads.reduce((sum, s) => sum + s.turns, 0);
  const messageTotal = threads.reduce((sum, s) => sum + s.messages, 0);
  const end = Math.min(before ?? total, total);
  const start = Math.max(0, end - limit);
  const result = { total, messageTotal, start, end, rows: [] };
  if (start === end) return result;

  let offset = 0;
  const older = [];
  const inside = [];
  const newer = [];
  for (const thread of threads) {
    const next = offset + thread.turns;
    if (next <= start) older.push(thread);
    else if (offset >= end) newer.push(thread);
    else inside.push(thread);
    offset = next;
  }
  // Rotated Threads usually occupy disjoint time ranges. Legacy undated rows borrow
  // the next dated row (or the previous at the end); include that possible boundary.
  const latestOlder = older.reduce((time, s) => Math.max(time, s.latest ?? -Infinity), -Infinity);
  const earliestNewer = newer.reduce((time, s) => Math.min(time, s.earliest ?? Infinity), Infinity);
  const leftBound = older.some(s => s.undated) ? Math.max(latestOlder, inside[0].first_time) : latestOlder;
  const rightBound = newer.some(s => s.undated) ? Math.min(earliestNewer, inside.at(-1).last_time) : earliestNewer;
  const bounded = inside.every(s => !s.undated && s.earliest >= leftBound && s.latest <= rightBound);
  const sources = bounded ? inside : threads;
  let sql;
  let args;
  if (bounded && sources.length === 1) {
    sql = `SELECT provider,thread_id,position,sort_time AS chronology_anchor,0 AS source_order
      FROM chat_turn_order WHERE provider=? AND thread_id=?
      ORDER BY sort_time DESC,position DESC LIMIT ? OFFSET ?`;
    args = [sources[0].provider, sources[0].threadId];
  } else {
    const base = `WITH refs(provider,thread_id,source_order) AS (VALUES ${selected(sources)}),
      base_turns AS (SELECT o.provider,o.thread_id,o.position,o.sort_time,refs.source_order
        FROM refs JOIN chat_turn_order o USING(provider,thread_id))`;
    sql = bounded
      ? base + " SELECT *,sort_time AS chronology_anchor FROM base_turns ORDER BY sort_time DESC,source_order DESC,position DESC"
      : base + HISTORY_CHRONOLOGY + " SELECT * FROM visible_turns ORDER BY chronology_anchor DESC,source_order DESC,position DESC";
    sql += " LIMIT ? OFFSET ?";
    args = bindings(sources);
  }
  const skippedNewer = bounded ? newer.reduce((sum, s) => sum + s.turns, 0) : 0;
  const selectionStage = bounded ? "history-indexed-range" : "history-indexed-chronology";
  result.rows = measure(selectionStage, () => database.prepare(`WITH picked AS MATERIALIZED (${sql})
    SELECT t.* FROM picked LEFT JOIN task_read_model_turns t USING(provider,thread_id,position)
    ORDER BY picked.chronology_anchor,picked.source_order,picked.position`)
    .all(...args, end - start, total - end - skippedNewer));
  return result;
}

export class LocalTaskSyncStore {
  #filePath;
  #databaseFile;
  #terminalDatabaseFile;
  #messageCommandDatabaseFile;
  #readCodexRolloutUsers;
  #retainedRolloutRepairs = new Map();
  #rolloutRetryAfter = new Map();
  #database = null;
  #orderBackfill = null;
  #historyLimit;
  #taskLimit;
  #canonicalizeProjectRoot;
  #canonicalizeValue;
  #mutations = new AsyncSqliteMutationQueue({
    canOvertake: (interactive, background) => this.#independentHistoryMutations(interactive, background),
  });
  #writeHistoryInWorker;
  #historyWriter;
  #historyRecoveryReader;
  #terminalProjectionReader;
  #ownsTerminalProjectionReader;
  #historyRecoveryLifetime = new AbortController();
  #closing;
  #mutationTimeoutMs;
  #revision = 0;

  constructor({
    filePath,
    databaseFile = path.join(path.dirname(filePath), "journal.sqlite"),
    terminalDatabaseFile = path.join(path.dirname(databaseFile), "runtime.sqlite"),
    messageCommandDatabaseFile = path.join(path.dirname(databaseFile), "message-command-ledger.sqlite"),
    historyLimit = DEFAULT_HISTORY_LIMIT,
    taskLimit = DEFAULT_TASK_LIMIT,
    canonicalizeProjectRoot = (projectRoot) => projectRoot,
    canonicalizeValue = (value) => value,
    mutationTimeoutMs = 2_000,
    writeHistoryInWorker = false,
    readCodexRolloutUsers = null,
    terminalProjectionReader = null,
  }) {
    this.#filePath = path.resolve(filePath);
    this.#databaseFile = path.resolve(databaseFile);
    this.#terminalDatabaseFile = path.resolve(terminalDatabaseFile);
    this.#messageCommandDatabaseFile = path.resolve(messageCommandDatabaseFile);
    this.#historyLimit = Math.max(1, Number(historyLimit) || DEFAULT_HISTORY_LIMIT);
    this.#taskLimit = Math.max(1, Number(taskLimit) || DEFAULT_TASK_LIMIT);
    this.#canonicalizeProjectRoot = canonicalizeProjectRoot;
    this.#canonicalizeValue = canonicalizeValue;
    this.#mutationTimeoutMs = mutationTimeoutMs;
    this.#writeHistoryInWorker = writeHistoryInWorker;
    this.#readCodexRolloutUsers = readCodexRolloutUsers;
    this.#terminalProjectionReader = terminalProjectionReader;
    this.#ownsTerminalProjectionReader = !terminalProjectionReader;
  }

  static serveHistoryWriter(port, options) {
    const store = new LocalTaskSyncStore(options);
    // Schema and migrations are owned by load() on the main connection.
    store.#database = new DatabaseSync(store.#databaseFile);
    store.#database.exec("PRAGMA busy_timeout = 0; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON");
    port.on("message", (request) => {
      if (request === null) {
        store.#database.close();
        port.close();
        return;
      }
      const { task, history, snapshot, nowMs, trace, missingTurnOnly, historyReceipt } = request;
      const timing = trace ? { transactionMs: 0, committedAt: null } : null;
      const started = timing ? performance.now() : 0;
      const previousRevision = store.revision;
      try {
        const changed = store.#recordHistory(task, history, snapshot, nowMs, timing, missingTurnOnly, historyReceipt);
        port.postMessage({ value: {
          changed, wrote: store.revision !== previousRevision,
          ...(timing ? { timing: { ...timing, workerExecutionMs: performance.now() - started } } : {}),
        } });
      } catch (error) {
        const { message, code, errcode } = error;
        port.postMessage({ error: {
          message, code, errcode,
          ...(timing ? { historyTiming: { ...timing, workerExecutionMs: performance.now() - started } } : {}),
        } });
      }
    });
  }

  async #open() {
    if (this.#database) return this.#database;
    await mkdir(path.dirname(this.#databaseFile), { recursive: true });
    return this.#mutations.run(() => {
      if (this.#database) return this.#database;
      let database;
      try {
        database = new DatabaseSync(this.#databaseFile);
        configure(database);
        this.#database = database;
        return database;
      } catch (error) {
        database?.close();
        throw error;
      }
    }, { timeoutMs: this.#mutationTimeoutMs });
  }

  #taskRow(task) {
    return this.#database.prepare(`
      SELECT * FROM task_read_model_tasks WHERE provider = ? AND thread_id = ?
    `).get(cleanText(task?.provider, 20).toLowerCase(), cleanText(task?.threadId, 100));
  }

  #readHistory(task, limit = this.#historyLimit) {
    const provider = cleanText(task?.provider, 20).toLowerCase();
    const threadId = cleanText(task?.threadId, 100);
    if (!provider || !threadId) return [];
    const safeLimit = Math.max(1, Math.min(
      Math.floor(Number(limit) || this.#historyLimit),
      this.#historyLimit,
    ));
    const turns = this.#database.prepare(`
      SELECT * FROM task_read_model_turns
      WHERE provider = ? AND thread_id = ?
      ORDER BY position DESC LIMIT ?
    `).all(provider, threadId, safeLimit).reverse();
    return this.#hydrateHistoryRows(turns);
  }

  #hydrateHistoryRows(turns) {
    if (!turns.length) return [];
    const first = turns[0];
    const singleThread = turns.every(row => row.provider === first.provider && row.thread_id === first.thread_id);
    // A fixed primary-key prefix lets SQLite return messages in position order
    // without copying their text and attachments through a temporary sort.
    const messages = singleThread ? this.#database.prepare(`
      SELECT * FROM task_read_model_messages
      WHERE provider = ? AND thread_id = ? AND turn_position IN (${turns.map(() => "?").join(", ")})
      ORDER BY turn_position, position
    `).all(first.provider, first.thread_id, ...turns.map(row => Number(row.position))) : this.#database.prepare(`
      SELECT * FROM task_read_model_messages
      WHERE (provider, thread_id, turn_position) IN (${turns.map(() => "(?, ?, ?)").join(", ")})
      ORDER BY provider, thread_id, turn_position, position
    `).all(...turns.flatMap((row) => [row.provider, row.thread_id, Number(row.position)]));
    const messagesByTurn = new Map();
    for (const row of messages) {
      const key = `${row.provider}\0${row.thread_id}\0${Number(row.turn_position)}`;
      const turnMessages = messagesByTurn.get(key) ?? [];
      const origin = parseInterstreamOrigin(row.origin_json);
      const responseAnnotationReferences = storedResponseAnnotationReferences(row.response_annotation_references_json);
      turnMessages.push({
        itemId: String(row.item_id ?? ""),
        ...(row.client_user_message_id
          ? { clientUserMessageId: String(row.client_user_message_id) }
          : {}),
        ...(row.source_occurrence_id
          ? { sourceOccurrenceId: String(row.source_occurrence_id) }
          : {}),
        role: String(row.role),
        text: String(row.text),
        ...(row.role === "user" && row.client_user_message_id && typeof row.display_text === "string"
          ? { userDisplay: { provider: row.provider, threadId: row.thread_id,
            clientUserMessageId: row.client_user_message_id, text: row.display_text } } : {}),
        ...(row.author ? { author: String(row.author) } : {}),
        ...(origin ? { origin } : {}),
        ...(row.kind ? { kind: String(row.kind) } : {}),
        ...(row.agent_thread_id ? { agentThreadId: String(row.agent_thread_id) } : {}),
        ...(row.model ? { model: String(row.model) } : {}),
        ...(row.phase ? { phase: String(row.phase) } : {}),
        ...(row.time ? { time: String(row.time) } : {}),
        ...(row.role === "user" ? storedUserAnnotationFields(row, row.provider, row.client_user_message_id)
          : { responseAnnotations: [] }),
        ...(Array.isArray(responseAnnotationReferences)
          ? { responseAnnotationReferences }
          : {}),
        ...(row.response_annotation_request
          ? { responseAnnotationRequest: String(row.response_annotation_request) }
          : {}),
        attachments: parseJsonArray(row.attachments_json),
      });
      messagesByTurn.set(key, turnMessages);
    }
    const restoredFinals = this.#readRetainedImageFinals(turns, messagesByTurn);
    return turns.map((row) => {
      const promptOrigin = parseInterstreamOrigin(row.prompt_origin_json);
      const key = `${row.provider}\0${row.thread_id}\0${Number(row.position)}`;
      return withDurableMessageMetadata({
        id: String(row.id ?? ""),
        prompt: String(row.prompt ?? ""),
        ...(row.prompt_author ? { promptAuthor: String(row.prompt_author) } : {}),
        ...(promptOrigin ? { promptOrigin } : {}),
        answer: restoredFinals.get(key) ?? String(row.answer ?? ""),
        status: String(row.status ?? ""),
        active: Number(row.active) === 1,
        completed: Number(row.completed) === 1,
        ...(row.terminal_failure_code ? { terminalFailureCode: row.terminal_failure_code } : {}),
        ...(row.terminal_failure_detail ? { terminalFailureDetail: row.terminal_failure_detail } : {}),
        ...(row.completed_at_revision > 0 ? { completedAtRevision: Number(row.completed_at_revision) } : {}),
        ...(row.user_message_authority === "terminal-ledger"
          ? { userMessageAuthority: "terminal-ledger" }
          : {}),
        ...(row.user_message_authority === "terminal-ledger"
          && Number(row.user_message_recovery_version) >= 2
          ? { userMessageRecoveryVersion: Number(row.user_message_recovery_version) }
          : {}),
        ...(row.user_message_snapshot_authority === "complete"
          ? { userMessageSnapshotAuthority: "complete" }
          : {}),
        ...(row.started_at ? { startedAt: String(row.started_at) } : {}),
        ...(row.completed_at ? { completedAt: String(row.completed_at) } : {}),
        promptAnnotations: cleanResponseAnnotations(parseJsonArray(row.prompt_annotations_json)),
        ...(row.prompt_request ? { promptRequest: String(row.prompt_request) } : {}),
        attachments: parseJsonArray(row.attachments_json),
        activities: parseJsonArray(row.activities_json),
        ...(parseJsonArray(row.activity_groups_json).length
          ? { activityGroups: parseJsonArray(row.activity_groups_json) }
          : {}),
        messages: messagesByTurn.get(key) ?? [],
      }, { provider: row.provider, threadId: row.thread_id });
    });
  }

  #readRetainedImageFinals(rows, messagesByTurn) {
    const restored = new Map();
    // Older refreshes could save a rollout image row over the committed final.
    // Only that legacy shape needs a terminal read. Normal refresh replaces it.
    const candidates = rows.flatMap(row => {
      if (row.provider !== "codex" || !row.completed || row.active || !(row.completed_at_revision > 0)) return [];
      const key = `${row.provider}\0${row.thread_id}\0${Number(row.position)}`;
      const messages = messagesByTurn.get(key) ?? [];
      const agents = messages.filter(message => message.role === "agent" && message.kind !== "subagent");
      return agents.length === 1 && agents[0].itemId === `${row.id}:rollout-agent:image`
        ? [{ row, key, messages, preview: agents[0] }] : [];
    });
    if (!candidates.length || !existsSync(this.#terminalDatabaseFile)) return restored;
    let database;
    try {
      database = new DatabaseSync(this.#terminalDatabaseFile, { readOnly: true });
      const columns = new Set(database.prepare("PRAGMA table_info(provider_turn_terminals)").all().map(row => row.name));
      if (!["terminal_revision", "final_answer", "payload_json", "payload_bytes"].every(column => columns.has(column))) return restored;
      const terminal = database.prepare(`SELECT final_answer, payload_json FROM provider_turn_terminals
        WHERE provider = 'codex' AND thread_id = ? AND turn_id = ? AND terminal_revision = ?
          AND final_answer <> '' AND payload_bytes BETWEEN 1 AND ?`);
      for (const { row, key, messages, preview } of candidates) {
        const record = terminal.get(row.thread_id, row.id, row.completed_at_revision, TERMINAL_IDENTITY_RECOVERY_PAYLOAD_MAX_BYTES);
        if (!record) continue;
        const { final_answer: text } = record;
        let payload;
        try { payload = JSON.parse(record.payload_json); } catch { continue; }
        const history = payload?.history;
        const responseItemId = typeof history?.responseText === "string" && history.responseText.trim() === text.trim()
          ? history.responseItemId : null;
        const responseAnnotationReferences = committedAnswerReferences({ text }, payload);
        // History may already have imported generated images for this turn while
        // the attachment recovery owner is still enriching the terminal.
        const retainedImages = preview.attachments.filter(attachment => String(attachment?.id ?? "").startsWith("codex-generated-"));
        const attachments = mergeTerminalResponseAttachments(
          history?.responseAttachments ?? payload?.completion?.responseAttachments,
          retainedImages,
        );
        messages[messages.indexOf(preview)] = {
          ...preview,
          itemId: responseItemId || `${row.id}:agent:final`,
          phase: "final",
          text,
          attachments: cleanAttachments(attachments),
          ...(responseAnnotationReferences ? { responseAnnotationReferences } : {}),
        };
        restored.set(key, text);
      }
    } catch (error) {
      if (!sqliteContention(error)) throw error;
    } finally { database?.close(); }
    return restored;
  }

  #readTask(task, withHistory = false) {
    const row = this.#taskRow(task);
    return taskFromRow(row, withHistory ? this.#readHistory(task) : []);
  }

  #latestJournalModel(task, { missingJournalOkay = true, journalScope } = {}) {
    const provider = cleanText(task?.provider, 20).toLowerCase();
    const threadId = cleanText(task?.threadId, 100);
    if (!provider || !threadId) return null;
    journalScope?.modelThreads.add(threadId);
    let rows;
    try {
      rows = this.#database.prepare(`
        SELECT record_json FROM journal_records
        WHERE provider = ? AND thread_id = ?
        ORDER BY completed_at_ms DESC
        LIMIT 100
      `).all(provider, threadId);
    } catch (error) {
      if (missingJournalOkay && /no such table:\s*journal_records/iu.test(String(error?.message ?? ""))) {
        return null;
      }
      throw error;
    }
    for (const row of rows) {
      if (!row?.record_json) continue;
      let record;
      try { record = JSON.parse(String(row.record_json)); } catch { continue; }
      const model = cleanText(record?.model, 100);
      if (model) return model;
    }
    return null;
  }

  #withJournalSubagentModels(task, history, { missingJournalOkay = true, journalScope } = {}) {
    const provider = cleanText(task?.provider, 20).toLowerCase();
    if (!provider) return history;
    const models = new Map();
    let changed = false;
    const hydrated = (Array.isArray(history) ? history : []).map((turn) => ({
      ...turn,
      messages: (Array.isArray(turn?.messages) ? turn.messages : []).map((message) => {
        if (message?.kind !== "subagent") return message;
        const threadId = cleanText(message?.agentThreadId, 100);
        if (!threadId) return message;
        let model = cleanText(message?.model, 100);
        if (!model) {
          if (!models.has(threadId)) {
            models.set(threadId, this.#latestJournalModel(
              { provider, threadId },
              { missingJournalOkay, journalScope },
            ));
          }
          model = cleanText(models.get(threadId), 100);
        }
        if (!model) return message;
        const author = persistedCodexSubagentAuthor(model);
        if (message.model === model && message.author === author) return message;
        changed = true;
        return { ...message, model, author };
      }),
    }));
    return changed ? hydrated : history;
  }

  #reconcileHistoryWithJournal(task, history, { missingJournalOkay = true, journalScope } = {}) {
    const provider = cleanText(task?.provider, 20).toLowerCase();
    const threadId = cleanText(task?.threadId, 100);
    const turns = Array.isArray(history) ? history : [];
    const turnIds = [...new Set(turns.map((turn) => cleanText(turn?.id, 100)).filter(Boolean))];
    if (journalScope) journalScope.turnIds = turnIds;
    if (!provider || !threadId || !turnIds.length) return turns;
    let rows;
    try {
      rows = this.#database.prepare(`
        -- Resolve identities through the two indexes before reading full JSON records.
        WITH wanted AS MATERIALIZED (SELECT value FROM json_each(?)),
        matched AS MATERIALIZED (
          SELECT provider, thread_id, turn_id FROM journal_records
          WHERE provider = ? AND thread_id = ? AND turn_id IN (SELECT value FROM wanted)
          UNION ALL
          SELECT provider, thread_id, turn_id FROM journal_records
          WHERE provider = ? AND task_thread_id = ?
            AND thread_id IS NOT ? AND turn_id IN (SELECT value FROM wanted)
        )
        SELECT matched.turn_id, journal.record_json
        FROM matched
        CROSS JOIN journal_records AS journal ON journal.provider = matched.provider
          AND journal.thread_id IS matched.thread_id AND journal.turn_id = matched.turn_id
      `).all(JSON.stringify(turnIds), provider, threadId, provider, threadId, threadId);
      // Only a second physical row for a turn makes the legacy query order observable.
      if (new Set(rows.map((row) => row.turn_id)).size !== rows.length) {
        const placeholders = turnIds.map(() => "?").join(", ");
        rows = this.#database.prepare(`
          SELECT turn_id, record_json FROM journal_records
          WHERE provider = ?
            AND (task_thread_id = ? OR thread_id = ?)
            AND turn_id IN (${placeholders})
        `).all(provider, threadId, threadId, ...turnIds);
      }
    } catch (error) {
      if (missingJournalOkay && /no such table:\s*journal_records/iu.test(String(error?.message ?? ""))) {
        return turns;
      }
      throw error;
    }
    const terminals = new Map();
    for (const row of rows) {
      let record;
      try { record = JSON.parse(String(row.record_json ?? "{}")); } catch { continue; }
      const status = cleanText(record?.status, 40);
      if (!TERMINAL_TURN_STATUSES.has(status.toLowerCase())) continue;
      terminals.set(String(row.turn_id), record);
    }
    if (!terminals.size) return turns;
    return turns.map((turn) => {
      const record = terminals.get(String(turn?.id ?? "").trim());
      if (!record) return turn;
      // A terminal revision can reach chat before the journal repairs its older date.
      return {
        ...turn,
        prompt: cleanText(record.prompt, 12_000) || turn.prompt,
        answer: turn.answer || cleanText(record.body ?? record.text, STORED_HISTORY_ANSWER_CHARS),
        status: (turn.terminalRevision || turn.completedAtRevision) && turn.completed ? turn.status : cleanText(record.status, 40),
        active: false,
        completed: true,
        ...(record.startedAt ? { startedAt: cleanText(record.startedAt, 80) } : {}),
        ...(record.completedAt && !turn.completedAtRevision ? { completedAt: cleanText(record.completedAt, 80) } : {}),
      };
    });
  }

  #backfillTerminalHistoryFromJournal() {
    const tasks = this.#database.prepare(
      "SELECT provider, thread_id FROM task_read_model_tasks",
    ).all();
    for (const row of tasks) {
      const existing = this.#readTask({ provider: row.provider, threadId: row.thread_id }, true);
      if (!existing) continue;
      const repairedHistory = cleanHistory(this.#reconcileHistoryWithJournal(
        existing,
        existing.history,
        { missingJournalOkay: false },
      ), this.#historyLimit, { provider: row.provider });
      const terminals = terminalHistoryTurns(repairedHistory);
      const effectiveSnapshot = terminalSafeSnapshot(existing, {
        active: existing.running === true,
        turnId: existing.turnId,
        executionOwner: existing.executionOwner,
        activityAtMs: existing.lastActivityAtMs,
        stage: existing.stage,
        answer: existing.answer,
      }, terminals);
      const next = {
        ...existing,
        running: effectiveSnapshot.active === true,
        executionOwner: effectiveSnapshot.executionOwner,
        turnId: effectiveSnapshot.turnId,
        lastActivityAtMs: effectiveSnapshot.activityAtMs,
        stage: effectiveSnapshot.stage,
        answer: effectiveSnapshot.answer,
        history: repairedHistory,
      };
      const historyChanged = JSON.stringify(existing.history) !== JSON.stringify(repairedHistory);
      const metadataChanged = taskMetadataChanged(existing, next);
      if (metadataChanged) this.#writeTask(next);
      if (historyChanged) {
        this.#writeHistory(next, repairedHistory);
        this.#reindexStoredHistory(next, repairedHistory, existing.history);
      }
    }
  }

  #recoverTerminalCommandIdentities(references = null, timing = null, { inspectOnly = false } = {}) {
    if (!existsSync(this.#terminalDatabaseFile) || !existsSync(this.#messageCommandDatabaseFile)) {
      return 0;
    }
    let terminalDatabase;
    let ledgerDatabase;
    try {
      terminalDatabase = new DatabaseSync(this.#terminalDatabaseFile, { readOnly: true });
      ledgerDatabase = new DatabaseSync(this.#messageCommandDatabaseFile, { readOnly: true });
      const hasTerminals = terminalDatabase.prepare(`
        SELECT 1 AS present FROM sqlite_schema
        WHERE type = 'table' AND name = 'provider_turn_terminals'
      `).get();
      const hasLedger = ledgerDatabase.prepare(`
        SELECT 1 AS present FROM sqlite_schema
        WHERE type = 'table' AND name = 'message_commands'
      `).get();
      if (!hasTerminals || !hasLedger) return 0;
      const terminalColumns = new Set(terminalDatabase
        .prepare("PRAGMA table_info(provider_turn_terminals)").all()
        .map((column) => String(column.name)));
      const ledgerColumns = new Set(ledgerDatabase
        .prepare("PRAGMA table_info(message_commands)").all()
        .map((column) => String(column.name)));
      if (!["provider", "thread_id", "turn_id", "payload_json", "payload_bytes", "committed_at"]
        .every((column) => terminalColumns.has(column))
        || !["client_user_message_id", "state", "item_json", "receipt_json", "result_json"]
          .every((column) => ledgerColumns.has(column))) return 0;
      const recoveryIndexColumns = terminalDatabase
        .prepare("PRAGMA index_info(provider_turn_terminals_recovery_idx)").all()
        .map((column) => String(column.name));
      if (JSON.stringify(recoveryIndexColumns) !== JSON.stringify([
        "committed_at", "provider", "thread_id", "turn_id", "payload_bytes",
      ])) return 0;
      const candidateByIdentity = references ? terminalDatabase.prepare(`
        SELECT provider, thread_id, turn_id, committed_at, payload_bytes
        FROM provider_turn_terminals
        WHERE provider = ? AND thread_id = ? AND turn_id = ?
      `) : null;
      const candidates = references
        ? references.flatMap((reference) => {
          const candidate = candidateByIdentity.get(reference.provider, reference.threadId, reference.turnId);
          return candidate ? [{ ...candidate, rolloutUsers: reference.rolloutUsers,
            inputAttachmentUsers: reference.inputAttachmentUsers, rolloutRevision: reference.rolloutRevision }] : [];
        })
        : terminalDatabase.prepare(`
        SELECT provider, thread_id, turn_id,
          committed_at, payload_bytes
        FROM provider_turn_terminals INDEXED BY provider_turn_terminals_recovery_idx
        ORDER BY committed_at DESC, provider, thread_id, turn_id
        LIMIT ?
      `).all(TERMINAL_IDENTITY_RECOVERY_LIMIT);
      const payloadByRow = terminalDatabase.prepare(`
        SELECT payload_json FROM provider_turn_terminals
        WHERE provider = ? AND thread_id = ? AND turn_id = ?
      `);
      const ledger = ledgerDatabase.prepare(`
        SELECT client_user_message_id, state, item_json, receipt_json, result_json
        FROM message_commands WHERE client_user_message_id = ?
      `);
      // The position primary key otherwise lets SQLite scan the Thread's large
      // turn rows even though the lookup supplies the complete turn identity.
      const pageTurnByIdentity = references ? this.#database.prepare(`
        SELECT * FROM task_read_model_turns INDEXED BY task_read_model_turns_id
        WHERE provider = ? AND thread_id = ? AND id = ?
      `) : null;
      const histories = new Map();
      const pageRepairs = new Map();
      let recovered = 0;
      let inspectedBytes = 0;
      let acceptedBytes = 0;
      for (const candidate of candidates) {
        const payloadBytes = Number(candidate.payload_bytes) || 0;
        if (payloadBytes <= 0
          || payloadBytes > TERMINAL_IDENTITY_RECOVERY_PAYLOAD_MAX_BYTES
          || inspectedBytes + payloadBytes > TERMINAL_IDENTITY_RECOVERY_INSPECTION_BYTES) {
          continue;
        }
        const payloadJson = payloadByRow.get(
          candidate.provider,
          candidate.thread_id,
          candidate.turn_id,
        )?.payload_json;
        inspectedBytes += payloadBytes;
        let terminalPayload = null;
        try {
          const parsed = JSON.parse(String(payloadJson ?? ""));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            terminalPayload = parsed;
          }
        } catch {
          // Malformed terminal evidence is skipped without consuming the valid
          // payload admission budget.
        }
        if (!terminalPayload) continue;
        if (acceptedBytes + payloadBytes > TERMINAL_IDENTITY_RECOVERY_TOTAL_BYTES) continue;
        acceptedBytes += payloadBytes;
        const provider = String(candidate.provider);
        const threadId = String(candidate.thread_id);
        const turnId = String(candidate.turn_id);
        // Page recovery re-reads the exact durable turn inside the writer lane.
        // It must neither scan the Thread nor overwrite another page/position.
        if (pageTurnByIdentity) {
          const rows = pageTurnByIdentity.all(provider, threadId, turnId);
          const sourceRepair = candidate.rolloutUsers || candidate.inputAttachmentUsers;
          if (rows.length !== 1 || Number(rows[0].completed) !== 1
            || Number(rows[0].active) === 1
            || (sourceRepair
              && (rows[0].user_message_authority !== "terminal-ledger"
                || Number(rows[0].user_message_recovery_version) > TERMINAL_USER_RECOVERY_VERSION
                || Number(rows[0].completed_at_revision) !== candidate.rolloutRevision))
            || (!sourceRepair
              && Number(rows[0].user_message_recovery_version) >= TERMINAL_USER_RECOVERY_VERSION)) continue;
          const [turn] = this.#hydrateHistoryRows(rows);
          const nextTurn = recoverTerminalTurnMessages(
            turn, terminalPayload, ledger, { provider, threadId, turnId }, candidate,
          );
          if (nextTurn === turn) continue;
          if (inspectOnly) return 1;
          const task = { provider, threadId };
          const key = `${provider}\0${threadId}`;
          let update = pageRepairs.get(key);
          if (!update) {
            update = { task, positions: [], turnPositions: [], turns: [], previousTurns: [],
              hadTotals: hasHistoryTotals(this.#database, task) };
            pageRepairs.set(key, update);
          }
          const position = Number(rows[0].position);
          update.positions.push(position);
          const [cleaned] = cleanHistory([nextTurn], 1, { provider });
          if (cleaned) {
            update.turnPositions.push(position);
            update.turns.push(cleaned);
            update.previousTurns.push(turn);
          }
          recovered += 1;
          continue;
        }
        const key = `${provider}\0${threadId}`;
        const history = histories.get(key) ?? this.#readHistory({ provider, threadId });
        histories.set(key, history);
        const position = history.findIndex((turn) => String(turn?.id ?? "").trim() === turnId);
        if (position < 0) continue;
        const nextTurn = recoverTerminalTurnMessages(
          history[position],
          terminalPayload,
          ledger,
          { provider, threadId, turnId },
        );
        if (JSON.stringify(nextTurn) === JSON.stringify(history[position])) continue;
        history[position] = nextTurn;
        recovered += 1;
      }
      const writePageRepairs = (stage, write) => timing ? timing.sync(stage, write) : write();
      for (const { task, positions, turnPositions, turns, previousTurns, hadTotals } of pageRepairs.values()) {
        writePageRepairs("history-terminal-repair-rows", () =>
          this.#writeHistory(task, turns, turnPositions, { rebuildOrder: false, removePositions: positions }));
        // Invalidate the whole-Thread fingerprint once, leaving documents for
        // the Journal and other turns intact.
        writePageRepairs("history-terminal-repair-search", () =>
          this.#reindexStoredHistory(task, turns, previousTurns, ""));
        writePageRepairs("history-terminal-repair-order", () =>
          rebuildHistoryOrder(this.#database, task, hadTotals ? positions : null));
      }
      for (const [key, history] of histories) {
        const [provider, threadId] = key.split("\0");
        const task = this.#readTask({ provider, threadId }, true);
        if (!task) continue;
        const cleaned = cleanHistory(history, this.#historyLimit, { provider });
        if (JSON.stringify(task.history) === JSON.stringify(cleaned)) continue;
        const next = { ...task, history: cleaned };
        this.#writeTask(next);
        this.#writeHistory(next, cleaned);
        this.#reindexStoredHistory(next, cleaned, task.history);
      }
      return recovered;
    } finally {
      terminalDatabase?.close();
      ledgerDatabase?.close();
    }
  }

  #backfillModelsFromJournal() {
    const tasks = this.#database.prepare(`
      SELECT provider, thread_id FROM task_read_model_tasks
      WHERE model IS NULL OR trim(model) = ''
    `).all();
    const update = this.#database.prepare(`
      UPDATE task_read_model_tasks SET model = ?
      WHERE provider = ? AND thread_id = ?
    `);
    for (const task of tasks) {
      const model = this.#latestJournalModel({
        provider: task.provider,
        threadId: task.thread_id,
      }, { missingJournalOkay: false });
      if (model) update.run(model, task.provider, task.thread_id);
    }
  }

  #writeTask(task) {
    this.#database.prepare(`
      INSERT INTO task_read_model_tasks (
        provider, thread_id, project_root, project_name, session_cwd, title,
        model, updated_at_ms, running, execution_owner, turn_id,
        last_activity_at_ms, stage, answer, synced_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, thread_id) DO UPDATE SET
        project_root = excluded.project_root,
        project_name = excluded.project_name,
        session_cwd = excluded.session_cwd,
        title = excluded.title,
        model = COALESCE(excluded.model, task_read_model_tasks.model),
        updated_at_ms = excluded.updated_at_ms,
        running = excluded.running,
        execution_owner = excluded.execution_owner,
        turn_id = excluded.turn_id,
        last_activity_at_ms = excluded.last_activity_at_ms,
        stage = excluded.stage,
        answer = excluded.answer,
        synced_at_ms = excluded.synced_at_ms
    `).run(
      task.provider,
      task.threadId,
      task.projectRoot,
      task.projectName,
      task.sessionCwd,
      task.title,
      task.model,
      task.updatedAtMs,
      task.running ? 1 : 0,
      task.executionOwner,
      task.turnId,
      task.lastActivityAtMs,
      task.stage,
      task.answer,
      task.syncedAtMs,
    );
  }

  #writeHistory(task, history, positions = null, {
    rebuildOrder = true, removePositions = positions, projectResultDates = true,
  } = {}) {
    const provider = task.provider;
    const threadId = task.threadId;
    const hadTotals = rebuildOrder && hasHistoryTotals(this.#database, task);
    const changedPositions = new Set();
    if (removePositions) {
      const remove = this.#database.prepare(`
        DELETE FROM task_read_model_turns WHERE provider = ? AND thread_id = ? AND position = ?
      `);
      for (const position of removePositions) remove.run(provider, threadId, position);
    } else {
      this.#database.prepare(`
        DELETE FROM task_read_model_turns WHERE provider = ? AND thread_id = ?
          AND position NOT BETWEEN 0 AND ?
      `).run(provider, threadId, history.length - 1);
    }
    const turnColumns = [
      "id", "prompt", "answer", "status", "active", "completed",
      "terminal_failure_code", "terminal_failure_detail", "started_at", "completed_at",
      "prompt_author", "prompt_origin_json", "prompt_annotations_json", "prompt_request",
      "attachments_json", "activities_json", "activity_groups_json", "user_message_authority",
      "user_message_snapshot_authority", "user_message_recovery_version", "completed_at_revision",
    ];
    const messageColumns = [
      "item_id", "client_user_message_id", "source_occurrence_id", "role", "text", "author", "kind",
      "agent_thread_id", "model", "phase", "time", "origin_json", "response_annotations_json",
      "response_annotation_request", "response_annotation_references_json", "attachments_json", "display_text",
    ];
    const removeMessages = removePositions ? null : this.#database.prepare(`
      DELETE FROM task_read_model_messages
      WHERE provider = ? AND thread_id = ? AND turn_position = ? AND position NOT BETWEEN 0 AND ?
    `);
    const insertTurn = this.#database.prepare(`
      INSERT INTO task_read_model_turns (provider, thread_id, position, ${turnColumns.join(", ")})
      VALUES (?, ?, ?, ${turnColumns.map(() => "?").join(", ")})
      ON CONFLICT(provider, thread_id, position) ${replaceChangedColumns(turnColumns)}
    `);
    const insertMessage = this.#database.prepare(`
      INSERT INTO task_read_model_messages (provider, thread_id, turn_position, position, ${messageColumns.join(", ")})
      VALUES (?, ?, ?, ?, ${messageColumns.map(() => "?").join(", ")})
      ON CONFLICT(provider, thread_id, turn_position, position) ${replaceChangedColumns(messageColumns)}
    `);
    history.forEach((sourceTurn, index) => {
      const turn = withDurableMessageMetadata(sourceTurn, { provider, threadId });
      const turnPosition = positions ? positions[index] : index;
      const savedTurn = insertTurn.run(
        provider,
        threadId,
        turnPosition,
        turn.id,
        turn.prompt,
        turn.answer,
        turn.status,
        turn.active ? 1 : 0,
        turn.completed ? 1 : 0,
        turn.terminalFailureCode ?? "",
        turn.terminalFailureDetail ?? "",
        turn.startedAt ?? null,
        turn.completedAt ?? null,
        turn.promptAuthor ?? "",
        JSON.stringify(turn.promptOrigin ?? {}),
        JSON.stringify(turn.promptAnnotations),
        turn.promptRequest ?? "",
        JSON.stringify(turn.attachments),
        JSON.stringify(turn.activities),
        JSON.stringify(turn.activityGroups ?? []),
        turn.userMessageAuthority ?? "",
        turn.userMessageSnapshotAuthority ?? "",
        turn.userMessageRecoveryVersion ?? 0,
        turn.completedAtRevision ?? 0,
      );
      const removedMessages = removeMessages?.run(provider, threadId, turnPosition, turn.messages.length - 1);
      if (savedTurn.changes || removedMessages?.changes) {
        changedPositions.add(turnPosition);
      }
      turn.messages.forEach((message, messagePosition) => {
        const savedMessage = insertMessage.run(
          provider,
          threadId,
          turnPosition,
          messagePosition,
          message.itemId,
          message.clientUserMessageId ?? null,
          message.sourceOccurrenceId ?? "",
          message.role,
          message.text,
          message.author ?? "",
          message.kind ?? "",
          message.agentThreadId ?? "",
          message.model ?? "",
          message.phase ?? null,
          message.time ?? null,
          JSON.stringify(message.origin ?? {}),
          JSON.stringify(message.role === "user" && Array.isArray(message.responseAnnotations)
            && !message.responseAnnotations.length ? { version: 1, annotations: [] } : message.responseAnnotations ?? []),
          message.responseAnnotationRequest ?? "",
          JSON.stringify(Array.isArray(message.responseAnnotationReferences) && !message.responseAnnotationReferences.length
            ? { version: 1, references: [] } : message.responseAnnotationReferences ?? []),
          JSON.stringify(message.attachments),
          message.role === "user" ? userDisplayText(message.userDisplay, {
            provider, threadId, clientUserMessageId: message.clientUserMessageId,
          }) : null,
        );
        if (savedMessage.changes) changedPositions.add(turnPosition);
      });
    });
    if (rebuildOrder) {
      const indexedPositions = hadTotals ? positions ?? [...changedPositions] : null;
      rebuildHistoryOrder(this.#database, task, indexedPositions, projectResultDates);
    }
  }

  #searchDocumentWriter({ replace = true } = {}) {
    const removeLegacy = this.#database.prepare(`
      DELETE FROM task_message_search_documents
      WHERE document_key = ? AND source = ?
    `);
    const mutableColumns = [
      "turn_thread_id", "client_user_message_id", "message_key", "source_alias", "semantic_slot",
      "pin_eligible", "message_text", "author", "annotation_text", "attachment_names",
      "occurred_at", "occurred_at_ms", "source",
    ];
    const conflict = replace ? replaceChangedColumns(mutableColumns) : "DO NOTHING";
    const write = this.#database.prepare(`
      INSERT INTO task_message_search_documents (
        document_key, provider, thread_id, turn_thread_id, turn_id, item_id,
        role, client_user_message_id, message_key, source_alias, semantic_slot, pin_eligible,
        message_text, author, annotation_text, attachment_names, occurred_at, occurred_at_ms, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(document_key) ${conflict}
    `);
    return (document) => {
      const durableMetadata = indexedDurableMessageMetadata(document);
      const occurredAt = String(document.occurredAt ?? "").trim() || null;
      const occurredAtMs = occurredAt ? Date.parse(occurredAt) : 0;
      const source = document.source ?? "history";
      const documentKey = searchDocumentKey(document);
      removeLegacy.run(legacySearchDocumentKey(document), source);
      write.run(
        documentKey,
        document.provider,
        document.threadId,
        document.turnThreadId ?? document.threadId,
        document.turnId,
        document.itemId,
        document.role,
        String(document.clientUserMessageId ?? "").trim(),
        durableMetadata.messageKey,
        durableMetadata.sourceAlias,
        durableMetadata.semanticSlot,
        durableMetadata.pinEligible === true ? 1 : 0,
        String(document.text ?? "").trim(),
        String(document.author ?? "").trim(),
        String(document.annotationText ?? "").trim(),
        String(document.attachmentNames ?? "").trim(),
        occurredAt,
        Number.isFinite(occurredAtMs) ? occurredAtMs : 0,
        source,
      );
      return documentKey;
    };
  }

  #searchHistoryFingerprint(task) {
    const provider = cleanText(task?.provider, 20).toLowerCase();
    const threadId = cleanText(task?.threadId, 100);
    if (!provider || !threadId) return "";
    return String(this.#database.prepare(`
      SELECT fingerprint FROM task_message_search_inputs
      WHERE provider = ? AND thread_id = ?
    `).get(provider, threadId)?.fingerprint ?? "");
  }

  #backfillSubagentModelsFromJournal() {
    const tasks = this.#database.prepare(`
      SELECT DISTINCT provider, thread_id FROM task_read_model_messages
      WHERE kind = 'subagent'
        AND trim(agent_thread_id) <> ''
        AND (trim(model) = '' OR trim(author) = '' OR author = 'Субагент (модель неизвестна)')
    `).all();
    for (const task of tasks) {
      const existing = this.#readTask({ provider: task.provider, threadId: task.thread_id }, true);
      if (!existing) continue;
      const repairedHistory = cleanHistory(this.#withJournalSubagentModels(
        existing,
        existing.history,
        { missingJournalOkay: false },
      ), this.#historyLimit, { provider: existing.provider });
      if (JSON.stringify(existing.history) === JSON.stringify(repairedHistory)) continue;
      const next = { ...existing, history: repairedHistory };
      this.#writeHistory(next, repairedHistory);
      this.#reindexStoredHistory(next, repairedHistory, existing.history);
    }
  }

  #reindexStoredHistory(task, history, previousHistory = history, fingerprint) {
    const items = history.map(turn => ({
      provider: task.provider,
      threadId: task.threadId,
      turn: { ...turn, messages: turn.messages.map(message => ({ ...message })) },
    }));
    // Repairs rebuild the index from capped rows. Keep the existing full
    // history document only where the repaired body is exactly the old body.
    this.#restoreIndexedResultText(items, new Map(previousHistory.map(turn => [turn.id, turn])));
    this.#writeSearchHistory(task, items.map(item => item.turn), fingerprint);
  }

  #writeSearchHistory(task, history, fingerprint = searchHistoryFingerprint(history), { saveResults = false } = {}) {
    const provider = cleanText(task?.provider, 20).toLowerCase();
    const threadId = cleanText(task?.threadId, 100);
    if (!provider || !threadId) return;
    const turns = Array.isArray(history) ? history : [];
    const removeStaleDocuments = this.#database.prepare(`
      DELETE FROM task_message_search_documents
      WHERE provider = ? AND thread_id = ? AND turn_id = ? AND source = 'history'
        AND document_key NOT IN (SELECT value FROM json_each(?))
    `);
    const writeDocument = this.#searchDocumentWriter();
    const writeResults = saveResults ? chatResultWriter(this.#database, {
      projectAttachments: cleanAttachments,
      batchTurnIds: new Set(turns.map(turn => turn.id)),
    }) : null;
    const resultDates = writeResults && turns.map(turn => ({
      id: turn.id,
      datedMs: provider === "codex" && isCodexAutoCompactionTurnId(turn.id) ? null : historyTurnTimestamp(turn),
    }));
    const resultChronology = resultDates && historyChronologyAnchors(resultDates.map(row => row.datedMs), null);
    if (resultDates) writeChatResultChronology(this.#database, provider, threadId, resultDates);
    const knownAnswer = writeResults && this.#database.prepare(`
      SELECT 1 FROM task_message_search_documents
      WHERE provider = ? AND thread_id = ? AND turn_id = ? AND item_id = ?
        AND source = 'history' AND role = 'agent' AND message_text = ? AND occurred_at IS ?
      LIMIT 1
    `);
    for (const [turnIndex, turn] of turns.entries()) {
      if (!turn.id) continue;
      const messages = (Array.isArray(turn?.messages) ? turn.messages : []).flatMap((message) => {
        const role = String(message?.role ?? "").trim() === "assistant"
          ? "agent"
          : String(message?.role ?? "").trim();
        return ["user", "agent"].includes(role) ? [{ ...message, role }] : [];
      });
      if (!messages.some((message) => message.role === "user") && turn?.prompt) {
        messages.unshift({
          itemId: `${turn.id}:prompt`,
          role: "user",
          text: turn.prompt,
          time: turn.startedAt,
          attachments: turn.attachments,
          responseAnnotations: turn.promptAnnotations,
        });
      }
      if (!messages.some((message) => message.role === "agent") && turn?.answer) {
        messages.push({
          itemId: `${turn.id}:answer`,
          role: "agent",
          text: turn.answer,
          time: turn.completedAt,
          attachments: [],
        });
      }
      const durableMessages = withDurableMessageMetadata({ ...turn, messages }, {
        provider,
        threadId,
      }).messages;
      writeResults?.(provider, threadId, { ...turn, messages: durableMessages }, {
        chronology: resultChronology[turnIndex],
        knownAnswer: message => Boolean(knownAnswer.get(provider, threadId, turn.id, message.itemId,
          String(message.text ?? "").trim(), String(message.time ?? turn.completedAt ?? "").trim() || null)),
      });
      // Rewriting an unchanged document also rewrites its full-text index entry.
      const documentKeys = [];
      for (const [position, message] of durableMessages.entries()) {
        const text = String(message?.text ?? "").trim();
        const annotations = [
          ...(Array.isArray(message?.responseAnnotations) ? message.responseAnnotations : []),
          ...(message.role === "user" && Array.isArray(turn?.promptAnnotations)
            ? turn.promptAnnotations : []),
        ];
        const annotationText = annotations.flatMap((annotation) => [annotation?.text, annotation?.annotation])
          .map((value) => String(value ?? "").trim()).filter(Boolean).join(" \n");
        const attachmentNames = (Array.isArray(message?.attachments) ? message.attachments : [])
          .map((attachment) => String(attachment?.name ?? "").trim()).filter(Boolean).join(" \n");
        if (!text && !annotationText && !attachmentNames) continue;
        documentKeys.push(writeDocument({
          provider,
          threadId,
          turnThreadId: threadId,
          turnId: turn.id,
          itemId: String(message?.itemId ?? "").trim() || `${turn.id}:${message.role}:${position}`,
          role: message.role,
          clientUserMessageId: message.clientUserMessageId,
          messageKey: message.messageKey,
          sourceAlias: message.sourceAlias,
          semanticSlot: message.semanticSlot,
          text,
          author: message.author,
          annotationText,
          attachmentNames,
          occurredAt: message?.time
            ?? (message.role === "user" ? turn.startedAt : turn.completedAt),
          source: "history",
          occurrence: position,
        }));
      }
      removeStaleDocuments.run(provider, threadId, turn.id, JSON.stringify(documentKeys));
    }
    this.#database.prepare(`
      INSERT INTO task_message_search_inputs (provider, thread_id, fingerprint)
      VALUES (?, ?, ?)
      ON CONFLICT(provider, thread_id) DO UPDATE SET fingerprint = excluded.fingerprint
    `).run(provider, threadId, fingerprint);
  }

  #backfillTaskSearchIndex() {
    for (const task of this.#database.prepare(
      "SELECT provider, thread_id FROM task_read_model_tasks",
    ).all()) {
      const binding = { provider: task.provider, threadId: task.thread_id };
      this.#reindexStoredHistory(binding, this.#readHistory(binding));
    }
  }

  #journalSearchRange(previous, identity) {
    const prefix = `${SEARCH_BACKFILL_VERSION}:`;
    const after = previous.startsWith(prefix) ? journalRevision(previous.slice(prefix.length)) : null;
    const through = journalRevision(identity);
    if (after === null || through === null || after >= through) return null;
    const index = this.#database.prepare("PRAGMA index_info(journal_records_changed_idx)").get();
    if (index?.name !== "changed_revision") return null;
    const reset = this.#database.prepare(`
      SELECT value FROM journal_store_meta WHERE key = 'journal_ingest_reset_revision'
    `).get();
    if (reset) {
      const resetRevision = journalRevision(`revision:${reset.value}`);
      if (resetRevision === null || resetRevision > after) return null;
    }
    return [after, through];
  }

  #backfillJournalSearchIndex(previous, identity, startStartupSpan) {
    // The existing version is committed with the documents in this same
    // transaction. Only the owning journal's monotonic cursor can narrow it.
    const range = this.#journalSearchRange(previous, identity);
    const incremental = range !== null;
    const rows = measureStartupWork(startStartupSpan, "pre-web-journal-search-read", () => {
      const columns = "provider, thread_id, task_thread_id, turn_id, record_json";
      const filter = incremental ? "WHERE changed_revision > ? AND changed_revision <= ?" : "";
      // Pick the legacy sorter without reading any record_json into JavaScript.
      const legacyOrder = incremental && this.#database.prepare(`
        SELECT 1 FROM journal_records ${filter}
          AND (typeof(completed_at_ms) NOT IN ('null', 'integer', 'real')
            OR typeof(provider) <> 'text' OR typeof(thread_id) <> 'text' OR typeof(turn_id) <> 'text')
        LIMIT 1
      `).get(...range);
      if (incremental && !legacyOrder) {
        // Sort references to the records instead of copying record_json through
        // SQLite's temporary sorter. Keep BINARY ties and exact SQLite integers.
        const read = this.#database.prepare(`
          SELECT ${columns}, completed_at_ms,
            CAST(provider AS BLOB) AS provider_order, CAST(thread_id AS BLOB) AS thread_order,
            CAST(turn_id AS BLOB) AS turn_order
          FROM journal_records ${filter}
        `);
        read.setReadBigInts(true);
        return read.all(...range).sort(compareJournalSearchOrder);
      }
      return this.#database.prepare(`
        SELECT ${columns} FROM journal_records ${filter}
        ORDER BY completed_at_ms${incremental ? ", provider, thread_id, turn_id" : ""}
      `).all(...(range ?? []));
    }, { incremental });
    measureStartupWork(startStartupSpan, "pre-web-journal-search-apply", () => {
      const writeDocument = this.#searchDocumentWriter({ replace: false });
      for (const row of rows) {
        let record;
        try { record = JSON.parse(String(row.record_json ?? "{}")); } catch { continue; }
        if (record?.aggregateOnly === true || String(record?.parentThreadId ?? "").trim()) continue;
        const provider = String(row.provider ?? record?.provider ?? "").trim().toLowerCase();
        const threadId = String(row.task_thread_id ?? record?.taskThreadId ?? row.thread_id ?? "").trim();
        const turnThreadId = String(row.thread_id ?? record?.threadId ?? threadId).trim();
        const turnId = String(row.turn_id ?? record?.turnId ?? "").trim();
        if (!provider || !threadId || !turnId) continue;
        for (const candidate of [
          { role: "user", itemId: `${turnId}:prompt`, text: record?.prompt, occurredAt: record?.startedAt },
          { role: "agent", itemId: `${turnId}:answer`, text: record?.body ?? record?.text, occurredAt: record?.completedAt },
        ]) {
          if (!String(candidate.text ?? "").trim()) continue;
          writeDocument({
            provider,
            threadId,
            turnThreadId,
            turnId,
            ...candidate,
            source: "journal",
          });
        }
      }
    }, { incremental, rows: rows.length });
  }

  #journalBackfillIdentity() {
    const journalTable = this.#database.prepare(`
      SELECT 1 AS present FROM sqlite_schema
      WHERE type = 'table' AND name = 'journal_records'
    `).get();
    if (!journalTable) return "";
    const revisionTable = this.#database.prepare(`
      SELECT 1 AS present FROM sqlite_schema
      WHERE type = 'table' AND name = 'journal_store_meta'
    `).get();
    if (revisionTable) {
      const revision = this.#database.prepare(`
        SELECT value FROM journal_store_meta WHERE key = 'revision'
      `).get();
      if (revision) return `revision:${String(revision.value)}`;
    }
    const hash = createHash("sha256");
    for (const row of this.#database.prepare(`
      SELECT provider, thread_id, turn_id, record_json
      FROM journal_records ORDER BY provider, thread_id, turn_id
    `).all()) {
      hash.update(JSON.stringify([row.provider, row.thread_id, row.turn_id, row.record_json]));
    }
    return `legacy:${hash.digest("hex")}`;
  }

  #runVersionedBackfill(key, version, backfill) {
    const current = this.#database.prepare(
      "SELECT value FROM task_read_model_meta WHERE key = ?",
    ).get(key);
    const previous = String(current?.value ?? "");
    if (previous === version) return false;
    backfill(previous);
    this.#database.prepare(`
      INSERT INTO task_read_model_meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, version);
    return true;
  }

  #transaction(run, commitTiming = null) {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const changesBefore = this.#database.prepare("SELECT total_changes() AS count").get().count;
      const result = run();
      const changed = this.#database.prepare("SELECT total_changes() AS count").get().count !== changesBefore;
      let finishCommit;
      try { finishCommit = commitTiming?.start?.("history-terminal-repair-commit", { synchronous: true }); }
      catch { /* Tracing must not interrupt a commit. */ }
      let outcome = "failed";
      try {
        this.#database.exec("COMMIT");
        outcome = "succeeded";
      } finally {
        try { finishCommit?.(outcome); } catch { /* Preserve the SQLite outcome. */ }
      }
      if (changed) this.#revision += 1;
      return result;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  #prune() {
    const count = Number(this.#database.prepare(
      "SELECT COUNT(*) AS count FROM task_read_model_tasks",
    ).get()?.count ?? 0);
    if (count <= this.#taskLimit) return false;
    const removeCount = count - this.#taskLimit;
    const removable = this.#database.prepare(`
      SELECT provider, thread_id FROM task_read_model_tasks
      WHERE running = 0
      ORDER BY COALESCE(NULLIF(synced_at_ms, 0), updated_at_ms), provider, thread_id
      LIMIT ?
    `).all(removeCount);
    const remove = this.#database.prepare(`
      DELETE FROM task_read_model_tasks WHERE provider = ? AND thread_id = ?
    `);
    for (const row of removable) remove.run(row.provider, row.thread_id);
    return removable.length > 0;
  }

  async #migrateLegacyFile() {
    let source;
    let sourceInfo;
    try {
      [source, sourceInfo] = await Promise.all([
        readFile(this.#filePath, "utf8"),
        stat(this.#filePath),
      ]);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    const fingerprint = createHash("sha256").update(source).digest("hex");
    const migrated = this.#database.prepare(`
      SELECT value FROM task_read_model_meta WHERE key = 'legacy_task_sync_sha256'
    `).get();
    let parsed;
    try {
      parsed = JSON.parse(source);
    } catch (error) {
      throw new Error(`Cannot migrate invalid task-sync.json: ${error.message}`, { cause: error });
    }
    if (Number(parsed?.version) !== FORMAT_VERSION) {
      throw new Error(`Cannot migrate task-sync.json version ${parsed?.version ?? "unknown"}`);
    }
    const canonical = this.#canonicalizeValue(parsed);
    const tasks = (Array.isArray(canonical.tasks) ? canonical.tasks : [])
      .map((value) => persistedTask(value, this.#canonicalizeProjectRoot))
      .filter(Boolean);
    if (String(migrated?.value ?? "") !== fingerprint) {
      await this.#mutations.run(() => this.#transaction(() => {
        for (const task of tasks) {
          const history = normalizedStoredHistory(task.history, this.#historyLimit, task);
          this.#writeTask(task);
          this.#writeHistory(task, history);
        }
        this.#prune();
        this.#database.prepare(`
          INSERT INTO task_read_model_meta (key, value) VALUES ('legacy_task_sync_sha256', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `).run(fingerprint);
      }), { timeoutMs: this.#mutationTimeoutMs, requestId: `task-sync:migrate:${fingerprint}` });
    }
    for (const expected of tasks) {
      const actual = this.#readTask(expected, true);
      const expectedHistory = normalizedStoredHistory(expected.history, this.#historyLimit, expected);
      const actualHistory = normalizedStoredHistory(actual?.history, this.#historyLimit, expected);
      if (!actual || JSON.stringify({ ...actual, history: actualHistory }) !== JSON.stringify({
        ...expected,
        history: expectedHistory,
      })) {
        throw new Error(`SQLite verification failed for ${catalogTaskKey(expected)}`);
      }
    }
    await unlink(this.#filePath);
    console.log(`Migrated ${tasks.length} task(s) from ${path.basename(this.#filePath)} to SQLite and removed the verified source (${sourceInfo.size} bytes).`);
  }

  #scheduleOrderBackfill() {
    if (this.#orderBackfill) return;
    const db = this.#database;
    const migrate = async () => {
      const missing = db.prepare(`SELECT provider, thread_id AS threadId FROM task_read_model_tasks t
        WHERE NOT EXISTS (SELECT 1 FROM chat_thread_totals s WHERE s.provider=t.provider AND s.thread_id=t.thread_id)
        AND EXISTS (SELECT 1 FROM task_read_model_turns r WHERE r.provider=t.provider AND r.thread_id=t.thread_id)
        ORDER BY t.updated_at_ms DESC LIMIT 1`);
      for (;;) {
        await new Promise(resolve => setImmediate(resolve));
        if (this.#database !== db || !missing.get()) return;
        await this.#mutations.run(() => {
          if (this.#database !== db) return;
          db.exec("BEGIN IMMEDIATE");
          try {
            const thread = missing.get();
            if (thread) rebuildHistoryOrder(db, thread);
            db.exec("COMMIT");
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        }, { timeoutMs: this.#mutationTimeoutMs, requestId: "task-sync:history-order-backfill" });
      }
    };
    this.#orderBackfill = migrate().catch(error => {
      console.warn("Cannot backfill chat history order:", error.message);
    }).finally(() => { this.#orderBackfill = null; });
  }

  async load({ startStartupSpan = null } = {}) {
    if (this.#closing) await this.#closing;
    if (this.#historyRecoveryLifetime.signal.aborted) this.#historyRecoveryLifetime = new AbortController();
    await this.#open();
    await this.#migrateLegacyFile();
    const startupSqlite = startStartupSpan?.("pre-web-task-sync-sqlite");
    await this.#mutations.run(() => this.#transaction(() => {
      this.#recoverTerminalCommandIdentities();
      this.#runVersionedBackfill(
        "backfill_task_message_search_version",
        SEARCH_BACKFILL_VERSION,
        () => this.#backfillTaskSearchIndex(),
      );
      const journalIdentity = this.#journalBackfillIdentity();
      if (!journalIdentity) return;
      this.#runVersionedBackfill(
        "backfill_terminal_task_history_version",
        TERMINAL_HISTORY_BACKFILL_VERSION,
        () => this.#backfillTerminalHistoryFromJournal(),
      );
      this.#runVersionedBackfill(
        "backfill_models_from_journal_version",
        `${MODEL_BACKFILL_VERSION}:${journalIdentity}`,
        () => this.#backfillModelsFromJournal(),
      );
      this.#runVersionedBackfill(
        "backfill_subagent_models_from_journal_version",
        `${SUBAGENT_MODEL_BACKFILL_VERSION}:${journalIdentity}`,
        () => this.#backfillSubagentModelsFromJournal(),
      );
      this.#runVersionedBackfill(
        "backfill_journal_message_search_version",
        `${SEARCH_BACKFILL_VERSION}:${journalIdentity}`,
        previous => this.#backfillJournalSearchIndex(previous, journalIdentity, startStartupSpan),
      );
    }), {
      timeoutMs: this.#mutationTimeoutMs,
      requestId: "task-sync:load",
      ...(startupSqlite ? { onTiming: ({ outcome, queueWaitMs, persistenceMs, contentionWaitMs, attempts }) =>
        startupSqlite.finish({ outcome: outcome === "ok" ? "succeeded" : "failed",
          sqliteBusyWaitMs: contentionWaitMs, metadata: { queueWaitMs, persistenceMs, attempts } }) } : {}),
    });
    this.#scheduleOrderBackfill();
    return this;
  }

  catalog({
    provider = null,
    nowMs = Date.now(),
    runningFreshnessMs = DEFAULT_RUNNING_FRESHNESS_MS,
  } = {}) {
    const normalizedProvider = provider ? String(provider).toLowerCase() : null;
    const rows = normalizedProvider
      ? this.#database.prepare(
        "SELECT * FROM task_read_model_tasks WHERE provider = ?",
      ).all(normalizedProvider)
      : this.#database.prepare("SELECT * FROM task_read_model_tasks").all();
    return rows.map((row) => taskFromRow(row)).map((task) => {
      const activityAtMs = Number(task.lastActivityAtMs ?? task.syncedAtMs);
      const running = task.running
        && Number.isFinite(activityAtMs)
        && nowMs - activityAtMs <= runningFreshnessMs;
      return {
        provider: task.provider,
        threadId: task.threadId,
        projectRoot: task.projectRoot,
        projectName: task.projectName,
        ...(task.sessionCwd ? { sessionCwd: task.sessionCwd } : {}),
        title: task.title,
        model: task.model,
        updatedAtMs: task.updatedAtMs,
        running,
        executionOwner: running ? task.executionOwner : null,
        turnId: running ? task.turnId : null,
        lastActivityAtMs: activityAtMs || null,
      };
    });
  }

  recordCatalog(entries, nowMs = Date.now(), { onTiming = null } = {}) {
    const captured = (Array.isArray(entries) ? entries : []).map((entry) => ({ ...entry }));
    return this.#mutations.run(() => this.#recordCatalog(captured, nowMs), {
      timeoutMs: this.#mutationTimeoutMs,
      requestId: "task-sync:catalog",
      onTiming,
    });
  }

  #recordCatalog(entries, nowMs) {
    let changed = false;
    this.#transaction(() => {
      for (const entry of Array.isArray(entries) ? entries : []) {
        const existing = this.#readTask(entry) ?? {};
        const next = persistedTask({
          ...existing,
          ...entry,
          model: entry.model ?? existing.model ?? this.#latestJournalModel(entry),
          syncedAtMs: nowMs,
        }, this.#canonicalizeProjectRoot);
        if (!next || !taskMetadataChanged(existing, next)) continue;
        this.#writeTask(next);
        changed = true;
      }
      this.#prune();
    });
    return changed;
  }

  recordSnapshot(task, snapshot = {}, {
    executionOwner = null,
    nowMs = Date.now(),
    change = null,
  } = {}) {
    const capturedTask = { ...task };
    const capturedSnapshot = { ...snapshot };
    return this.#mutations.run(() => this.#recordSnapshot(capturedTask, capturedSnapshot, {
      executionOwner, nowMs, change,
    }), {
      timeoutMs: this.#mutationTimeoutMs,
      requestId: `task-sync:snapshot:${catalogTaskKey(capturedTask)}`,
    });
  }

  #recordSnapshot(task, snapshot, { executionOwner, nowMs, change }) {
    const existing = this.#readTask(task) ?? {};
    const activityAtMs = Number(snapshot.activityAtMs ?? snapshot.modifiedAtMs ?? nowMs) || nowMs;
    const next = persistedTask({
      ...existing,
      ...task,
      title: task.title ?? task.taskTitle ?? existing.title,
      model: snapshot.model ?? task.model ?? existing.model ?? this.#latestJournalModel(task),
      running: snapshot.active === true,
      executionOwner: executionOwner ?? snapshot.executionOwner ?? existing.executionOwner,
      turnId: snapshot.turnId ?? existing.turnId,
      lastActivityAtMs: activityAtMs,
      stage: snapshot.stage ?? existing.stage,
      answer: snapshot.answer ?? existing.answer,
      syncedAtMs: nowMs,
    }, this.#canonicalizeProjectRoot);
    if (!next || !taskMetadataChanged(existing, next)) return false;
    let pruned;
    this.#transaction(() => {
      this.#writeTask(next);
      pruned = this.#prune();
    });
    if (change) {
      change.activityOnly = !pruned && !taskMetadataChanged({ ...existing, lastActivityAtMs: next.lastActivityAtMs }, next);
      if (!change.activityOnly) {
        // Only fixed schema field names go into the catalog publication trace.
        const fields = Object.keys(taskMetadata(next)).filter(key => key !== "lastActivityAtMs" && next[key] !== existing[key]);
        change.cause = pruned ? "pruned" : `metadata:${fields.join(",")}`;
      }
    }
    return true;
  }

  #independentHistoryMutations(interactive, background) {
    const key = ({ provider, threadId }) => JSON.stringify([
      cleanText(provider, 20).toLowerCase(), cleanText(threadId, 100),
    ]);
    const interactiveKeys = new Set(interactive.references.map(key));
    const skipped = background.flatMap(({ references }) => references);
    if (skipped.some(reference => interactiveKeys.has(key(reference)))) return false;

    // Whole-Thread writes can insert a task, and pruning can then affect any
    // Thread. Check the possible inserts at dequeue, after earlier writes.
    const possibleInserts = new Map(
      [...skipped, ...(interactive.insertsTask ? interactive.references : [])]
        .map(reference => [key(reference), reference]),
    );
    const count = Number(this.#database.prepare("SELECT COUNT(*) AS count FROM task_read_model_tasks").get().count);
    if (count + possibleInserts.size <= this.#taskLimit) return true;
    const missing = [...possibleInserts.values()].filter(reference => !this.#taskRow(reference)).length;
    return count + missing <= this.#taskLimit;
  }

  recordHistory(task, history, snapshot = null, nowMs = Date.now(), {
    onTiming = null, historyPriority = null, missingTurnOnly = false, historyReceipt = null,
  } = {}) {
    const captureStartedAt = onTiming ? performance.now() : null;
    const capturedTask = { ...task };
    const capturedSnapshot = snapshot ? { ...snapshot } : null;
    const capturedHistory = structuredClone(history);
    const capturedReceipt = historyReceipt && structuredClone(historyReceipt);
    const timing = onTiming ? {
      captureMs: performance.now() - captureStartedAt,
      transactionMs: 0,
      committedAt: null,
    } : null;
    return this.#mutations.run(() => this.#writeHistoryInWorker
      ? this.#persistHistoryInWorker(capturedTask, capturedHistory, capturedSnapshot, nowMs, timing, missingTurnOnly, capturedReceipt)
      : this.#recordHistory(capturedTask, capturedHistory, capturedSnapshot, nowMs, timing, missingTurnOnly, capturedReceipt), {
      timeoutMs: this.#mutationTimeoutMs,
      requestId: `task-sync:history:${catalogTaskKey(capturedTask)}`,
      yieldBeforeExecute: !this.#writeHistoryInWorker,
      ...(historyPriority ? { scheduling: {
        priority: historyPriority, references: [capturedTask], insertsTask: true,
      } } : {}),
      ...(timing ? { onTiming: (queueTiming) => onTiming({ ...queueTiming, ...timing }) } : {}),
    });
  }

  async #persistHistoryInWorker(task, history, snapshot, nowMs, timing, missingTurnOnly, historyReceipt) {
    if (!this.#database) throw new Error("Task history store is not open");
    if (!this.#historyWriter || this.#historyWriter.exited) {
      this.#historyWriter = new TaskSyncHistoryWriter({
        filePath: this.#filePath,
        databaseFile: this.#databaseFile,
        terminalDatabaseFile: this.#terminalDatabaseFile,
        messageCommandDatabaseFile: this.#messageCommandDatabaseFile,
        historyLimit: this.#historyLimit,
        taskLimit: this.#taskLimit,
      });
    }
    // The run can carry process-local handles. Send just the model fields
    // the writer uses. Resolve a missing root against the ordered saved row.
    const entry = Object.fromEntries([
      "provider", "threadId", "projectName", "sessionCwd", "title", "taskTitle", "model", "modelLabel", "updatedAtMs",
    ].filter(key => Object.hasOwn(task, key)).map(key => [key, task[key]]));
    const previousRoot = Object.hasOwn(task, "projectRoot") ? task.projectRoot : this.#taskRow(task)?.project_root;
    entry.projectRoot = this.#canonicalizeProjectRoot(cleanText(previousRoot, 2_000));
    const projection = snapshot && Object.fromEntries([
      "model", "active", "executionOwner", "turnId", "activityAtMs", "stage", "answer", "historyOnly",
    ].map(key => [key, snapshot[key]]));
    const sentAt = timing ? performance.now() : 0;
    const record = (attempt) => {
      if (!timing || !attempt) return;
      timing.workerExecutionMs = (timing.workerExecutionMs ?? 0) + attempt.workerExecutionMs;
      timing.transactionMs += attempt.transactionMs;
      timing.committedAt = attempt.committedAt;
    };
    try {
      const reply = await this.#historyWriter.write({
        task: entry, history, snapshot: projection, nowMs, trace: Boolean(timing), missingTurnOnly, historyReceipt,
      });
      if (reply.wrote) this.#revision++;
      record(reply.timing);
      return reply.changed;
    } catch (error) {
      if (error.code === "ERR_TASK_HISTORY_WRITER_EXITED") this.#revision++;
      record(error.historyTiming);
      throw error;
    } finally {
      if (timing) timing.workerRoundTripMs = (timing.workerRoundTripMs ?? 0) + performance.now() - sentAt;
    }
  }

  #readSnapshot(operation) {
    if (!this.#writeHistoryInWorker) return operation();
    this.#database.exec("SAVEPOINT task_sync_read");
    try {
      return operation();
    } finally {
      this.#database.exec("RELEASE task_sync_read");
    }
  }

  #preserveTerminalHistory(task, terminals, history) {
    if (task.provider !== "codex") return preserveTerminalHistory(terminals, history);
    let database;
    let receipt;
    try {
      return preserveTerminalHistory(terminals, history, (clientUserMessageId) => {
        // Only a new exact file candidate needs a ledger read. An explicit
        // receipt list still owns the command, including a recorded empty list.
        try {
          if (!receipt) {
            if (!existsSync(this.#messageCommandDatabaseFile)) return true;
            database ??= new DatabaseSync(this.#messageCommandDatabaseFile, { readOnly: true });
            receipt = database.prepare("SELECT receipt_json FROM message_commands WHERE client_user_message_id = ?");
          }
          return allowsRecoveredUserFiles(receipt.get(clientUserMessageId)?.receipt_json);
        } catch {
          return false;
        }
      });
    } finally {
      database?.close();
    }
  }

  #journalHistoryReadVersion() {
    try { return this.#database.prepare("PRAGMA data_version").get().data_version; }
    catch { return null; }
  }

  async terminalHistoryReceipt(identity) {
    const database = this.#database;
    if (!database || this.#historyRecoveryLifetime.signal.aborted) {
      throw new Error("Task history store is closed");
    }
    const reader = this.#terminalProjectionReader ??= new TerminalProjectionReader(this.#databaseFile);
    // Compare on the owning connection. Worker and owner data_version values
    // are connection-local. A concurrent change can invalidate even a hit.
    for (let attempt = 0; attempt < 2; attempt++) {
      const version = this.#journalHistoryReadVersion();
      if (version === null) throw new Error("Terminal history proof version is unavailable");
      const revision = this.#revision;
      const saved = await reader.read("history", identity);
      if (database !== this.#database || this.#historyRecoveryLifetime.signal.aborted) {
        throw new Error("Task history store is closed");
      }
      if (!saved) return null;
      const currentVersion = this.#journalHistoryReadVersion();
      if (currentVersion === null) throw new Error("Terminal history proof version is unavailable");
      if (currentVersion === version && this.#revision === revision) return saved;
    }
    return null;
  }

  #recordHistory(task, history, snapshot, nowMs, timing, missingTurnOnly = false, historyReceipt = null) {
    const existing = this.#readTask(task, true) ?? {};
    if (missingTurnOnly) {
      let [turn] = history;
      if (!turn?.id) return false;
      const retained = existing.history?.find(item => item.id === turn.id);
      if (isTerminalHistoryTurn(retained) && terminalFailureRevision(retained) >= terminalFailureRevision(turn)) {
        return false;
      }
      if (retained) {
        const retainedUsers = (retained.messages ?? []).filter(message => message.role === "user");
        const incomingMessages = turn.messages ?? [];
        turn = {
          ...turn,
          userMessageSnapshotAuthority: mergedUserMessageSnapshotAuthority(retainedUsers, retained, turn),
          messages: [
            ...mergeCanonicalUserMessages(retainedUsers, incomingMessages.filter(message => message.role === "user"), {
              currentSnapshotAuthority: userMessageSnapshotAuthority(retained),
              snapshotAuthority: userMessageSnapshotAuthority(turn),
            }),
            ...incomingMessages.filter(message => message.role !== "user"),
          ],
        };
      }
      history = cleanHistory(existing.history, this.#historyLimit, { provider: task.provider });
      const position = history.findIndex(item => item.id === turn.id);
      if (position >= 0) {
        history[position] = turn;
      } else {
        const at = Date.parse(turn.startedAt || turn.completedAt);
        const successor = history.findIndex(item => Date.parse(item.startedAt || item.completedAt) > at);
        history.splice(successor < 0 ? history.length : successor, 0, turn);
      }
    }
    const terminals = terminalHistoryTurns(existing.history);
    const rebasedHistory = task.provider === "codex" ? rebaseActiveCodexUsers(existing.history, history) : history;
    const journalScope = historyReceipt ? { turnIds: [], modelThreads: new Set() } : null;
    const journalReadVersion = journalScope ? this.#journalHistoryReadVersion() : null;
    const journalHistory = this.#reconcileHistoryWithJournal(task, rebasedHistory, { journalScope });
    const reconciledHistory = this.#preserveTerminalHistory(task, terminals, journalHistory);
    const durableAttachments = preserveDurableAttachments(existing.history, reconciledHistory);
    const durableHistory = preserveDurableChronology(existing.history, durableAttachments);
    const enrichedHistory = this.#withJournalSubagentModels(task, durableHistory, { journalScope });
    const durableMetadataHistory = preserveDurableResponseAnnotations(existing.history, enrichedHistory);
    const displayHistory = preserveUserDisplay(existing.history, durableMetadataHistory, task);
    const cleanedHistory = cleanHistory(displayHistory, this.#historyLimit, { provider: task.provider });
    const effectiveSnapshot = terminalSafeSnapshot(existing, snapshot?.historyOnly ? null : snapshot, terminals);
    const next = snapshot?.historyOnly === true && existing.threadId
      ? { ...existing, history: cleanedHistory }
      : persistedTask({
        ...existing,
        ...task,
        title: task.title ?? task.taskTitle ?? existing.title,
        model: effectiveSnapshot?.model ?? task.model ?? existing.model ?? this.#latestJournalModel(task, { journalScope }),
        running: effectiveSnapshot ? effectiveSnapshot.active === true : existing.running === true,
        executionOwner: effectiveSnapshot?.executionOwner ?? existing.executionOwner,
        turnId: effectiveSnapshot?.turnId ?? existing.turnId,
        lastActivityAtMs: effectiveSnapshot?.activityAtMs ?? existing.lastActivityAtMs,
        stage: effectiveSnapshot?.stage ?? existing.stage,
        answer: effectiveSnapshot?.answer ?? existing.answer,
        syncedAtMs: nowMs,
        history: cleanedHistory,
      }, this.#canonicalizeProjectRoot);
    const metadataChanged = next && taskMetadataChanged(existing, next);
    const historyChanged = JSON.stringify(existing.history ?? []) !== JSON.stringify(cleanedHistory);
    const searchFingerprint = searchHistoryFingerprint(enrichedHistory);
    const searchChanged = this.#searchHistoryFingerprint(next) !== searchFingerprint;
    if (!next) return false;
    const receipt = historyReceipt && next.provider === historyReceipt.provider && next.threadId === historyReceipt.threadId
      ? historyReceipt : null;
    let journalProof = null;
    if (receipt && journalReadVersion !== null) {
      const turnIds = journalScope.turnIds;
      const modelThreads = [...journalScope.modelThreads];
      try {
        const fingerprint = journalHistoryFingerprint(this.#database, {
          provider: receipt.provider, threadId: receipt.threadId, turnIds, modelThreads,
        });
        journalProof = JSON.stringify({ turnIds, modelThreads, fingerprint });
      } catch {
        // Legacy schemas or unavailable evidence still use the ordinary writer.
      }
    }
    if (!metadataChanged && !historyChanged && !searchChanged && !journalProof) return false;
    const transactionStartedAt = timing ? performance.now() : null;
    try {
      this.#transaction(() => {
        if (metadataChanged || historyChanged) this.#writeTask(next);
        if (searchChanged) this.#writeSearchHistory(next, enrichedHistory, searchFingerprint, { saveResults: true });
        if (historyChanged) this.#writeHistory(next, cleanedHistory, null, { projectResultDates: !searchChanged });
        // A commit on another connection between the history reads and the
        // write lock can leave the ordinary merge intact without certifying it.
        if (journalProof && this.#journalHistoryReadVersion() === journalReadVersion) {
          this.#database.prepare(`
            INSERT INTO task_terminal_history_receipts
              (provider, thread_id, turn_id, terminal_revision, input_fingerprint, display_fingerprint, client_ids_json, journal_proof_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (provider, thread_id, turn_id) DO UPDATE SET
              terminal_revision = excluded.terminal_revision, input_fingerprint = excluded.input_fingerprint,
              display_fingerprint = excluded.display_fingerprint, client_ids_json = excluded.client_ids_json,
              journal_proof_json = excluded.journal_proof_json
            WHERE excluded.terminal_revision >= task_terminal_history_receipts.terminal_revision
          `).run(receipt.provider, receipt.threadId, receipt.turnId, receipt.terminalRevision,
            receipt.inputFingerprint, receipt.displayFingerprint, JSON.stringify(receipt.clientIds), journalProof);
        }
        this.#prune();
      });
      if (timing) timing.committedAt = performance.now();
    } finally {
      if (timing) timing.transactionMs += (timing.committedAt ?? performance.now()) - transactionStartedAt;
    }
    return Boolean(metadataChanged || historyChanged);
  }

  get searchDatabaseFile() { return this.#databaseFile; }

  static searchRegexMessages(databaseFile, options, regex) {
    const store = new LocalTaskSyncStore({ filePath: databaseFile, databaseFile });
    const database = new DatabaseSync(databaseFile, { readOnly: true });
    try {
      store.#database = database;
      database.function("hub_message_search_regex", { deterministic: true }, regex.test);
      database.exec("BEGIN");
      return store.searchMessages(options, regex);
    } finally {
      database.close();
    }
  }

  searchMessages({ references = [], query, offset = 0, limit = 40, mode = "terms", role = null, textOnly = false } = {},
    regex = null) {
    const normalizedReferences = (Array.isArray(references) ? references : [])
      .map((reference) => ({
        provider: cleanText(reference?.provider, 20).toLowerCase(),
        threadId: cleanText(reference?.threadId, 100),
      }))
      .filter((reference) => reference.provider && reference.threadId);
    const terms = regex ? [] : normalizedSearchTerms(query).slice(0, 20);
    if (!normalizedReferences.length || (!regex && !terms.length)) return { total: 0, results: [] };
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const safeLimit = Math.max(1, Math.min(Math.floor(Number(limit) || 40), 100));
    const expression = regex ? null : mode === "phrase"
      ? `"${String(query).normalize("NFKC").trim().replaceAll('"', '""')}"`
      : ftsSearchQuery(terms.join(" "));
    const match = textOnly ? `message_text : (${expression})` : expression;
    const params = [...(regex ? [] : [match]),
      JSON.stringify(normalizedReferences.map(reference => [reference.provider, reference.threadId])),
      ...(role ? [role] : [])];
    const fromSql = regex ? `
      FROM task_message_search_documents AS d
      WHERE (d.provider, d.thread_id) IN (SELECT value ->> 0, value ->> 1 FROM json_each(?))
        ${role ? "AND d.role = ?" : ""}
        AND hub_message_search_regex(d.message_text)
    ` : `
      FROM task_message_search_fts AS f
      JOIN task_message_search_documents AS d ON d.id = f.rowid
      WHERE task_message_search_fts MATCH ?
        AND (d.provider, d.thread_id) IN (SELECT value ->> 0, value ->> 1 FROM json_each(?))
        ${role ? "AND d.role = ?" : ""}
    `;
    const { total, rows } = this.#readSnapshot(() => ({
      total: Number(this.#database.prepare(`SELECT COUNT(*) AS count ${fromSql}`)
        .get(...params)?.count ?? 0),
      rows: this.#database.prepare(`
        SELECT d.* ${fromSql}
        ORDER BY d.occurred_at_ms DESC, d.document_key
        LIMIT ? OFFSET ?
      `).all(...params, safeLimit, safeOffset),
    }));
    return {
      total,
      results: rows.map((row) => {
        const matchedField = !textOnly && terms.some((term) => String(row.attachment_names ?? "")
          .normalize("NFKC").toLocaleLowerCase("ru-RU").includes(term))
          ? "attachment" : "text";
        const source = matchedField === "attachment" ? row.attachment_names : (
          String(row.message_text ?? "").trim() || row.annotation_text
        );
        return {
          id: String(row.document_key),
          provider: String(row.provider),
          threadId: String(row.thread_id),
          turnThreadId: String(row.turn_thread_id),
          turnId: String(row.turn_id),
          itemId: String(row.item_id),
          role: String(row.role),
          ...(row.author ? { author: String(row.author) } : {}),
          matchedField,
          snippet: regex ? regex.excerpt(row.message_text) : compactSearchSnippet(source, terms),
          occurredAt: row.occurred_at ? String(row.occurred_at) : null,
        };
      }),
    };
  }

  #indexedMessageRows({ provider, threadId, turnId, itemId, documentKey = null, historyOnly = false }, limit) {
    return this.#database.prepare(`
      SELECT * FROM task_message_search_documents
      WHERE provider = ? AND thread_id = ? AND turn_id = ? AND item_id = ?
      ${documentKey ? "AND document_key = ?" : ""}
      ${historyOnly ? "AND source = 'history'" : ""}
      ORDER BY source = 'history' DESC LIMIT ?
    `).all(
      cleanText(provider, 20).toLowerCase(),
      cleanText(threadId, 100),
      String(turnId ?? "").trim(),
      cleanText(itemId, 200),
      ...(documentKey ? [documentKey] : []),
      limit,
    );
  }

  searchMessage(identity = {}) {
    const [row] = this.#indexedMessageRows(identity, 1);
    if (!row) return null;
    const value = {
      provider: String(row.provider),
      threadId: String(row.thread_id),
      turnThreadId: String(row.turn_thread_id),
      turnId: String(row.turn_id),
      itemId: String(row.item_id),
      role: String(row.role),
      ...(row.client_user_message_id
        ? { clientUserMessageId: String(row.client_user_message_id) }
        : {}),
      messageKey: String(row.message_key ?? ""),
      sourceAlias: String(row.source_alias ?? ""),
      semanticSlot: String(row.semantic_slot ?? ""),
      text: String(row.message_text),
      ...(row.author ? { author: String(row.author) } : {}),
      attachmentNames: String(row.attachment_names ?? "").split(/\s*\n\s*/u).filter(Boolean),
      occurredAt: row.occurred_at ? String(row.occurred_at) : null,
    };
    return {
      ...value,
      ...indexedDurableMessageMetadataWithEvidence(value, identity.durableIdentity ?? {}),
    };
  }

  durableMessageCandidate(identity = {}) {
    return this.#readSnapshot(() => this.#durableMessageCandidate(identity));
  }

  #durableMessageCandidate({
    provider,
    threadId,
    turnId,
    itemId,
    role,
    clientUserMessageId,
    messageKey: expectedMessageKey,
    sourceAlias: expectedSourceAlias,
    semanticSlot,
  } = {}) {
    const normalizedProvider = cleanText(provider, 20).toLowerCase();
    const normalizedThreadId = cleanText(threadId, 100);
    const normalizedTurnId = cleanText(turnId, 100);
    const normalizedItemId = cleanText(itemId, 200);
    const normalizedRole = cleanText(role, 20);
    const row = this.#database.prepare(`
      SELECT * FROM task_read_model_turns INDEXED BY task_read_model_turns_id
      WHERE provider = ? AND thread_id = ? AND id = ?
      ORDER BY position DESC LIMIT 1
    `).get(normalizedProvider, normalizedThreadId, normalizedTurnId);
    if (row) {
      const turn = this.#hydrateHistoryRows([row])[0];
      const message = turn?.messages?.find((candidate) => (
        String(candidate?.itemId ?? "") === normalizedItemId
        && String(candidate?.role ?? "") === normalizedRole
      ));
      if (message) {
        return {
          provider: normalizedProvider,
          threadId: normalizedThreadId,
          turnThreadId: normalizedThreadId,
          turnId: normalizedTurnId,
          ...message,
          occurredAt: message.time ?? (message.role === "user" ? turn.startedAt : turn.completedAt) ?? null,
        };
      }
    }
    const indexed = this.searchMessage({
      provider: normalizedProvider,
      threadId: normalizedThreadId,
      turnId: normalizedTurnId,
      itemId: normalizedItemId,
      durableIdentity: {
        provider: normalizedProvider,
        threadId: normalizedThreadId,
        turnId: normalizedTurnId,
        itemId: normalizedItemId,
        role: normalizedRole,
        clientUserMessageId,
        messageKey: expectedMessageKey,
        sourceAlias: expectedSourceAlias,
        semanticSlot,
      },
    });
    return indexed?.role === normalizedRole ? indexed : null;
  }

  messageSearchStatus(references = []) {
    const normalized = (Array.isArray(references) ? references : []).map((reference) => ({
      provider: cleanText(reference?.provider, 20).toLowerCase(),
      threadId: cleanText(reference?.threadId, 100),
    })).filter((reference) => reference.provider && reference.threadId);
    const read = this.#database.prepare(`
      SELECT state, completed_at_ms, last_error FROM task_message_search_threads
      WHERE provider = ? AND thread_id = ?
    `);
    const threads = normalized.map((reference) => {
      const row = read.get(reference.provider, reference.threadId);
      return {
        ...reference,
        state: String(row?.state ?? "pending"),
        completedAtMs: Number(row?.completed_at_ms) || null,
        error: String(row?.last_error ?? ""),
      };
    });
    return {
      totalThreads: threads.length,
      completedThreads: threads.filter((thread) => thread.state === "ready").length,
      failedThreads: threads.filter((thread) => thread.state === "failed").length,
      threads,
    };
  }

  markMessageSearchThread(reference, { error = "", nowMs = Date.now() } = {}) {
    const provider = cleanText(reference?.provider, 20).toLowerCase();
    const threadId = cleanText(reference?.threadId, 100);
    if (!provider || !threadId) return false;
    const lastError = cleanText(error, 2_000);
    const write = () => {
      this.#database.prepare(`
        INSERT INTO task_message_search_threads (
          provider, thread_id, state, completed_at_ms, last_error
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(provider, thread_id) DO UPDATE SET
          state = excluded.state,
          completed_at_ms = excluded.completed_at_ms,
          last_error = excluded.last_error
      `).run(provider, threadId, lastError ? "failed" : "ready", Number(nowMs) || Date.now(), lastError);
      return true;
    };
    return this.#writeHistoryInWorker
      ? this.#mutations.run(write, { timeoutMs: this.#mutationTimeoutMs, requestId: "task-sync:search-thread" })
      : write();
  }

  history(task, { limit = this.#historyLimit } = {}) {
    const history = this.#readSnapshot(() => this.#readHistory(task, limit));
    return cleanHistory(history, limit, { provider: task.provider });
  }

  historyTurn(identity = {}) {
    return this.#readSnapshot(() => this.#historyTurn(identity));
  }

  #historyTurnRows({ provider, threadId, turnId }, limit) {
    const exactProvider = cleanText(provider, 20).toLowerCase();
    const exactThreadId = cleanText(threadId, 100);
    const exactTurnId = cleanText(turnId, 200);
    if (!exactProvider || !exactThreadId || !exactTurnId) return [];
    return this.#database.prepare(`
      SELECT * FROM task_read_model_turns INDEXED BY task_read_model_turns_id
      WHERE provider = ? AND thread_id = ? AND id = ?
      ORDER BY position LIMIT ?
    `).all(exactProvider, exactThreadId, exactTurnId, limit);
  }

  #historyTurn(identity) {
    const rows = this.#historyTurnRows(identity, identity.requireUnique ? 2 : 1);
    return rows.length === 1 ? this.#hydrateHistoryRows(rows)[0] ?? null : null;
  }

  exactHistoryMessage(identity) {
    return this.#readSnapshot(() => {
      const rows = this.#historyTurnRows(identity, 2);
      if (rows.length > 1) return { ambiguous: true };
      const retained = this.#hydrateHistoryRows(rows)[0]?.messages
        .filter(message => message.itemId === identity.itemId) ?? [];
      if (retained.length > 1) return { ambiguous: true };

      const [indexed, second, third] = this.#indexedMessageRows(identity, 3);
      if (third || (second && !isJournalCopyOfHistory(indexed, second))) return { ambiguous: true };
      const [message] = retained;
      if (!indexed) return message ?? null;
      const original = {
        itemId: indexed.item_id, role: indexed.role, text: indexed.message_text, turnThreadId: indexed.turn_thread_id,
      };
      if (!message) return original;
      if (original.role !== message.role || original.turnThreadId !== identity.threadId) return { ambiguous: true };

      // Only the history writer indexes the full text for its own capped projection.
      const cap = message.role === "agent" ? STORED_HISTORY_ANSWER_CHARS : STORED_HISTORY_USER_MESSAGE_CHARS;
      if (indexed.source === "history" && message.text.length === cap && original.text.length > cap
        && cleanText(original.text, cap) === message.text) return original;
      return message;
    });
  }

  hasHistoryAnnotationCommand({ provider, threadId, clientUserMessageId }) {
    return Boolean(this.#database.prepare(`
      SELECT 1 FROM task_read_model_messages
      WHERE provider = ? AND thread_id = ? AND role = 'user'
        AND client_user_message_id <> '' AND client_user_message_id = ?
      LIMIT 1
    `).get(provider, threadId, clientUserMessageId));
  }

  historyAnnotationBatch({ provider, threadId, turnId, clientUserMessageId }) {
    const quoting = this.#database.prepare(`
      SELECT position FROM task_read_model_turns WHERE provider = ? AND thread_id = ? AND id = ?
      LIMIT 2
    `).all(provider, threadId, turnId);
    if (quoting.length !== 1) return null;
    const rows = this.#database.prepare(`
      SELECT turn.id, message.turn_position, message.item_id, message.response_annotations_json,
        message.response_annotation_request, message.display_text, message.text
      FROM task_read_model_messages message
      JOIN task_read_model_turns turn ON turn.provider = message.provider AND turn.thread_id = message.thread_id
        AND turn.position = message.turn_position
      WHERE message.provider = ? AND message.thread_id = ? AND message.role = 'user'
        AND message.client_user_message_id <> '' AND message.client_user_message_id = ?
      LIMIT 2
    `).all(provider, threadId, clientUserMessageId);
    if (rows.length > 1) return { ambiguous: true };
    const row = rows[0];
    if (!row || row.turn_position >= quoting[0].position) return null;
    const fields = storedUserAnnotationFields(row, provider, clientUserMessageId);
    if (!fields.responseAnnotations?.length || !row.id || !row.item_id) return null;
    return {
      provider, threadId, turnId: row.id, clientUserMessageId, itemId: row.item_id,
      text: fields.responseAnnotationRequest ?? (row.display_text || row.text),
      responseAnnotations: fields.responseAnnotations,
    };
  }

  get historyRecoverySignal() {
    return this.#historyRecoveryLifetime.signal;
  }

  missingRecentHistoryTurns(references, { maximumPayloadBytes, timing }) {
    this.historyRecoverySignal.throwIfAborted();
    if (!this.#database) throw new Error("Task history store is closed");
    if (!this.#historyRecoveryReader || this.#historyRecoveryReader.exited) {
      this.#historyRecoveryReader = new TaskHistoryRecoveryReader({
        databaseFile: this.#databaseFile,
        terminalDatabaseFile: this.#terminalDatabaseFile,
        historyLimit: this.#historyLimit,
      });
    }
    return this.#historyRecoveryReader.read(
      normalizedHistoryReferences(references).toReversed(), maximumPayloadBytes,
      timing?.worker?.("history-missing-turn-candidates-worker"),
    ).then(async ({ candidates, checks }) => {
      if (checks.length && !this.historyRecoverySignal.aborted) {
        // One atomic cache write, independent of the public chat revision.
        await this.#mutations.run(() => {
          if (this.#database) saveHistoryRecoveryChecks(this.#database, checks);
        }, { retryContention: false }).catch(() => { /* A missed cache write only repeats discovery. */ });
      }
      return candidates;
    });
  }

  #retainedRolloutKey({ provider, threadId, turn }) {
    return JSON.stringify([provider, threadId, turn.id, turn.completedAtRevision ?? 0]);
  }

  #needsRetainedRolloutProof(item) {
    return this.#readCodexRolloutUsers && canRecoverRetainedRolloutUsers(item)
      && (this.#rolloutRetryAfter.get(this.#retainedRolloutKey(item)) ?? 0) <= Date.now();
  }

  #deferRetainedRolloutRetry(key) {
    if (this.#rolloutRetryAfter.size >= RETAINED_ROLLOUT_RETRY_LIMIT) {
      this.#rolloutRetryAfter.delete(this.#rolloutRetryAfter.keys().next().value);
    }
    this.#rolloutRetryAfter.set(key, Date.now() + RETAINED_ROLLOUT_RETRY_MS);
  }

  #repairHistoryIdentities(candidates, timing, { retryContention = true, interactiveRecovery = false } = {}) {
    const repair = () => this.#mutations.run(() => this.#transaction(() => (
      this.#recoverTerminalCommandIdentities(candidates, timing)
    ), timing), {
      timeoutMs: this.#mutationTimeoutMs,
      retryContention,
      requestId: "task-sync:page-terminal-recovery",
      onTiming: timing?.sqliteMutation?.("history-terminal-identity-repair-sqlite"),
      ...(interactiveRecovery ? { scheduling: { priority: "interactive", references: candidates } } : {}),
    });
    return timing ? timing.measure("history-terminal-identity-repair", repair) : repair();
  }

  #repairRetainedRolloutUsers(item, timing, interactiveRecovery = false) {
    if (!this.#needsRetainedRolloutProof(item)) return false;
    const key = this.#retainedRolloutKey(item);
    const inFlight = this.#retainedRolloutRepairs.get(key);
    if (inFlight) return inFlight;
    const { provider, threadId, turn } = item;
    const { id: turnId, startedAt, completedAtRevision = 0 } = turn;
    const read = () => this.#readCodexRolloutUsers({ provider, threadId, turnId, startedAt });
    const operation = Promise.resolve().then(async () => {
      const users = await (timing ? timing.measure("history-terminal-user-rollout", read) : read());
      const retainedUsers = turn.messages.filter(message => message.role === "user");
      if (Array.isArray(users) && terminalRolloutUserBindings(retainedUsers, users).size) {
        const repaired = await this.#repairHistoryIdentities([{
          provider, threadId, turnId, rolloutUsers: users, rolloutRevision: completedAtRevision,
        }], timing, { retryContention: false, interactiveRecovery });
        if (repaired) return true;
      }
      this.#deferRetainedRolloutRetry(key);
      return false;
    }).catch(error => {
      // The completed turn is already readable. A busy writer must not hide
      // it or suppress another attempt after the lock is released.
      if (!sqliteContention(error)) this.#deferRetainedRolloutRetry(key);
      return false;
    }).finally(() => this.#retainedRolloutRepairs.delete(key));
    this.#retainedRolloutRepairs.set(key, operation);
    return operation;
  }

  async repairRetainedHistoryTurn(identity, turn) {
    const { timing } = identity;
    if (identity.recoverTerminalIdentity && needsTerminalHistoryIdentityRecovery(turn)) {
      // Inspect the exact stored proof without waiting for the writer. If it
      // can change this turn, revalidate and commit through the usual queue.
      const inspect = () => this.#recoverTerminalCommandIdentities([identity], null, { inspectOnly: true });
      const recoverable = timing ? timing.sync("history-terminal-identity-proof", inspect) : inspect();
      if (recoverable) {
        await this.#repairHistoryIdentities([identity], timing);
        turn = this.historyTurn(identity);
        if (!turn) return null;
      }
    }
    const repaired = await this.#repairRetainedRolloutUsers({ ...identity, turn }, timing);
    return repaired ? this.historyTurn(identity) : turn;
  }

  async repairRetainedCodexInputAttachments(identity, turn, readAttachments) {
    const { provider, threadId, turnId, timing } = identity;
    if (provider !== "codex" || turn?.id !== turnId || !turn.completed || turn.active
      || turn.userMessageAuthority !== "terminal-ledger") return turn;
    const key = "input:" + this.#retainedRolloutKey({ provider, threadId, turn });
    if ((this.#rolloutRetryAfter.get(key) ?? 0) > Date.now()) return turn;
    let repair = this.#retainedRolloutRepairs.get(key);
    if (!repair) {
      repair = this.#recoverArchivedCodexInput(identity, turn, readAttachments)
        .then((changed) => {
          this.#deferRetainedRolloutRetry(key);
          return changed;
        })
        .finally(() => this.#retainedRolloutRepairs.delete(key));
      this.#retainedRolloutRepairs.set(key, repair);
    }
    return await repair ? this.historyTurn(identity) ?? turn : turn;
  }

  async #recoverArchivedCodexInput({ provider, threadId, turnId, timing }, turn, readAttachments) {
    // A retained file can be only part of the original input.
    const users = turn.messages.filter((message) => message.role === "user" && message.clientUserMessageId
      && (message.attachments ?? []).filter((attachment) => attachment.kind !== "task").length < MAX_MESSAGE_ATTACHMENTS);
    if (!users.length || !existsSync(this.#messageCommandDatabaseFile)) return false;
    const db = new DatabaseSync(this.#messageCommandDatabaseFile, { readOnly: true });
    let clientUserMessageIds;
    try {
      const receipt = db.prepare("SELECT state, receipt_json FROM message_commands WHERE client_user_message_id = ?");
      clientUserMessageIds = users.flatMap((message) => {
        const row = receipt.get(message.clientUserMessageId);
        return TERMINAL_TURN_STATUSES.has(row?.state) && allowsRecoveredUserFiles(row.receipt_json)
          ? [message.clientUserMessageId] : [];
      });
    } finally {
      db.close();
    }
    if (!clientUserMessageIds.length) return false;
    const read = () => readAttachments({ threadId, turnId, clientUserMessageIds });
    const inputAttachmentUsers = await (timing ? timing.measure("history-archived-codex-input", read) : read());
    if (!inputAttachmentUsers.length) return false;
    return this.#repairHistoryIdentities([{
      provider, threadId, turnId, inputAttachmentUsers, rolloutRevision: turn.completedAtRevision ?? 0,
    }], timing, { retryContention: false });
  }

  async readHistoryPage(references, {
    deferRecovery = false, reportRecovery = false, interactiveRecovery = false, recoveryFocus = null, ...options
  } = {}) {
    const { timing } = options;
    const read = () => this.historyPage(references, options);
    const readPage = () => timing ? timing.sync("history-sqlite-page", read) : read();
    const needsIdentityRecovery = ({ turn }) => needsTerminalHistoryIdentityRecovery(turn);
    if (deferRecovery) {
      const page = readPage();
      return !reportRecovery || page.items.some(item => needsIdentityRecovery(item) || this.#needsRetainedRolloutProof(item))
        ? { ...page, recoveryDeferred: true } : page;
    }
    const matchesFocus = ({ provider, threadId, turn }) => !recoveryFocus || (
      provider === recoveryFocus.provider && threadId === recoveryFocus.threadId && turn.id === recoveryFocus.turnId
    );
    const preserveDeferredRecovery = page => recoveryFocus && page.items.some(item =>
      !matchesFocus(item) && (needsIdentityRecovery(item) || this.#needsRetainedRolloutProof(item)))
      ? { ...page, recoveryDeferred: true } : page;
    const database = this.#database;
    const readChanges = database?.prepare(
      "SELECT total_changes() AS local_changes, data_version AS external_version FROM pragma_data_version",
    );
    const before = readChanges?.get();
    const page = readPage();
    // A direct link requires recovery of its own turn only. The surrounding
    // page still reports outstanding work to the ordinary history reader.
    const rolloutCandidates = page.items.filter(item => matchesFocus(item) && this.#needsRetainedRolloutProof(item))
      .slice(0, RETAINED_ROLLOUT_LOOKUPS_PER_PAGE);
    const candidates = page.items.filter(item => matchesFocus(item) && needsIdentityRecovery(item))
      .map(({ provider, threadId, turn }) => ({ provider, threadId, turnId: turn.id }));
    if (!candidates.length && !rolloutCandidates.length) return preserveDeferredRecovery(page);
    if (candidates.length) await this.#repairHistoryIdentities(candidates, timing, { interactiveRecovery });
    for (const item of rolloutCandidates) {
      await this.#repairRetainedRolloutUsers(item, timing, interactiveRecovery);
    }
    // SQLite counts writes on this connection even outside #transaction.
    // data_version covers commits by other connections while recovery waits.
    if (this.#database === database) {
      const after = readChanges.get();
      if (after.local_changes === before.local_changes && after.external_version === before.external_version) {
        return preserveDeferredRecovery(page);
      }
    }
    return preserveDeferredRecovery(timing ? timing.sync("history-sqlite-reread", read) : read());
  }

  historyPage(references, options) {
    return this.#readSnapshot(() => this.#historyPage(references, options));
  }

  chatResultPage(references, before) {
    return this.#readSnapshot(() => readChatResultPage(this.#database, references, before));
  }

  chatResultRevision({ provider, threadId }) {
    return this.#database ? readChatResultRevision(this.#database, provider, threadId) : 0;
  }

  #historyPage(references, {
    before,
    limit = 10,
    timing,
    ...visibility
  } = {}) {
    const measure = (stage, operation) => timing ? timing.sync(stage, operation) : operation();
    const pageItems = rows => measure("history-hydrate-rows", () => this.#pageItems(rows));
    const normalizedReferences = normalizedHistoryReferences(references);
    if (!normalizedReferences.length) {
      return { total: 0, messageTotal: 0, start: 0, end: 0, items: [] };
    }
    const safeLimit = Math.max(1, Math.min(Math.floor(Number(limit) || 10), 30));
    const requestedEnd = Number(before);
    const beforePosition = Number.isSafeInteger(requestedEnd) ? Math.max(0, requestedEnd) : null;
    if (visibility.hiddenTurnIdPrefixes?.length === 1
      && visibility.hiddenTurnIdPrefixes[0] === CHAT_HISTORY_VISIBILITY.hiddenTurnIdPrefixes[0]
      && visibility.hiddenProvider === CHAT_HISTORY_VISIBILITY.hiddenProvider
      && visibility.emptyCompletionText === CHAT_HISTORY_VISIBILITY.emptyCompletionText
      && Object.keys(visibility).length === 3) {
      this.#database.exec("SAVEPOINT chat_history_page");
      try {
        const page = indexedChatPage(this.#database, normalizedReferences, beforePosition, safeLimit, measure);
        if (page) {
          const { rows, ...bounds } = page;
          return { ...bounds, items: pageItems(rows) };
        }
        this.#scheduleOrderBackfill();
      } finally {
        this.#database.exec("RELEASE chat_history_page");
      }
    }
    const query = historyPageQuery(normalizedReferences, visibility);
    // Share the narrow per-turn counts and chronology between totals and page selection.
    const rows = measure("history-fallback-query", () => this.#database.prepare(`${query.cte}, totals AS (
      SELECT COUNT(*) AS total, COALESCE(SUM(message_count), 0) AS message_total
      FROM base_turns
    ), bounds AS (
      SELECT total, message_total, MIN(COALESCE(?, total), total) AS page_end FROM totals
    ), selected_page AS (
      SELECT provider, thread_id, position, chronology_anchor, source_order
      FROM visible_turns
      ORDER BY chronology_anchor, source_order, position
      LIMIT (SELECT MIN(page_end, ?) FROM bounds)
      OFFSET (SELECT MAX(0, page_end - ?) FROM bounds)
    )
      SELECT bounds.*, turns.* FROM bounds
      LEFT JOIN selected_page ON 1
      LEFT JOIN task_read_model_turns turns
        ON turns.provider = selected_page.provider AND turns.thread_id = selected_page.thread_id
        AND turns.position = selected_page.position
      ORDER BY selected_page.chronology_anchor, selected_page.source_order, selected_page.position
    `).all(...query.params, beforePosition, safeLimit, safeLimit));
    const { total, message_total: messageTotal, page_end: end } = rows[0];
    const start = Math.max(0, end - safeLimit);
    if (start === end) return { total, messageTotal, start, end, items: [] };
    const items = pageItems(rows);
    return { total, messageTotal, start, end, items };
  }

  #restoreIndexedResultText(items, previousHistory) {
    const read = this.#database.prepare(`
      SELECT item_id, message_text FROM task_message_search_documents
      WHERE provider = ? AND thread_id = ? AND turn_id = ? AND role = 'agent'
        AND source = 'history'
    `);
    for (const { provider, threadId, turn } of items) {
      const previous = previousHistory?.get(turn.id);
      if (previousHistory && !previous) continue;
      const agentMessages = turn.messages.filter(message => message.role === "agent");
      if (turn.answer.length !== STORED_HISTORY_ANSWER_CHARS
        && !agentMessages.some(message => message.text.length === STORED_HISTORY_ANSWER_CHARS)) continue;
      const sources = new Map();
      for (const row of read.all(provider, threadId, turn.id)) {
        if (!sources.has(row.item_id)) sources.set(row.item_id, row.message_text);
        else if (sources.get(row.item_id) !== row.message_text) sources.set(row.item_id, null);
      }
      const completeText = (prefix, itemId, previousText) => {
        if (previousHistory && prefix !== previousText) return prefix;
        const text = sources.get(itemId);
        // The history writer indexes the full answer and stores this exact
        // projection in the same transaction. A journal copy can be older.
        return prefix.length === STORED_HISTORY_ANSWER_CHARS
          && text?.length > STORED_HISTORY_ANSWER_CHARS && text.includes('"hub-result"')
          && cleanText(text, STORED_HISTORY_ANSWER_CHARS) === prefix ? text : prefix;
      };
      turn.answer = completeText(turn.answer, `${turn.id}:answer`, previous?.answer);
      const previousMessages = previous && new Map(previous.messages.filter(message => message.role === "agent")
        .map(message => [message.itemId, message.text]));
      for (const message of agentMessages) {
        message.text = completeText(message.text, message.itemId, previousMessages?.get(message.itemId));
      }
    }
  }

  #pageItems(rows) {
    return this.#hydrateHistoryRows(rows).map((turn, index) => ({
      provider: String(rows[index].provider),
      threadId: String(rows[index].thread_id),
      turn,
    }));
  }

  snapshot(task, {
    nowMs = Date.now(),
    runningFreshnessMs = DEFAULT_RUNNING_FRESHNESS_MS,
  } = {}) {
    const value = this.#readTask(task);
    if (!value) return null;
    const activityAtMs = Number(value.lastActivityAtMs ?? value.syncedAtMs);
    const active = value.running
      && Number.isFinite(activityAtMs)
      && nowMs - activityAtMs <= runningFreshnessMs;
    return {
      active,
      completed: !active,
      turnId: active ? value.turnId : null,
      activityAtMs: activityAtMs || null,
      executionOwner: active ? value.executionOwner : null,
      stage: value.stage,
      answer: value.answer,
    };
  }

  save() {
    return this.#mutations.idle();
  }

  mutationDiagnostics() {
    return this.#mutations.diagnostics();
  }

  // Process-local read-model invalidation, never a command/CAS identity.
  get revision() {
    return this.#revision;
  }

  #closeHistoryWriter() {
    if (this.#mutations.diagnostics().queued > 0) {
      return this.#mutations.idle().then(() => this.#closeHistoryWriter());
    }
    this.#database?.close();
    this.#database = null;
    const writer = this.#historyWriter;
    this.#historyWriter = null;
    return writer?.close();
  }

  close() {
    if (this.#closing) return this.#closing;
    const reason = Object.assign(new Error("Task history store is closed"), {
      code: "ERR_TASK_HISTORY_RECOVERY_READER_CLOSED",
    });
    this.#historyRecoveryLifetime.abort(reason);
    const reader = this.#historyRecoveryReader;
    this.#historyRecoveryReader = null;
    const readerClose = reader?.close(reason);
    const writerClose = this.#closeHistoryWriter();
    const terminalReaderClose = this.#ownsTerminalProjectionReader ? this.#terminalProjectionReader?.close() : null;
    if (this.#ownsTerminalProjectionReader) this.#terminalProjectionReader = null;
    if (readerClose || writerClose || terminalReaderClose) {
      this.#closing = Promise.all([readerClose, writerClose, terminalReaderClose])
        .finally(() => { this.#closing = undefined; });
      return this.#closing;
    }
  }
}
