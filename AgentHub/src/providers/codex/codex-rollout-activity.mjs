import { createHash, randomUUID } from "node:crypto";
import { parse as parseJavaScript } from "acorn";
import { createReadStream } from "node:fs";
import path from "node:path";
import { open, stat } from "node:fs/promises";
import { codexAgentMessagePhase } from "../../domain/codex-agent-message-phase.mjs";
import { codexTerminalFailureFields } from "../../domain/provider-terminal-failure.mjs";
import { normalizedResponseAnnotationItemId } from "../../domain/response-annotation-source.mjs";
import {
  codexSubagentNotificationDetails,
  displayUserPrompt,
  responseAnnotationDetails,
} from "../../application/task-history.mjs";
import { TASK_EXECUTION_OWNERS } from "../../domain/task-execution-owner.mjs";
import {
  CODEX_TRACE_GROUP_LIMIT,
  CODEX_TRACE_ACTIVITIES_PER_GROUP_LIMIT,
  CODEX_TRACE_ACTIVITIES_PER_TURN_LIMIT,
  CODEX_TRACE_REASONING_TOTAL_CHARS,
  boundedTraceId,
} from "../../domain/codex-trace-budget.mjs";
import {
  codexAssistantResponseProjection,
  bindResponseAnnotationTarget,
  responseAnnotationTargetForMessages,
  normalizedCodexResponseAnnotationReferences,
  visibleCodexAssistantText,
} from "../../domain/codex-response-annotation.mjs";
import { interstreamMessageDetails } from "../../domain/interstream-message.mjs";
import { latestTurnExchangeUser } from "../../domain/run-activity.mjs";
import { codexParentThreadId } from "./codex-subagent-accounting.mjs";
import { generatedImagePathIdentity } from "./codex-generated-image-path.mjs";
import { codexRolloutLatestAnswer } from "./codex-turn-answers.mjs";
import {
  generatedImageOutputPaths, imageGenerationCallId, rememberCodexCommandOnlyCall, scanCodexAttachmentRecoveryRollout,
} from "./codex-turn-usage.mjs";
import {
  pinCodexRolloutActivityCacheInWorker,
  readCodexRolloutActivityInWorker,
  readCodexTerminalRolloutInWorker,
  readCodexAttachmentRecoveryInWorker,
  readCodexAdmissionActivityInWorker,
} from "./codex-rollout-activity-worker-client.mjs";

const CODEX_ACTIVE_FRESHNESS_MS = 10 * 60 * 1000;
const CODEX_PROMPTLESS_TURN_GRACE_MS = 15 * 1000;
const CODEX_ROLLOUT_TAIL_BYTES = 16 * 1024 * 1024;
const CODEX_TERMINAL_STATUS_CACHE_LIMIT = 128;
const CODEX_EXACT_TERMINAL_COLD_SCAN_MAX_BYTES = 256 * 1024 * 1024;
const CODEX_ROLLOUT_LINE_BYTES = 4 * 1024 * 1024;
const CODEX_ROLLOUT_PROVENANCE_BYTES = 256 * 1024;
const CODEX_ROLLOUT_OCCURRENCE_CACHE_LIMIT = 512;
const CODEX_AGENT_MESSAGE_CHARS = 200_000;
const CODEX_ACTIVITY_TURN_LIMIT = 8;
const CODEX_ACTIVITY_CACHE_LIMIT = 200;
const CODEX_ACTIVE_ACTIVITY_CACHE_LIMIT = 16;
const CODEX_ACTIVITY_CACHE_BYTE_LIMIT = 32 * 1024 * 1024;
const CODEX_ACTIVE_ACTIVITY_CACHE_BYTE_LIMIT = 16 * 1024 * 1024;
const GENERATED_IMAGE_CALL_OWNER_LIMIT = 128;
const AMBIGUOUS_GENERATED_IMAGE_CALL_OWNER = Object.freeze({ state: "ambiguous" });
const LEGACY_TURN_ID = "__legacy__";
const codexActivityCache = new Map();
const codexActiveActivityCache = new Map();
const codexHistoryActivityCache = new Map();
const codexActivityReadsInFlight = new Map();

function retainCachedActivity(cache, key, value, limit, byteLimit) {
  cache.delete(key);
  cache.set(key, value);
  let bytes = [...cache.values()].reduce((sum, entry) => sum + entry.cacheBytes, 0);
  while (cache.size > limit || bytes > byteLimit) {
    const oldest = cache.keys().next().value;
    bytes -= cache.get(oldest).cacheBytes;
    cache.delete(oldest);
  }
  return value;
}

function cachedActivity(key, pinCache) {
  const active = codexActiveActivityCache.get(key);
  if (active) {
    retainCachedActivity(codexActiveActivityCache, key, active, CODEX_ACTIVE_ACTIVITY_CACHE_LIMIT,
      CODEX_ACTIVE_ACTIVITY_CACHE_BYTE_LIMIT);
    return active;
  }
  const cached = codexActivityCache.get(key);
  if (!cached) return null;
  retainCachedActivity(codexActivityCache, key, cached, CODEX_ACTIVITY_CACHE_LIMIT,
    CODEX_ACTIVITY_CACHE_BYTE_LIMIT);
  if (pinCache) {
    retainCachedActivity(codexActiveActivityCache, key, cached, CODEX_ACTIVE_ACTIVITY_CACHE_LIMIT,
      CODEX_ACTIVE_ACTIVITY_CACHE_BYTE_LIMIT);
  }
  return cached;
}

function cacheActivity(key, value, pinCache) {
  value.cacheBytes = Buffer.byteLength(JSON.stringify(value));
  retainCachedActivity(codexActivityCache, key, value, CODEX_ACTIVITY_CACHE_LIMIT,
    CODEX_ACTIVITY_CACHE_BYTE_LIMIT);
  if (pinCache || codexActiveActivityCache.has(key)) {
    retainCachedActivity(codexActiveActivityCache, key, value, CODEX_ACTIVE_ACTIVITY_CACHE_LIMIT,
      CODEX_ACTIVE_ACTIVITY_CACHE_BYTE_LIMIT);
  }
}

async function rolloutSuffix(filePath, size, maximumBytes = 256) {
  const length = Math.min(Math.max(0, Number(size) || 0), maximumBytes);
  if (!length) return "";
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return buffer.subarray(0, bytesRead).toString("base64");
  } finally {
    await handle.close();
  }
}

function completeJsonlLines(buffer, { startsAtZero }) {
  let start = 0;
  if (!startsAtZero) {
    const firstNewline = buffer.indexOf(0x0a);
    if (firstNewline < 0) return [];
    start = firstNewline + 1;
  }
  const values = [];
  let newline;
  while ((newline = buffer.indexOf(0x0a, start)) >= 0) {
    const rawLine = buffer.subarray(start, newline);
    values.push(rawLine.at(-1) === 0x0d ? rawLine.subarray(0, -1) : rawLine);
    start = newline + 1;
  }
  return values;
}

function rolloutSessionMeta(lines) {
  const values = new Map();
  let malformed = false;
  for (const rawLine of lines) {
    if (!rawLine.length) continue;
    let entry;
    try {
      entry = JSON.parse(rawLine.toString("utf8"));
    } catch {
      if (rawLine.includes(Buffer.from("session_meta"))) malformed = true;
      continue;
    }
    if (entry?.type !== "session_meta") continue;
    const sessionId = typeof entry.payload?.id === "string"
      ? entry.payload.id.trim()
      : typeof entry.payload?.session_id === "string"
        ? entry.payload.session_id.trim()
        : "";
    if (!sessionId || sessionId.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(sessionId)) {
      malformed = true;
      continue;
    }
    const canonical = JSON.stringify(entry);
    values.set(`${sessionId}\0${canonical}`, { sessionId, canonical });
  }
  if (malformed || values.size !== 1) return null;
  return values.values().next().value;
}

export async function rolloutObservationGeneration(
  filePath,
  info,
  maximumBytes = CODEX_ROLLOUT_PROVENANCE_BYTES,
  { handle: heldFile = null, maxFirstRecordBytes = 0, expectedSessionId, onRead } = {},
) {
  const size = Math.max(0, Number(info?.size) || 0);
  if (!size) return "";
  const length = Math.min(size, Math.max(1, Number(maximumBytes) || CODEX_ROLLOUT_PROVENANCE_BYTES));
  const handle = heldFile ?? await open(filePath, "r");
  try {
    const head = Buffer.alloc(length);
    const { bytesRead: headBytes } = await handle.read(head, 0, length, 0);
    onRead?.(headBytes);
    const tailStart = Math.max(0, size - length);
    const tail = Buffer.alloc(size <= length ? 0 : length);
    const tailBytes = tail.length
      ? (await handle.read(tail, 0, tail.length, tailStart)).bytesRead
      : 0;
    onRead?.(tailBytes);
    const lines = completeJsonlLines(head.subarray(0, headBytes), { startsAtZero: true });
    if (headBytes === length && !lines.length && length < size && maxFirstRecordBytes > length) {
      const fragments = [head];
      const limit = Math.min(size, maxFirstRecordBytes + 1);
      for (let offset = length; offset < limit;) {
        const fragment = Buffer.allocUnsafe(Math.min(length, limit - offset));
        const { bytesRead } = await handle.read(fragment, 0, fragment.length, offset);
        onRead?.(bytesRead);
        if (!bytesRead) break;
        const bytes = fragment.subarray(0, bytesRead);
        const newline = bytes.indexOf(0x0a);
        if (newline >= 0) {
          fragments.push(bytes.subarray(0, newline));
          const rawLine = Buffer.concat(fragments);
          lines.push(rawLine.at(-1) === 0x0d ? rawLine.subarray(0, -1) : rawLine);
          break;
        }
        fragments.push(bytes);
        offset += bytesRead;
      }
    }
    if (tailBytes) {
      lines.push(...completeJsonlLines(tail.subarray(0, tailBytes), { startsAtZero: false }));
    }
    const session = rolloutSessionMeta(lines);
    if (!session || (expectedSessionId && session.sessionId !== expectedSessionId)) return "";
    return createHash("sha256")
      .update("codex-rollout-session-meta\0")
      .update(session.sessionId)
      .update("\0")
      .update(session.canonical)
      .digest("hex");
  } finally {
    if (!heldFile) await handle.close();
  }
}

export function rolloutRecordFingerprint(entry) {
  if (!entry || typeof entry !== "object") return "";
  return createHash("sha256").update(JSON.stringify(entry)).digest("hex");
}

function rolloutSourceOccurrenceId(generation, recordFingerprint, occurrenceIndex) {
  const source = String(generation ?? "").trim();
  const fingerprint = String(recordFingerprint ?? "").trim();
  if (!source || !fingerprint || !Number.isSafeInteger(occurrenceIndex) || occurrenceIndex < 0) {
    return "";
  }
  return `codex-rollout:${createHash("sha256")
    .update(source)
    .update("\0")
    .update(fingerprint)
    .update("\0")
    .update(String(occurrenceIndex))
    .digest("hex")}`;
}

export function rolloutSourceByteOccurrenceId(generation, recordFingerprint, byteOffset) {
  const source = String(generation ?? "").trim();
  const fingerprint = String(recordFingerprint ?? "").trim();
  if (!source || !fingerprint || !Number.isSafeInteger(byteOffset) || byteOffset < 0) {
    return "";
  }
  return `codex-rollout:${createHash("sha256")
    .update(source)
    .update("\0raw-byte-offset\0")
    .update(String(byteOffset))
    .update("\0")
    .update(fingerprint)
    .digest("hex")}`;
}

function codexEntryCanProjectUserMessage(entry) {
  return Boolean(
    (entry?.type === "event_msg" && entry.payload?.type === "user_message")
    || (entry?.type === "response_item"
      && entry.payload?.type === "message"
      && entry.payload?.role === "user"),
  );
}

function rolloutRecordOccurrence(entry, counts) {
  const fingerprint = rolloutRecordFingerprint(entry);
  if (!fingerprint) return { fingerprint: "", occurrenceIndex: -1 };
  const occurrenceIndex = Number(counts.get(fingerprint) ?? 0);
  counts.set(fingerprint, occurrenceIndex + 1);
  return { fingerprint, occurrenceIndex };
}

function codexUserSnapshotAuthority(metadata, {
  sourceComplete = false,
  trailingIncomplete = false,
} = {}) {
  const globallyComplete = sourceComplete
    && metadata.userProjectionIncomplete !== true
    && !trailingIncomplete;
  const incompleteTurns = metadata.incompleteUserTurnIds instanceof Set
    ? metadata.incompleteUserTurnIds
    : new Set();
  const turnIds = [...metadata.userMessages.keys()];
  return {
    userMessageSnapshotAuthority: globallyComplete && incompleteTurns.size === 0
      ? "complete"
      : "incremental",
    ...(turnIds.length ? { userMessageSnapshotAuthorityByTurnId: Object.fromEntries(
      turnIds.map((turnId) => [
        turnId,
        globallyComplete && !incompleteTurns.has(turnId) ? "complete" : "incremental",
      ]),
    ) } : {}),
  };
}

function projectCodexRolloutUsers(cached, liveTurnIds = []) {
  const userMessages = Object.fromEntries(cached?.userMessages ?? []);
  const authority = {
    userMessageSnapshotAuthority: cached?.userMessageSnapshotAuthority ?? "incremental",
    userMessageSnapshotAuthorityByTurnId: cached?.userMessageSnapshotAuthorityByTurnId ?? {},
  };
  const pending = cached?.pendingUserResponseProjection;
  if (!pending?.sourceOccurrenceId || pending.ambiguous
    || !liveTurnIds.includes(pending.turnId)) return { userMessages, ...authority };

  // An active rollout can end between the two native records of one input.
  // Keep the candidate in the append cache, but don't publish an independent
  // user until the existing binder resolves the sequence or its boundary.
  const users = userMessages[pending.turnId] ?? [];
  const index = users.findIndex((message) => message.role === "user" && !message.clientUserMessageId
    && message.sourceOccurrenceId === pending.sourceOccurrenceId);
  if (index === -1) return { userMessages, ...authority };
  userMessages[pending.turnId] = users.toSpliced(index, 1);
  return {
    userMessages,
    userMessageSnapshotAuthority: "incremental",
    userMessageSnapshotAuthorityByTurnId: {
      ...authority.userMessageSnapshotAuthorityByTurnId,
      [pending.turnId]: "incremental",
    },
  };
}

function applyCodexLifecycleEntry(activeTurnIds, entry) {
  if (entry?.type !== "event_msg") return;
  const event = entry.payload?.type;
  if (!["task_started", "task_complete", "turn_aborted"].includes(event)) return;
  const turnId = String(entry.payload?.turn_id ?? "").trim() || LEGACY_TURN_ID;
  if (event === "task_started") {
    activeTurnIds.add(turnId);
  } else {
    activeTurnIds.delete(turnId);
  }
}

function rememberCodexTerminalLifecycle(metadata, entry) {
  if (entry?.type !== "event_msg") return;
  const kind = String(entry.payload?.type ?? "");
  const turnId = codexEntryTurnId(entry);
  if (!turnId) return;
  if (kind === "task_started") {
    metadata.terminalStatusesByTurnId.delete(turnId);
    metadata.terminalFailuresByTurnId.delete(turnId);
  } else if (kind === "task_complete" || kind === "turn_aborted") {
    const status = kind === "turn_aborted" ? "aborted" : entry.payload?.error ? "failed" : "completed";
    metadata.terminalStatusesByTurnId.set(turnId, status);
    const failure = codexTerminalFailureFields(entry.payload, status);
    if (failure.terminalFailureCode || failure.terminalFailureDetail) metadata.terminalFailuresByTurnId.set(turnId, failure);
    else metadata.terminalFailuresByTurnId.delete(turnId);
  }
  while (!metadata.fullHistory && metadata.terminalStatusesByTurnId.size > CODEX_TERMINAL_STATUS_CACHE_LIMIT) {
    const removable = [...metadata.terminalStatusesByTurnId.keys()]
      .find((candidate) => candidate !== metadata.requestedTerminalTurnId);
    const evicted = removable ?? metadata.terminalStatusesByTurnId.keys().next().value;
    metadata.terminalStatusesByTurnId.delete(evicted);
    metadata.terminalFailuresByTurnId.delete(evicted);
  }
}

function codexEntryTurnId(entry) {
  return String(
    entry?.payload?.turn_id
      ?? entry?.payload?.internal_chat_message_metadata_passthrough?.turn_id
      ?? "",
  ).trim();
}

function codexResponseItemMessage(entry, role) {
  if (entry?.type !== "response_item"
    || entry.payload?.type !== "message"
    || entry.payload?.role !== role) return "";
  return (entry.payload?.content ?? [])
    .filter((item) => ["input_text", "output_text", "text"].includes(item?.type))
    .map((item) => String(item?.text ?? "").trim())
    .filter(Boolean)
    .join("\n\n");
}

export function codexCompletedUserMessage(entry) {
  const item = entry?.type === "event_msg" && entry.payload?.type === "item_completed"
    ? entry.payload?.item
    : null;
  if (String(item?.type ?? "").toLowerCase() !== "usermessage") return null;
  const contents = Array.isArray(item.content) ? item.content : [];
  const text = contents
    .filter((content) => ["text", "input_text"].includes(
      String(content?.type ?? "").toLowerCase(),
    ))
    .map((content) => String(content?.text ?? "").trim())
    .filter(Boolean)
    .join("\n\n");
  const attachmentSources = uniqueCodexUserAttachmentSources(contents.flatMap((content) => (
    ["local_image", "localimage"].includes(String(content?.type ?? "").toLowerCase())
      && typeof content.path === "string"
      ? [{ type: "path", value: content.path.trim() }]
      : []
  )));
  if (!text && !attachmentSources.length) return null;
  return {
    clientUserMessageId: String(item.client_id ?? "").trim(),
    text,
    attachmentSources,
  };
}

function codexRolloutOrdinal(entry) {
  const value = entry?.ordinal;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function bindCompletedCodexUserProjection(metadata, entry, turnId, completedUserMessage, isUserResponse) {
  // The provider can finish a running command between the two records of a
  // user input. Only that known event can bridge the contiguous native sequence.
  const pending = metadata.pendingUserResponseProjection ?? null;
  metadata.pendingUserResponseProjection = null;
  if (!pending) return "";
  const ordinal = codexRolloutOrdinal(entry);
  const threadId = String(entry.payload?.thread_id ?? "").trim();
  if (ordinal !== pending.ordinal + 1 || turnId !== pending.turnId
    || (threadId && pending.threadId && threadId !== pending.threadId)) return "";

  const isCommandCompletion = entry.type === "event_msg" && entry.payload?.type === "item_completed"
    && entry.payload.item?.type === "CommandExecution"
    && typeof entry.payload.item.id === "string" && entry.payload.item.id.trim() !== "";
  if (isCommandCompletion || isUserResponse) {
    metadata.pendingUserResponseProjection = {
      ...pending,
      ordinal,
      threadId: pending.threadId || threadId,
      ambiguous: pending.ambiguous || isUserResponse,
    };
    return "";
  }

  const clientUserMessageId = completedUserMessage?.clientUserMessageId;
  if (!clientUserMessageId || pending.ambiguous
    || (pending.declaredClientId && pending.declaredClientId !== clientUserMessageId)) return "";

  const messages = metadata.userMessages.get(turnId) ?? [];
  const index = messages.findLastIndex((message) => {
    if (message?.role !== "user") return false;
    const messageClientId = String(message?.clientUserMessageId ?? "").trim();
    if (messageClientId && messageClientId !== clientUserMessageId) return false;
    const occurrenceId = String(message?.sourceOccurrenceId ?? "").trim();
    return pending.sourceOccurrenceId
      ? occurrenceId === pending.sourceOccurrenceId
      : !occurrenceId && String(message?.itemId ?? "").trim() === pending.itemId;
  });
  if (index < 0 || messages.some((message, position) => (
    position !== index && message.clientUserMessageId === clientUserMessageId
  ))) return "";

  const sourceOccurrenceId = String(messages[index]?.sourceOccurrenceId ?? "").trim();
  metadata.userMessages.set(turnId, messages.with(index, {
    ...messages[index],
    itemId: clientUserMessageId,
    clientUserMessageId,
  }));
  return sourceOccurrenceId;
}

function rememberCodexTurnMessage(metadata, turnId, message, item = null, rolloutRecord = null) {
  const projection = codexAssistantResponseProjection(message);
  const value = projection.text.replace(/\r\n?/gu, "\n").trim();
  if (!turnId || !value) return;
  if (item) {
    const phase = codexAgentMessagePhase(item);
    if (phase) {
      const previous = metadata.latestAgentMessages.get(turnId);
      if (phase === "partial_answer" && ["final", "final_answer", "finalAnswer"].includes(previous?.phase)) return;
      const rawText = String(message);
      const rawProviderText = rawText.slice(-CODEX_AGENT_MESSAGE_CHARS);
      const nativeProjection = bindResponseAnnotationTarget(codexAssistantResponseProjection(rawProviderText),
        responseAnnotationTargetForMessages(metadata.userMessages.get(turnId)));
      metadata.latestAgentMessages.set(turnId, {
        id: String(item.id ?? ""), type: "agentMessage", phase,
        rawProviderText, text: nativeProjection.text.replace(/\r\n?/gu, "\n").trim(),
        textComplete: rawText.length <= CODEX_AGENT_MESSAGE_CHARS,
        ...(rolloutRecord ? { rolloutRecord } : {}),
        ...(Array.isArray(item.questions) ? { questions: structuredClone(item.questions) } : {}),
        responseAnnotationReferences: structuredClone(nativeProjection.responseAnnotationReferences),
        ...(nativeProjection.responseAnnotationTarget ? { responseAnnotationTarget: nativeProjection.responseAnnotationTarget } : {}),
      });
      while (!metadata.fullHistory && metadata.latestAgentMessages.size > CODEX_ACTIVITY_TURN_LIMIT) {
        metadata.latestAgentMessages.delete(metadata.latestAgentMessages.keys().next().value);
      }
    } else metadata.latestAgentMessages.delete(turnId);
    if (phase === "partial_answer") return;
  }
  const previous = String(metadata.latestMessages.get(turnId) ?? "").trim();
  const retainedFragment = previous === value || previous.endsWith(`\n\n${value}`);
  const combined = !previous
    ? value
    : retainedFragment
      ? previous
      : `${previous}\n\n${value}`;
  const tail = combined.slice(-CODEX_AGENT_MESSAGE_CHARS);
  const bounded = tail.trim();
  if (!metadata.finalMessages.has(turnId)) {
    // Coordinates belong to the existing accumulated legacy answer, not to
    // the last fragment alone. Reuse its append/replay decision and account
    // for the exact UTF-16 prefix removed by the bounded window.
    const fragmentOffset = !previous ? 0 : retainedFragment
      ? previous.length - value.length : previous.length + 2;
    const removedPrefix = combined.length - tail.length + tail.length - tail.trimStart().length;
    const references = normalizedCodexResponseAnnotationReferences([
      ...(previous ? metadata.responseAnnotationReferences.get(turnId) ?? [] : []),
      ...projection.responseAnnotationReferences.map(reference => ({
        ...reference,
        ...(reference.position ? { position: {
          start: reference.position.start + fragmentOffset,
          end: reference.position.end + fragmentOffset,
        } } : {}),
      })),
    ].flatMap(reference => {
      if (!reference.position) return [reference];
      const start = reference.position.start - removedPrefix;
      const end = reference.position.end - removedPrefix;
      return start >= 0 && end <= bounded.length ? [{ ...reference, position: { start, end } }] : [];
    }));
    if (references.length) metadata.responseAnnotationReferences.set(turnId, references);
    else metadata.responseAnnotationReferences.delete(turnId);
  }
  metadata.latestMessages.set(turnId, bounded);
  while (!metadata.fullHistory && metadata.latestMessages.size > CODEX_ACTIVITY_TURN_LIMIT) {
    metadata.latestMessages.delete(metadata.latestMessages.keys().next().value);
  }
}

function rememberCodexUserMessage(metadata, turnId, {
  itemId = "",
  clientUserMessageId = "",
  sourceOccurrenceId = "",
  text = "",
  attachmentSources = [],
} = {}) {
  const notification = codexSubagentNotificationDetails(text);
  const interstream = notification ? null : interstreamMessageDetails(text);
  const responseAnnotations = notification ? null : responseAnnotationDetails(text);
  const value = notification?.text
    ?? (interstream?.provider ? interstream.text : displayUserPrompt(text));
  if (!turnId || (!value && !attachmentSources.length)) return null;
  const clientId = String(clientUserMessageId ?? "").trim()
    || (interstream?.provider && interstream.requestId ? `mcp:${interstream.requestId}` : "");
  const messages = metadata.userMessages.get(turnId) ?? [];
  const rawProviderItemId = String(itemId ?? "").trim();
  const providerItemId = messages.some((item) => (
    String(item?.clientUserMessageId ?? "").trim() === rawProviderItemId
  )) ? "" : rawProviderItemId;
  const duplicateIndex = messages.findIndex((item) => (
    (clientId && item.clientUserMessageId === clientId)
    || (notification?.agentThreadId && item.agentThreadId === notification.agentThreadId)
  ));
  const message = {
    itemId: clientId
      || providerItemId
      || (notification?.agentThreadId ? `${turnId}:subagent:${notification.agentThreadId}` : "")
      || `${turnId}:rollout-user:${messages.length}`,
    ...(clientId ? { clientUserMessageId: clientId } : {}),
    ...(String(sourceOccurrenceId).trim()
      ? { sourceOccurrenceId: String(sourceOccurrenceId).trim() }
      : {}),
    role: notification ? "agent" : "user",
    text: value,
    ...(notification ?? {}),
    ...(interstream ? {
      author: interstream.author,
      kind: "interstream",
      origin: structuredClone(interstream.origin),
    } : {}),
    ...(responseAnnotations?.items.length
      ? {
        responseAnnotations: responseAnnotations.items.map((annotation) => ({ ...annotation })),
        responseAnnotationRequest: responseAnnotations.request,
      }
      : {}),
    ...(attachmentSources.length ? { attachmentSources: structuredClone(attachmentSources) } : {}),
  };
  if (duplicateIndex >= 0) {
    const duplicate = messages[duplicateIndex];
    const sources = uniqueCodexUserAttachmentSources([
      ...(duplicate.attachmentSources ?? []), ...attachmentSources,
    ]);
    messages[duplicateIndex] = {
      ...duplicate,
      ...message,
      itemId: clientId ? message.itemId : duplicate.itemId,
      ...(clientId && !value && duplicate.text ? { text: duplicate.text } : {}),
      ...(sources.length ? { attachmentSources: sources } : {}),
      ...(clientId && duplicate.sourceOccurrenceId ? { sourceOccurrenceId: duplicate.sourceOccurrenceId } : {}),
    };
    metadata.userMessages.set(turnId, messages);
    return messages[duplicateIndex];
  } else {
    messages.push(message);
  }
  if (messages.length > 20) metadata.incompleteUserTurnIds.add(turnId);
  metadata.userMessages.set(turnId, messages.slice(-20));
  while (!metadata.fullHistory && metadata.userMessages.size > CODEX_ACTIVITY_TURN_LIMIT) {
    metadata.userMessages.delete(metadata.userMessages.keys().next().value);
    metadata.userProjectionIncomplete = true;
  }
  return message;
}

function codexUserMessageAttachmentSources(entry) {
  if (entry?.type !== "event_msg" || entry.payload?.type !== "user_message") return [];
  const values = [
    ...(Array.isArray(entry.payload.local_images) ? entry.payload.local_images : [])
      .map((value) => ({ type: "path", value: String(value ?? "").trim() })),
    ...(Array.isArray(entry.payload.images) ? entry.payload.images : [])
      .map((value) => {
        const source = String(value ?? "").trim();
        return { type: source.startsWith("data:image/") ? "data" : "path", value: source };
      }),
  ];
  return uniqueCodexUserAttachmentSources(values);
}

function uniqueCodexUserAttachmentSources(values) {
  const known = new Set();
  return values.filter((item) => {
    if (!item.value) return false;
    const key = `${item.type}\0${item.value.toLowerCase()}`;
    if (known.has(key)) return false;
    known.add(key);
    return true;
  });
}

function decodedJsonString(value) {
  try {
    return JSON.parse(`"${String(value ?? "")}"`);
  } catch {
    return "";
  }
}

function viewImagePaths(entry) {
  const payload = entry?.payload ?? {};
  if (
    entry?.type !== "response_item"
    || !["custom_tool_call", "customToolCall"].includes(String(payload.type ?? ""))
    || String(payload.name ?? "") !== "exec"
  ) return [];
  const input = String(payload.input ?? "");
  const paths = [];
  const pattern = /tools\.view_image\s*\(\s*\{[\s\S]{0,2000}?\bpath\s*:\s*("(?:\\.|[^"\\])*")/gu;
  for (const match of input.matchAll(pattern)) {
    try {
      const value = String(JSON.parse(match[1]) ?? "").trim();
      if (value) paths.push(value);
    } catch {
      // Tool input is data, not executable JavaScript.
    }
  }
  return [...new Set(paths)];
}

function viewImageCallIsDisplayed(entry, paths) {
  if (!paths.length) return false;
  const input = String(entry?.payload?.input ?? "");
  const displayed = [...input.matchAll(/(?:^|[^.\w])image\s*\(/gu)].length;
  return displayed >= paths.length;
}

function responseItemImageCount(entry) {
  const payload = entry?.payload ?? {};
  if (entry?.type !== "response_item" || ![
    "custom_tool_call_output",
    "customToolCallOutput",
    "function_call_output",
    "functionCallOutput",
  ].includes(String(payload.type ?? ""))) return 0;
  const blocks = Array.isArray(payload.output)
    ? payload.output
    : Array.isArray(payload.content)
      ? payload.content
      : [];
  return blocks.filter((block) => (
    ["image", "input_image", "output_image"].includes(String(block?.type ?? ""))
      && String(block?.image_url ?? block?.image ?? block?.url ?? "").startsWith("data:image/")
  )).length;
}

function generatedImagePathsFromJsonSample(sample) {
  const paths = [];
  const pattern = /Generated images are saved to[\s\S]*?\sas\s+((?:[A-Za-z]:)?(?:\\\\|\\\/|\/)(?:\\.|[^"\\\r\n])*?\.(?:png|jpe?g|webp|gif|bmp))/giu;
  for (const match of String(sample ?? "").matchAll(pattern)) {
    const decoded = String(decodedJsonString(match[1]) ?? "");
    const hasNestedRootEscaping = /^[A-Za-z]:\\\\/u.test(decoded)
      || decoded.startsWith("\\\\\\\\");
    const value = String(
      hasNestedRootEscaping ? decodedJsonString(decoded) || decoded : decoded,
    ).trim();
    if (value) paths.push(value);
  }
  return [...new Set(paths)];
}

function rememberCodexImagePaths(metadata, turnId, paths, type = "generated-path") {
  if (!turnId || !paths.length) return;
  const current = metadata.generatedImageSources.get(turnId) ?? [];
  const known = new Set(current.map((item) => (
    `${item.type}:${generatedImagePathIdentity(item.value)}`
  )));
  for (const rawValue of paths) {
    const value = String(rawValue ?? "").trim();
    const identity = generatedImagePathIdentity(value);
    if (!value || !identity) continue;
    const key = `${type}:${identity}`;
    if (!known.has(key)) {
      current.push({ type, value });
      known.add(key);
    }
  }
  metadata.generatedImageSources.set(turnId, current.slice(-8));
  while (!metadata.fullHistory && metadata.generatedImageSources.size > CODEX_ACTIVITY_TURN_LIMIT) {
    metadata.generatedImageSources.delete(metadata.generatedImageSources.keys().next().value);
  }
}

function rememberPendingGeneratedImageCall(metadata, turnId, callId) {
  if (!callId || !turnId) return;
  const currentOwner = metadata.pendingGeneratedImageCalls.get(callId);
  const nextOwner = currentOwner === undefined || currentOwner === turnId
    ? turnId
    : AMBIGUOUS_GENERATED_IMAGE_CALL_OWNER;
  metadata.pendingGeneratedImageCalls.delete(callId);
  metadata.pendingGeneratedImageCalls.set(callId, nextOwner);
  while (metadata.pendingGeneratedImageCalls.size > GENERATED_IMAGE_CALL_OWNER_LIMIT) {
    metadata.pendingGeneratedImageCalls.delete(
      metadata.pendingGeneratedImageCalls.keys().next().value,
    );
  }
}

function pendingGeneratedImageCallOwner(metadata, callId) {
  const owner = callId ? metadata.pendingGeneratedImageCalls.get(callId) : null;
  return typeof owner === "string" ? owner : "";
}

function pendingGeneratedImageOwners(calls) {
  const turnIds = new Set();
  let ambiguous = false;
  for (const [, owner] of calls ?? []) {
    if (typeof owner === "string") turnIds.add(owner);
    else if (owner?.state === AMBIGUOUS_GENERATED_IMAGE_CALL_OWNER.state) ambiguous = true;
  }
  return {
    ...(turnIds.size ? { pendingGeneratedImageTurnIds: [...turnIds] } : {}),
    ...(ambiguous ? { ambiguousGeneratedImageOwner: true } : {}),
  };
}

function consumePendingGeneratedImageCall(metadata, callId, turnId) {
  if (!callId || !turnId) return;
  const currentOwner = metadata.pendingGeneratedImageCalls.get(callId);
  if (currentOwner === turnId) {
    metadata.pendingGeneratedImageCalls.delete(callId);
  } else if (currentOwner !== undefined
    && currentOwner?.state !== AMBIGUOUS_GENERATED_IMAGE_CALL_OWNER.state) {
    metadata.pendingGeneratedImageCalls.delete(callId);
    metadata.pendingGeneratedImageCalls.set(callId, AMBIGUOUS_GENERATED_IMAGE_CALL_OWNER);
  }
}

function generatedImageOwnerTurnId(metadata, explicitTurnId, entry) {
  if (explicitTurnId) return explicitTurnId;
  const callId = String(entry?.payload?.call_id ?? "").trim();
  return pendingGeneratedImageCallOwner(metadata, callId);
}

function rememberPendingViewImageCall(metadata, turnId, entry) {
  const callId = String(entry?.payload?.call_id ?? "").trim();
  const paths = viewImagePaths(entry);
  if (!callId || !turnId || !paths.length) return;
  metadata.pendingViewImageCalls.set(callId, {
    turnId,
    paths,
    displayed: viewImageCallIsDisplayed(entry, paths),
  });
  while (metadata.pendingViewImageCalls.size > 32) {
    metadata.pendingViewImageCalls.delete(metadata.pendingViewImageCalls.keys().next().value);
  }
}

function completePendingViewImageCall(metadata, turnId, entry) {
  if (entry?.type !== "response_item" || ![
    "custom_tool_call_output",
    "customToolCallOutput",
    "function_call_output",
    "functionCallOutput",
  ].includes(String(entry?.payload?.type ?? ""))) return;
  const callId = String(entry?.payload?.call_id ?? "").trim();
  if (!callId) return;
  const pending = metadata.pendingViewImageCalls.get(callId);
  if (!pending) return;
  if (responseItemImageCount(entry) > 0) {
    rememberCodexImagePaths(
      metadata,
      turnId || pending.turnId,
      pending.paths,
      pending.displayed ? "display-path" : "view-path",
    );
  }
  metadata.pendingViewImageCalls.delete(callId);
}

function rolloutResponseText(payload) {
  return (Array.isArray(payload?.content) ? payload.content : [])
    .filter((item) => ["output_text", "text"].includes(String(item?.type ?? "").toLowerCase()))
    .map((item) => String(item?.text ?? "").trim())
    .filter(Boolean)
    .join("\n\n");
}

function rolloutReasoningSummary(payload) {
  return (Array.isArray(payload?.summary) ? payload.summary : [])
    .map((item) => String(item?.text ?? item?.summary ?? item ?? "").trim())
    .filter(Boolean)
    .join("\n\n");
}

const MAX_TOOL_COMMAND_CHARS = 4_000;
const MAX_STATIC_TOOL_VALUE_CHARS = 32 * 1_024;

function* toolAstChildren(node) {
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (child?.type) yield child;
    } else if (value?.type) yield value;
  }
}

function isRawToolTemplate(node) {
  return node?.type === "TaggedTemplateExpression" && node.tag.type === "MemberExpression" && !node.tag.computed
    && node.tag.object.type === "Identifier" && node.tag.object.name === "String" && node.tag.property.name === "raw";
}

function rawToolBindingsUntouched(tree) {
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === "Identifier" && ["String", "load"].includes(node.name)) return false;
    if (isRawToolTemplate(node)) pending.push(node.quasi);
    else if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "load") {
      pending.push(...node.arguments);
    } else for (const child of toolAstChildren(node)) pending.push(child);
  }
  return true;
}

function staticToolValue(node, constants, rawPrelude = false) {
  if (!node) return undefined;
  if (node.type === "Literal") return node.value ?? undefined;
  if (node.type === "Identifier") return constants?.get(node.name);
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = staticToolValue(node.left, constants);
    const right = staticToolValue(node.right, constants);
    if (typeof left === "string" && typeof right === "string"
      && left.length + right.length <= MAX_STATIC_TOOL_VALUE_CHARS) return left + right;
  }
  const raw = rawPrelude && isRawToolTemplate(node);
  const template = raw ? node.quasi : node;
  if (template.type !== "TemplateLiteral") return undefined;
  const part = raw ? "raw" : "cooked";
  let text = template.quasis[0].value[part];
  for (const [index, expression] of template.expressions.entries()) {
    const value = staticToolValue(expression, constants);
    if (typeof value !== "string" && typeof value !== "number") return undefined;
    const insertion = String(value);
    const suffix = template.quasis[index + 1].value[part];
    if (text.length + insertion.length + suffix.length > MAX_STATIC_TOOL_VALUE_CHARS) return undefined;
    text += insertion + suffix;
  }
  return text;
}

function execDirectCall(statement) {
  const expression = statement.type === "ExpressionStatement" ? statement.expression
    : statement.type === "VariableDeclaration" && statement.kind === "const" && statement.declarations.length === 1
      && statement.declarations[0].id.type === "Identifier" ? statement.declarations[0].init : null;
  return expression?.type === "AwaitExpression" ? expression.argument : expression;
}

function isExecLoad(node) {
  return node?.type === "CallExpression" && !node.optional
    && node.callee.type === "Identifier" && node.callee.name === "load"
    && node.arguments.length === 1 && node.arguments[0].type === "Literal"
    && typeof node.arguments[0].value === "string";
}

function isStoredExecValue(node, loaded) {
  if (node.type === "Identifier") return loaded.has(node.name);
  return node.type === "MemberExpression" && !node.computed && !node.optional
    && isStoredExecValue(node.object, loaded);
}

function isExecReport(statement) {
  const call = statement.type === "ExpressionStatement" ? statement.expression : null;
  return call?.type === "CallExpression" && !call.optional && call.callee.type === "Identifier"
    && call.callee.name === "text"
    && call.arguments.every(argument => {
      let value = argument;
      while (value.type === "MemberExpression" && !value.computed && !value.optional) value = value.object;
      return value.type === "Identifier" || value.type === "Literal";
    });
}

function staticExecToolArguments(input, tool) {
  let tree;
  try { tree = parseJavaScript(input, { ecmaVersion: "latest", sourceType: "module",
    allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true }); } catch { return null; }
  const constants = new Map();
  const loaded = new Set();
  const unknownArgument = Symbol("unknown argument");
  const builtinBindings = rawToolBindingsUntouched(tree);
  let position = 0;
  for (; position < tree.body.length; position++) {
    const statement = tree.body[position];
    const expression = execDirectCall(statement);
    if (statement.type !== "VariableDeclaration"
      || (expression?.type === "CallExpression" && !isExecLoad(expression))) break;
    if (statement.kind !== "const") return null;
    for (const { id, init } of statement.declarations) {
      if (id.type !== "Identifier" || id.name === "tools") return null;
      const value = staticToolValue(init, constants, builtinBindings);
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        constants.set(id.name, value);
      } else if (builtinBindings && isExecLoad(init)) loaded.add(id.name);
      else return null;
    }
  }
  // Recognize a single straight-line call after immutable setup. A generic AST
  // search cannot tell which branch ran or which alias received the arguments.
  if (position === tree.body.length || !tree.body.slice(position + 1).every(isExecReport)) return null;
  const call = execDirectCall(tree.body[position]);
  const target = call?.type === "CallExpression" && call.callee;
  if (target?.type !== "MemberExpression" || call.optional || target.optional
    || target.object.type !== "Identifier" || target.object.name !== "tools"
    || (target.computed ? target.property.value : target.property.name) !== tool
    || call.arguments.length !== 1 || call.arguments[0].type !== "ObjectExpression") return null;
  const result = Object.create(null);
  for (const property of call.arguments[0].properties) {
    if (property.type !== "Property" || property.computed || property.kind !== "init") return null;
    const key = property.key.name ?? property.key.value;
    if (key === "__proto__" || Object.hasOwn(result, key)) return null;
    const value = staticToolValue(property.value, constants);
    if (value === undefined && !isStoredExecValue(property.value, loaded)) return null;
    // An unknown value must not fall through to a differently named argument.
    result[key] = value ?? unknownArgument;
  }
  return result;
}

function rolloutToolDetails(tool, input, wrapped = false) {
  const name = tool.split("/").at(-1).toLowerCase().replace(/^mcp_+agent_hub_+/u, "");
  const command = ["exec_command", "shell_command", "bash", "shell"].includes(name);
  const readablePath = ["read", "read_file"].includes(name);
  const task = ["hub_task_get", "hub_task_status_update", "hub_task_operation_get"].includes(name);
  const messageSearch = name === "hub_messages_search";
  if (!command && !readablePath && !task && !messageSearch) return {};
  let value;
  if (wrapped) value = staticExecToolArguments(input, tool);
  else {
    try { value = JSON.parse(input); } catch { return {}; }
  }
  if (!value || typeof value !== "object") return {};
  if (command) {
    const source = value.cmd ?? value.command;
    return typeof source === "string" ? { toolCommand: source.slice(0, MAX_TOOL_COMMAND_CHARS) } : {};
  }
  if (readablePath) {
    const source = value.path ?? value.filePath ?? value.file_path;
    return typeof source === "string" && source ? { toolParameters: source.slice(0, 2_000) } : {};
  }
  if (messageSearch) {
    const filters = [];
    if (["terms", "phrase", "regex"].includes(value.mode)) filters.push("mode = " + value.mode);
    if (["user", "agent"].includes(value.role)) filters.push("role = " + value.role);
    for (const key of ["limit", "offset"]) {
      if (Number.isSafeInteger(value[key]) && value[key] >= 0) filters.push(key + " = " + value[key]);
    }
    return filters.length ? { toolParameters: filters.join("\n") } : {};
  }
  const fields = ["task_id", "operation_request_id", "status"]
    .filter(key => typeof value[key] === "string" && /^[\w.-]{1,150}$/u.test(value[key]))
    .map(key => key + " = " + value[key]);
  return fields.length ? { toolParameters: fields.join("\n") } : {};
}

function rolloutToolActivity(entry) {
  const payload = entry?.payload ?? {};
  const payloadType = String(payload.type ?? "");
  if (!payloadType.endsWith("_call") || payloadType.endsWith("_call_output")) return null;
  const input = String(payload.input ?? payload.arguments ?? "");
  const nestedTool = /\btools\.([A-Za-z0-9_]+)/u.exec(input)?.[1] ?? "";
  const declaredTool = String(payload.name ?? payload.tool ?? payloadType).trim();
  // Attachment recovery reads these activities as evidence of pending images.
  const quotedImageTool = nestedTool === "image_gen__imagegen" && !imageGenerationCallId(entry);
  const tool = ((quotedImageTool ? "" : nestedTool) || declaredTool).slice(0, 200);
  const type = tool === "shell_command" ? "command" : tool === "apply_patch" ? "file" : "tool";
  const nativeStatus = String(payload.status ?? "").toLowerCase();
  const completed = !["in_progress", "running", "started"].includes(nativeStatus);
  const failed = nativeStatus === "failed" || nativeStatus === "error" || Boolean(payload.error);
  const labels = {
    command: completed ? "Команда выполнена" : "Выполняется команда",
    file: completed ? "Файлы изменены" : "Изменяются файлы",
    tool: completed ? "Инструмент завершён" : "Используется инструмент",
  };
  const id = boundedTraceId(payload.id ?? payload.call_id ?? `${payloadType}:${tool}`);
  const sourceItemId = normalizedResponseAnnotationItemId(payload.id);
  return {
    id: `item:${id}`,
    ...(sourceItemId ? { sourceItemId } : {}),
    type,
    label: labels[type],
    detail: tool,
    toolName: tool,
    status: failed ? "failed" : completed ? "completed" : "running",
    time: entry.timestamp ?? null,
  };
}

export function codexTraceActivityDetails(entry, activityId) {
  const { type, payload } = entry ?? {};
  if (type === "event_msg" && payload?.type === "item_completed") {
    const item = payload.item;
    if (!item?.id || activityId !== "item:" + item.id) return null;
    if (["CommandExecution", "commandExecution"].includes(item.type) && typeof item.command === "string") {
      return { toolCommand: item.command.slice(0, MAX_TOOL_COMMAND_CHARS) };
    }
    if (["McpToolCall", "mcpToolCall", "DynamicToolCall", "dynamicToolCall"].includes(item.type) && item.tool) {
      const args = typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {});
      const failure = typeof item.error === "string" ? item.error : item.error?.message;
      return { ...rolloutToolDetails(String(item.tool), args),
        ...(typeof failure === "string" ? { failure } : {}) };
    }
    return null;
  }
  if (type !== "response_item") return null;
  const activity = rolloutToolActivity(entry);
  if (activity?.id !== activityId) return null;
  return rolloutToolDetails(activity.toolName, String(payload.input ?? payload.arguments ?? ""), payload.name === "exec");
}

function codexActivityGroupIndex(metadata, turnId, groups) {
  const cached = metadata.activityGroupIndexes.get(turnId);
  if (cached?.groups === groups) return cached;
  const index = {
    groups,
    byId: new Map(groups.map((group) => [group.id, group])),
    activitiesByGroup: new WeakMap(),
  };
  metadata.activityGroupIndexes.set(turnId, index);
  return index;
}

function codexActivityIndex(index, group) {
  const cached = index.activitiesByGroup.get(group);
  if (cached) return cached;
  const activities = new Map((group.activities ?? []).map((activity, position) => [activity.id, position]));
  index.activitiesByGroup.set(group, activities);
  return activities;
}

export function codexTraceEntry(entry, sequence = 0) {
  const completed = entry?.type === "event_msg" && entry.payload?.type === "item_completed"
    ? entry.payload.item : null;
  const asyncDelivery = completed?.type === "AgentMessage" && completed.delivery === "async";
  if (entry?.type !== "response_item" && !asyncDelivery) return null;
  const payload = asyncDelivery ? completed : entry.payload ?? {};
  const agentMessage = asyncDelivery || (payload.type === "message" && payload.role === "assistant");
  const phase = agentMessage ? codexAgentMessagePhase(payload) : "";
  const reasoning = agentMessage
    && ["analysis", "commentary", "reasoning", "partial_answer"].includes(phase)
    ? rolloutResponseText(payload)
    : payload.type === "reasoning"
      ? rolloutReasoningSummary(payload)
      : "";
  const activity = reasoning ? null : rolloutToolActivity(entry);
  if (!reasoning && !activity) return null;
  return reasoning ? {
    id: `${phase === "partial_answer" ? phase : agentMessage ? "commentary" : "reasoning"}:${boundedTraceId(payload.id ?? sequence)}`,
    ...(agentMessage && ["commentary", "partial_answer"].includes(phase) ? { phase } : {}),
    ...(normalizedResponseAnnotationItemId(payload.id) ? { sourceItemId: normalizedResponseAnnotationItemId(payload.id) } : {}),
    reasoning, activities: [],
  } : { id: `activity:${activity.id}`, reasoning: "", activities: [activity] };
}

function rememberCodexTraceEntry(metadata, turnId, entry) {
  if (!turnId) return;
  const sequence = metadata.activityGroupSequenceByTurnId.get(turnId) ?? 0;
  const projected = codexTraceEntry(entry, sequence);
  if (!projected) return;
  const reasoning = projected.reasoning;
  const activity = projected.activities[0];
  if (!reasoning && !activity) return;
  let groups = metadata.activityGroups.get(turnId) ?? [];
  if (metadata.sharedActivityGroups?.has(turnId)) {
    groups = groups.slice();
    metadata.activityGroups.set(turnId, groups);
    metadata.sharedActivityGroups.delete(turnId);
  }
  const index = codexActivityGroupIndex(metadata, turnId, groups);
  const mutableGroup = (group) => {
    if (!metadata.sharedTraceGroups?.has(group)) return group;
    const copy = { ...group, activities: [...group.activities] };
    groups[groups.indexOf(group)] = copy;
    index.byId.set(copy.id, copy);
    return copy;
  };
  if (reasoning) {
    metadata.activityGroupSequenceByTurnId.set(turnId, sequence + 1);
    const id = projected.id;
    const current = index.byId.get(id);
    if (current) {
      const group = mutableGroup(current);
      group.reasoning = reasoning;
      if (projected.sourceItemId) group.sourceItemId = projected.sourceItemId;
      if (projected.phase) group.phase = projected.phase;
    }
    else {
      const group = { ...projected, activities: [] };
      const target = responseAnnotationTargetForMessages(metadata.userMessages.get(turnId));
      if (target) group.responseAnnotationTarget = target;
      const predecessor = latestTurnExchangeUser(metadata.userMessages.get(turnId));
      if (predecessor) group.exchangeAfterUser = predecessor;
      groups.push(group);
      index.byId.set(id, group);
    }
  } else {
    if (!groups.length) {
      const group = { id: `activity:${activity.id}`, reasoning: "", activities: [] };
      groups.push(group);
      index.byId.set(group.id, group);
    }
    const current = mutableGroup(groups.at(-1));
    const activities = codexActivityIndex(index, current);
    const existing = activities.get(activity.id) ?? -1;
    if (existing >= 0) current.activities[existing] = { ...current.activities[existing], ...activity };
    else {
      activities.set(activity.id, current.activities.length);
      const predecessor = latestTurnExchangeUser(metadata.userMessages.get(turnId));
      current.activities.push(predecessor ? { ...activity, exchangeAfterUser: predecessor } : activity);
      if (current.activities.length > CODEX_TRACE_ACTIVITIES_PER_GROUP_LIMIT) {
        current.activities.shift();
        current.omittedActivities = (current.omittedActivities ?? 0) + 1;
        index.activitiesByGroup.delete(current);
      }
    }
    let totalActivities = groups.reduce((count, group) => count + group.activities.length, 0);
    while (totalActivities > CODEX_TRACE_ACTIVITIES_PER_TURN_LIMIT) {
      const oldest = mutableGroup(groups.find((group) => group.activities.length));
      oldest.activities.shift();
      oldest.omittedActivities = (oldest.omittedActivities ?? 0) + 1;
      index.activitiesByGroup.delete(oldest);
      totalActivities -= 1;
    }
  }
  while (groups.length > CODEX_TRACE_GROUP_LIMIT || (groups.length > 1
    && groups.reduce((count, group) => count + group.reasoning.length, 0) > CODEX_TRACE_REASONING_TOTAL_CHARS)) {
    const removed = groups.shift();
    if (index.byId.get(removed.id) === removed) index.byId.delete(removed.id);
    const first = mutableGroup(groups[0]);
    first.omittedGroupsBefore = (removed.omittedGroupsBefore ?? 0) + 1;
  }
  if (groups.length) metadata.activityGroups.set(turnId, groups);
  while (!metadata.fullHistory && metadata.activityGroups.size > CODEX_ACTIVITY_TURN_LIMIT) {
    const oldestTurnId = metadata.activityGroups.keys().next().value;
    metadata.activityGroups.delete(oldestTurnId);
    metadata.activityGroupIndexes.delete(oldestTurnId);
    metadata.activityGroupSequenceByTurnId.delete(oldestTurnId);
  }
}

function observeOversizedCodexLine(metadata, { head = "", tail = "" } = {}) {
  const sample = `${head}\n${tail}`;
  if (/"type"\s*:\s*"event_msg"/u.test(head)
    && /"type"\s*:\s*"item_completed"/u.test(head)
    && /"item"\s*:\s*\{\s*"type"\s*:\s*"Extension"/u.test(head)
    && /"kind"\s*:\s*"image_gen\.generation"/u.test(head)
    && /"status"\s*:\s*"completed"/u.test(head)
    && /"failure"\s*:\s*null/u.test(sample)) {
    const turnId = decodedJsonString(/"turn_id"\s*:\s*"((?:\\.|[^"\\])*)"/u.exec(head)?.[1]);
    const savedPath = decodedJsonString(/"savedPath"\s*:\s*"((?:\\.|[^"\\])*)"/u.exec(sample)?.[1]);
    if (turnId && savedPath) rememberCodexImagePaths(metadata, turnId, [savedPath]);
  }
  if (/"type"\s*:\s*"image_generation_end"/u.test(sample)) {
    const pathMatch = /"saved_path"\s*:\s*"((?:\\.|[^"\\])*)"/u.exec(sample);
    const savedPath = decodedJsonString(pathMatch?.[1]);
    const turnMatch = /"turn_id"\s*:\s*"([^"\\]+)"/u.exec(sample);
    const callId = decodedJsonString(
      /"call_id"\s*:\s*"((?:\\.|[^"\\])*)"/u.exec(sample)?.[1],
    );
    const explicitTurnId = String(turnMatch?.[1] ?? "").trim();
    const turnId = explicitTurnId
      || pendingGeneratedImageCallOwner(metadata, callId);
    if (savedPath && turnId) {
      rememberCodexImagePaths(metadata, turnId, [savedPath]);
      consumePendingGeneratedImageCall(metadata, callId, turnId);
    }
  }
  if (
    /"type"\s*:\s*"(?:custom_tool_call_output|customToolCallOutput|function_call_output|functionCallOutput)"/u.test(sample)
    && /Generated images are saved to/u.test(sample)
  ) {
    const explicitTurnId = decodedJsonString(
      /"turn_id"\s*:\s*"((?:\\.|[^"\\])*)"/u.exec(sample)?.[1],
    );
    const callId = decodedJsonString(
      /"call_id"\s*:\s*"((?:\\.|[^"\\])*)"/u.exec(sample)?.[1],
    );
    const turnId = explicitTurnId
      || pendingGeneratedImageCallOwner(metadata, callId);
    const paths = generatedImagePathsFromJsonSample(sample);
    if (turnId && paths.length && !metadata.commandOnlyCalls.has(callId)) {
      rememberCodexImagePaths(metadata, turnId, paths);
      consumePendingGeneratedImageCall(metadata, callId, turnId);
    }
  }
  if (
    /"type"\s*:\s*"(?:custom_tool_call_output|customToolCallOutput|function_call_output|functionCallOutput)"/u.test(sample)
    && /"type"\s*:\s*"(?:input_image|output_image|image)"/u.test(sample)
  ) {
    const callId = decodedJsonString(/"call_id"\s*:\s*"((?:\\.|[^"\\])*)"/u.exec(sample)?.[1]);
    const pending = metadata.pendingViewImageCalls.get(callId);
    if (pending) {
      const turnId = decodedJsonString(/"turn_id"\s*:\s*"((?:\\.|[^"\\])*)"/u.exec(sample)?.[1])
        || pending.turnId;
      rememberCodexImagePaths(
        metadata,
        turnId,
        pending.paths,
        pending.displayed ? "display-path" : "view-path",
      );
      metadata.pendingViewImageCalls.delete(callId);
    }
  }
}

function rememberPendingCodexUserMessage(
  metadata,
  entry,
  provisionalTurnId = "",
  sourceOccurrenceId = "",
) {
  const text = String(entry?.payload?.message ?? "");
  const value = displayUserPrompt(text);
  if (!value) return;
  const clientUserMessageId = String(entry?.payload?.client_id ?? "").trim();
  if (metadata.requireSourceProvenance === true
    && !clientUserMessageId
    && !String(sourceOccurrenceId).trim()) return;
  metadata.pendingUserMessages.push({
    clientUserMessageId,
    sourceOccurrenceId,
    text,
    attachmentSources: codexUserMessageAttachmentSources(entry),
    provisionalTurnId,
  });
  if (metadata.pendingUserMessages.length > 20) metadata.userProjectionIncomplete = true;
  metadata.pendingUserMessages = metadata.pendingUserMessages.slice(-20);
}

function assignPendingCodexUserMessages(metadata, turnId) {
  if (!turnId || !metadata.pendingUserMessages.length) return;
  for (const message of metadata.pendingUserMessages) {
    const previousTurnId = String(message.provisionalTurnId ?? "");
    if (previousTurnId === turnId) continue;
    if (previousTurnId && previousTurnId !== turnId) {
      const previousMessages = (metadata.userMessages.get(previousTurnId) ?? [])
        .filter((item) => (
          !message.clientUserMessageId
          || item.clientUserMessageId !== message.clientUserMessageId
        ));
      if (previousMessages.length) metadata.userMessages.set(previousTurnId, previousMessages);
      else metadata.userMessages.delete(previousTurnId);
      if (!previousMessages.some((item) => item.clientUserMessageId)) {
        metadata.vscodeTurnIds.delete(previousTurnId);
      }
    }
    rememberCodexUserMessage(metadata, turnId, message);
    if (message.clientUserMessageId) metadata.vscodeTurnIds.add(turnId);
  }
  metadata.pendingUserMessages = [];
}

function observeCodexGeneratedImageEntry(metadata, entry) {
  const turnId = codexEntryTurnId(entry);
  const imageCallId = imageGenerationCallId(entry);
  rememberCodexCommandOnlyCall(metadata.commandOnlyCalls, entry, imageCallId);
  rememberPendingGeneratedImageCall(metadata, turnId, imageCallId);
  const generatedImageTurnId = generatedImageOwnerTurnId(metadata, turnId, entry);
  if (!generatedImageTurnId) return;
  const paths = generatedImageOutputPaths(entry, metadata.commandOnlyCalls);
  if (!paths.length) return;
  rememberCodexImagePaths(metadata, generatedImageTurnId, paths);
  const callId = String(entry?.payload?.call_id ?? "").trim();
  consumePendingGeneratedImageCall(metadata, callId, generatedImageTurnId);
}

function observeCodexEntry(
  activeTurnIds,
  lastSeenAtByTurnId,
  metadata,
  entry,
  sourceOccurrenceId = "",
  rolloutRecord = null,
) {
  if (entry?.type === "session_meta") {
    metadata.parentThreadId = codexParentThreadId(entry.payload);
  }
  if (entry?.type === "event_msg" && entry.payload?.type === "thread_settings_applied") {
    metadata.model = String(entry.payload?.thread_settings?.model ?? "").trim();
    metadata.reasoningEffort = String(
      entry.payload?.thread_settings?.reasoning_effort ?? "",
    ).trim();
  }
  const lifecycle = entry?.type === "event_msg"
    && ["task_started", "task_complete", "turn_aborted"].includes(entry.payload?.type);
  const turnId = codexEntryTurnId(entry) || (lifecycle ? LEGACY_TURN_ID : "");
  const terminalLifecycle = entry?.type === "event_msg"
    && ["task_complete", "turn_aborted"].includes(entry.payload?.type);
  if (lifecycle && turnId && turnId !== LEGACY_TURN_ID) {
    if (terminalLifecycle) metadata.terminatedTurnIds?.add(turnId);
    else metadata.terminatedTurnIds?.delete(turnId);
  }
  if (
    metadata.inferActiveTurns === true
    && turnId
    && turnId !== LEGACY_TURN_ID
    && !terminalLifecycle
    // Codex flushes trailing item_completed records for tools that were still
    // running when the turn ended. Inference must not resurrect a turn whose
    // own terminal lifecycle event was already read in this pass.
    && !metadata.terminatedTurnIds?.has(turnId)
  ) {
    activeTurnIds.add(turnId);
  }
  const isUserResponse = entry?.type === "response_item" && entry.payload?.type === "message"
    && entry.payload?.role === "user";
  const completedUserMessage = codexCompletedUserMessage(entry);
  const completedSourceOccurrenceId = bindCompletedCodexUserProjection(
    metadata,
    entry,
    turnId,
    completedUserMessage,
    isUserResponse,
  );
  const isUserMessage = (entry?.type === "event_msg" && entry.payload?.type === "user_message")
    || completedUserMessage !== null;
  if (
    metadata.pendingUserMessages.length
    && isUserMessage
    && activeTurnIds.size === 1
    && metadata.pendingUserMessages.every((message) => message.provisionalTurnId)
  ) {
    // A second VSC submission cannot retroactively turn an earlier steer into
    // the prompt of a future concurrent turn. Finalize the earlier provisional
    // assignment and keep only the newest submission eligible for reassignment.
    assignPendingCodexUserMessages(metadata, [...activeTurnIds][0]);
  }
  if (metadata.pendingUserMessages.length && !isUserMessage) {
    const pendingTurnId = turnId
      || (activeTurnIds.size === 1 ? [...activeTurnIds][0] : "");
    if (pendingTurnId) assignPendingCodexUserMessages(metadata, pendingTurnId);
  }
  if ((entry?.type === "turn_context" || entry?.type === "response_item" || lifecycle) && turnId) {
    metadata.latestTurnId = turnId;
  }
  rememberCodexTraceEntry(metadata, turnId, entry);
  const responseItemMessage = codexResponseItemMessage(entry, "assistant");
  if (turnId && responseItemMessage) {
    // response_item duplicates the neighbouring unscoped agent_message, but it
    // carries the real turn_id. It is therefore the authoritative source when
    // VS Code has concurrent turns in one thread.
    rememberCodexTurnMessage(metadata, turnId, responseItemMessage, entry.payload, rolloutRecord);
  }
  observeCodexGeneratedImageEntry(metadata, entry);
  if (turnId) rememberPendingViewImageCall(metadata, turnId, entry);
  completePendingViewImageCall(metadata, turnId, entry);
  const responseItemUserContent = isUserResponse ? entry.payload?.content ?? [] : [];
  const responseItemHasImage = responseItemUserContent.some((item) => (
    ["image", "input_image", "localImage"].includes(item?.type)
  ));
  const responseItemUserMessage = codexResponseItemMessage(entry, "user");
  const sourceProven = Boolean(sourceOccurrenceId) || metadata.requireSourceProvenance !== true;
  if (turnId && (responseItemUserMessage || responseItemHasImage) && sourceProven) {
    const projected = rememberCodexUserMessage(metadata, turnId, {
      itemId: entry.payload?.id,
      sourceOccurrenceId,
      text: responseItemUserMessage || "Изображение",
    });
    const ordinal = codexRolloutOrdinal(entry);
    if (!metadata.pendingUserResponseProjection && projected?.role === "user" && ordinal !== null) {
      metadata.pendingUserResponseProjection = {
        turnId,
        ordinal,
        threadId: String(entry.payload?.thread_id ?? "").trim(),
        declaredClientId: String(entry.payload?.client_id ?? "").trim(),
        itemId: String(projected.itemId ?? "").trim(),
        sourceOccurrenceId: String(projected.sourceOccurrenceId ?? "").trim(),
      };
    }
  }
  if (entry?.type === "event_msg" && entry.payload?.type === "agent_message") {
    const messageTurnId = turnId || (activeTurnIds.size === 1 ? [...activeTurnIds][0] : "");
    const providerMessage = entry.payload?.phase === "partial_answer" ? "" : String(entry.payload?.message ?? "");
    const visibleMessage = visibleCodexAssistantText(providerMessage).trim();
    if (messageTurnId && visibleMessage) {
      rememberCodexTurnMessage(metadata, messageTurnId, providerMessage);
    } else if (visibleMessage) {
      metadata.unscopedLatestMessage = visibleMessage.slice(-CODEX_AGENT_MESSAGE_CHARS);
    }
  }
  if (entry?.type === "event_msg" && entry.payload?.type === "task_complete" && turnId) {
    const projection = bindResponseAnnotationTarget(codexAssistantResponseProjection(entry.payload?.last_agent_message),
      responseAnnotationTargetForMessages(metadata.userMessages.get(turnId)));
    const message = projection.text.replace(/\r\n?/gu, "\n").trim();
    if (typeof entry.payload?.last_agent_message === "string") {
      // An explicit new final owns both its text and an empty reference map.
      // An absent final field does not revoke an already observed mapping.
      if (projection.responseAnnotationReferences.length) {
        metadata.responseAnnotationReferences.set(turnId, projection.responseAnnotationReferences);
      } else metadata.responseAnnotationReferences.delete(turnId);
    }
    if (message) {
      metadata.finalMessages.set(turnId, message);
      while (!metadata.fullHistory && metadata.finalMessages.size > CODEX_ACTIVITY_TURN_LIMIT) {
        const removable = [...metadata.finalMessages.keys()]
          .find((candidate) => candidate !== metadata.requestedTerminalTurnId);
        metadata.finalMessages.delete(removable ?? metadata.finalMessages.keys().next().value);
      }
    }
  }
  if (isUserMessage) {
    const attachmentSources = completedUserMessage
      ? completedUserMessage.attachmentSources
      : codexUserMessageAttachmentSources(entry);
    const messageTurnId = turnId;
    if (messageTurnId) {
      const clientId = completedUserMessage?.clientUserMessageId
        ?? String(entry.payload?.client_id ?? "").trim();
      if (clientId || sourceProven) {
        rememberCodexUserMessage(metadata, messageTurnId, {
          clientUserMessageId: clientId,
          sourceOccurrenceId: completedSourceOccurrenceId || sourceOccurrenceId,
          text: completedUserMessage?.text ?? entry.payload?.message,
          attachmentSources,
        });
      }
      if (clientId) metadata.vscodeTurnIds.add(messageTurnId);
      else metadata.vscodeTurnIds.delete(messageTurnId);
    } else {
      // Codex writes the initial VSC user_message immediately before
      // task_started and does not include turn_id in that event. Keep it
      // pending until the next event identifies whether this is a new
      // concurrent turn or steering for the sole active turn.
      const provisionalTurnId = activeTurnIds.size === 1 ? [...activeTurnIds][0] : "";
      const clientId = String(entry.payload?.client_id ?? "").trim();
      if (provisionalTurnId && (clientId || sourceProven)) {
        rememberCodexUserMessage(metadata, provisionalTurnId, {
          clientUserMessageId: clientId,
          sourceOccurrenceId,
          text: entry.payload?.message,
          attachmentSources,
        });
        if (clientId) metadata.vscodeTurnIds.add(provisionalTurnId);
      }
      rememberPendingCodexUserMessage(metadata, entry, provisionalTurnId, sourceOccurrenceId);
    }
  }
  const timestamp = Date.parse(entry?.timestamp);
  if (
    entry?.type === "event_msg"
    && entry.payload?.type === "task_started"
    && turnId
    && turnId !== LEGACY_TURN_ID
    && Number.isFinite(timestamp)
  ) {
    metadata.startedAtMsByTurnId.set(turnId, timestamp);
  }
  if (turnId && Number.isFinite(timestamp)) lastSeenAtByTurnId.set(turnId, timestamp);
  rememberCodexTerminalLifecycle(metadata, entry);
  applyCodexLifecycleEntry(activeTurnIds, entry);
}

function codexActivity(
  activeTurnIds,
  lastSeenAtByTurnId = new Map(),
  {
    nowMs = null,
    freshnessMs = null,
    vscodeTurnIds = new Set(),
    startedAtMsByTurnId = new Map(),
  } = {},
) {
  const useFreshness = Number.isFinite(nowMs) && Number.isFinite(freshnessMs);
  const activeIds = [...activeTurnIds].filter((turnId) => {
    if (!useFreshness) return true;
    const lastSeenAt = lastSeenAtByTurnId.get(turnId);
    if (turnId === LEGACY_TURN_ID && !Number.isFinite(lastSeenAt)) return true;
    return Number.isFinite(lastSeenAt) && nowMs - lastSeenAt <= freshnessMs;
  }).sort((left, right) => (
    Number(lastSeenAtByTurnId.get(left) ?? 0) - Number(lastSeenAtByTurnId.get(right) ?? 0)
  ));
  return {
    running: activeIds.length > 0,
    activeTurnIds: activeIds.filter((turnId) => turnId !== LEGACY_TURN_ID),
    activeVscodeTurnIds: activeIds.filter((turnId) => vscodeTurnIds.has(turnId)),
    activityAtMsByTurnId: Object.fromEntries(activeIds
      .filter((turnId) => turnId !== LEGACY_TURN_ID && Number.isFinite(lastSeenAtByTurnId.get(turnId)))
      .map((turnId) => [turnId, lastSeenAtByTurnId.get(turnId)])),
    startedAtMsByTurnId: Object.fromEntries(activeIds
      .filter((turnId) => turnId !== LEGACY_TURN_ID && Number.isFinite(startedAtMsByTurnId.get(turnId)))
      .map((turnId) => [turnId, startedAtMsByTurnId.get(turnId)])),
  };
}

function codexCompletedAtMsByTurnId(finalMessages, lastSeenAtByTurnId) {
  const messages = finalMessages instanceof Map
    ? finalMessages
    : new Map(Object.entries(finalMessages ?? {}));
  const timestamps = lastSeenAtByTurnId instanceof Map
    ? lastSeenAtByTurnId
    : new Map(lastSeenAtByTurnId ?? []);
  return Object.fromEntries([...messages.keys()]
    .filter((turnId) => Number.isFinite(timestamps.get(turnId)))
    .map((turnId) => [turnId, timestamps.get(turnId)]));
}


function withoutStalePromptlessTurns(activity, userMessages, latestMessages, nowMs) {
  const messages = userMessages instanceof Map ? userMessages : new Map();
  const agentMessages = latestMessages instanceof Map ? latestMessages : new Map();
  const ignoredTurnIds = (activity.activeTurnIds ?? []).filter((turnId) => {
    if ((messages.get(turnId) ?? []).length > 0) return false;
    if (String(agentMessages.get(turnId) ?? "").trim()) return false;
    const startedAtMs = Number(activity.startedAtMsByTurnId?.[turnId]);
    const activityAtMs = Number(activity.activityAtMsByTurnId?.[turnId]);
    return Number.isFinite(startedAtMs)
      && Number.isFinite(nowMs)
      && nowMs - startedAtMs >= CODEX_PROMPTLESS_TURN_GRACE_MS
      && (!Number.isFinite(activityAtMs)
        || nowMs - activityAtMs >= CODEX_PROMPTLESS_TURN_GRACE_MS);
  });
  if (!ignoredTurnIds.length) return { ...activity, internalTurnIds: [] };
  const ignored = new Set(ignoredTurnIds);
  const activeTurnIds = (activity.activeTurnIds ?? []).filter((turnId) => !ignored.has(turnId));
  return {
    ...activity,
    running: activeTurnIds.length > 0,
    activeTurnIds,
    activeVscodeTurnIds: (activity.activeVscodeTurnIds ?? [])
      .filter((turnId) => !ignored.has(turnId)),
    internalTurnIds: ignoredTurnIds,
  };
}

export function parseCodexRolloutActivity(text, options = {}) {
  const activeTurnIds = new Set();
  const lastSeenAtByTurnId = new Map();
  const metadata = {
    latestTurnId: "",
    parentThreadId: "",
    vscodeTurnIds: new Set(),
    model: "",
    reasoningEffort: "",
    latestMessages: new Map(),
    latestAgentMessages: new Map(),
    finalMessages: new Map(),
    terminalStatusesByTurnId: new Map(),
    terminalFailuresByTurnId: new Map(),
    responseAnnotationReferences: new Map(),
    userMessages: new Map(),
    generatedImageSources: new Map(),
    activityGroups: new Map(),
    activityGroupIndexes: new Map(),
    activityGroupSequenceByTurnId: new Map(),
    pendingViewImageCalls: new Map(),
    pendingGeneratedImageCalls: new Map(),
    commandOnlyCalls: new Set(),
    pendingUserMessages: [],
    pendingUserResponseProjection: null,
    unscopedLatestMessage: "",
    startedAtMsByTurnId: new Map(),
    incompleteUserTurnIds: new Set(),
    userProjectionIncomplete: false,
  };
  const source = String(text);
  const sourceGeneration = String(options.sourceObservationGeneration ?? "").trim();
  const recordOccurrenceCounts = new Map();
  const lines = source.split("\n");
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.replace(/\r$/, "");
    if (line) {
      try {
        const entry = JSON.parse(line);
        const occurrence = rolloutRecordOccurrence(entry, recordOccurrenceCounts);
        observeCodexEntry(
          activeTurnIds,
          lastSeenAtByTurnId,
          metadata,
          entry,
          rolloutSourceOccurrenceId(
            sourceGeneration,
            occurrence.fingerprint,
            occurrence.occurrenceIndex,
          ),
          { generation: sourceGeneration, unit: "record", position: index },
        );
      } catch {
        metadata.pendingUserResponseProjection = null;
        metadata.userProjectionIncomplete = true;
      }
    }
  }
  const snapshotAuthority = codexUserSnapshotAuthority(metadata, { sourceComplete: true });
  return ({
    ...snapshotAuthority,
    ...codexActivity(activeTurnIds, lastSeenAtByTurnId, {
      ...options,
      vscodeTurnIds: metadata.vscodeTurnIds,
      startedAtMsByTurnId: metadata.startedAtMsByTurnId,
    }),
    model: metadata.model || null,
    reasoningEffort: metadata.reasoningEffort || null,
    latestTurnId: metadata.latestTurnId || null,
    ...(metadata.parentThreadId ? { parentThreadId: metadata.parentThreadId } : {}),
    latestMessages: Object.fromEntries(metadata.latestMessages),
    ...(metadata.latestAgentMessages.size
      ? { latestAgentMessages: Object.fromEntries(metadata.latestAgentMessages) } : {}),
    finalMessages: Object.fromEntries(metadata.finalMessages),
    terminalStatusesByTurnId: Object.fromEntries(metadata.terminalStatusesByTurnId),
    terminalFailuresByTurnId: Object.fromEntries(metadata.terminalFailuresByTurnId),
    ...(metadata.responseAnnotationReferences.size
      ? { responseAnnotationReferences: Object.fromEntries(metadata.responseAnnotationReferences) }
      : {}),
    completedAtMsByTurnId: codexCompletedAtMsByTurnId(metadata.finalMessages, lastSeenAtByTurnId),
    userMessages: Object.fromEntries(metadata.userMessages),
    ...pendingGeneratedImageOwners(metadata.pendingGeneratedImageCalls),
    ...(metadata.generatedImageSources.size
      ? { generatedImageSources: Object.fromEntries(metadata.generatedImageSources) }
      : {}),
    ...(metadata.activityGroups.size
      ? { activityGroups: Object.fromEntries(metadata.activityGroups) }
      : {}),
    unscopedLatestMessage: metadata.unscopedLatestMessage || null,
  });
}

export function parseCodexRolloutRunning(text) {
  return parseCodexRolloutActivity(text).running;
}

function completedCodexFinalItem(entry) {
  const payload = entry?.type === "event_msg" ? entry.payload : null;
  const item = payload?.type === "item_completed" ? payload.item : null;
  return item?.type === "AgentMessage" && codexAgentMessagePhase(item) === "final_answer" ? item : null;
}

function isEmptyCodexTextItem(content, type) {
  return Array.isArray(content) && content.length > 0
    && content.every((part) => part?.type === type && part.text === "");
}

function codexRecordMayGenerateAttachments(entry) {
  const payload = entry?.payload;
  if (entry?.type === "turn_context" || entry?.type === "token_usage_record") return false;
  if (entry?.type === "event_msg") {
    if (["token_count", "thread_settings_applied"].includes(payload?.type)) return false;
    return payload?.type !== "item_completed"
      || !["UserMessage", "AgentMessage", "Reasoning", "Plan"].includes(payload.item?.type);
  }
  if (entry?.type !== "response_item") return true;
  if (payload?.type === "reasoning") return false;
  if (payload?.type !== "message") return true;
  if (["user", "system", "developer"].includes(payload.role)) return false;
  return !isEmptyCodexTextItem(payload.content, "output_text");
}

function codexEmptyFinalProof(lines, terminalIndex, threadId, turnId, maximumLineBytes) {
  let sawEmptyFinal = false;
  let mayHaveAttachments = false;
  for (let index = terminalIndex - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.length || line.length > maximumLineBytes) return null;
    let entry;
    try { entry = JSON.parse(line.toString("utf8")); } catch { return null; }
    const payload = entry?.payload;
    if (entry?.type === "event_msg") {
      if (payload?.type === "task_started") {
        return payload.turn_id === turnId && sawEmptyFinal ? { mayHaveAttachments } : null;
      }
      if (payload?.type === "task_complete" || payload?.type === "turn_aborted") return null;
      const item = completedCodexFinalItem(entry);
      if (item) {
        if (payload.thread_id !== threadId || payload.turn_id !== turnId
          || !isEmptyCodexTextItem(item.content, "Text")) return null;
        sawEmptyFinal = true;
      }
      if (payload?.type === "agent_message" && codexAssistantResponseProjection(payload.message).text.trim()
        && !["commentary", "partial_answer"].includes(payload.phase)) return null;
    } else if (entry?.type === "response_item" && payload?.type === "message"
      && payload.role === "assistant" && codexAgentMessagePhase(payload) === "final_answer"
      && !isEmptyCodexTextItem(payload.content, "output_text")) return null;
    mayHaveAttachments ||= codexRecordMayGenerateAttachments(entry);
  }
  return null;
}

// A null result is positive evidence of an empty final. An empty string leaves
// the answer unresolved and allows the caller to recover late provider output.
export async function readCodexCompletedTurnAnswer(rolloutPath, threadId, turnId, {
  tailBytes = CODEX_ROLLOUT_TAIL_BYTES,
  maximumLineBytes = CODEX_ROLLOUT_LINE_BYTES,
  onEmptyFinalProof,
} = {}) {
  if (!rolloutPath || !threadId || !turnId) return "";
  const handle = await open(rolloutPath, "r");
  try {
    const { size } = await handle.stat();
    const head = Buffer.alloc(Math.min(size, CODEX_ROLLOUT_PROVENANCE_BYTES));
    const headRead = await handle.read(head, 0, head.length, 0);
    const session = rolloutSessionMeta(completeJsonlLines(
      head.subarray(0, headRead.bytesRead), { startsAtZero: true },
    ));
    if (session?.sessionId !== threadId) return "";
    const start = Math.max(0, size - Math.max(1, Number(tailBytes) || CODEX_ROLLOUT_TAIL_BYTES));
    const preceding = Buffer.alloc(start ? 1 : 0);
    if (start) await handle.read(preceding, 0, 1, start - 1);
    const tail = Buffer.alloc(size - start);
    let read = 0;
    while (read < tail.length) {
      const result = await handle.read(tail, read, tail.length - read, start + read);
      if (!result.bytesRead) break;
      read += result.bytesRead;
    }
    const lines = completeJsonlLines(tail.subarray(0, read), {
      startsAtZero: start === 0 || preceding[0] === 0x0a,
    });
    let sawLaterFinal = false;
    let sawLaterAttachment = false;
    let sawUnscopedLaterAttachment = read < tail.length || (read > 0 && tail[read - 1] !== 0x0a);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];
      if (!line.length) continue;
      if (line.length > maximumLineBytes) {
        sawUnscopedLaterAttachment = true;
        continue;
      }
      let entry;
      try { entry = JSON.parse(line.toString("utf8")); } catch {
        sawUnscopedLaterAttachment = true;
        continue;
      }
      if (entry?.type !== "event_msg" || entry.payload?.type !== "task_complete"
        || entry.payload?.turn_id !== turnId) {
        const owner = codexEntryTurnId(entry);
        if (owner === turnId) {
          sawLaterFinal ||= Boolean(completedCodexFinalItem(entry))
            || (codexAgentMessagePhase(entry.payload) === "final_answer" && Boolean(codexResponseItemMessage(entry, "assistant")));
          sawLaterAttachment ||= codexRecordMayGenerateAttachments(entry);
        } else if (!owner) {
          sawUnscopedLaterAttachment ||= codexRecordMayGenerateAttachments(entry);
        }
        continue;
      }
      if (entry.payload.error) return "";
      if (entry.payload.last_agent_message === null && !sawLaterFinal) {
        const proof = codexEmptyFinalProof(lines, index, threadId, turnId, maximumLineBytes);
        if (proof) {
          onEmptyFinalProof?.({ mayHaveAttachments: proof.mayHaveAttachments
            || sawLaterAttachment || sawUnscopedLaterAttachment });
          return null;
        }
      }
      return codexAssistantResponseProjection(entry.payload.last_agent_message).text.trim();
    }
    return "";
  } finally {
    await handle.close();
  }
}

function sameRolloutFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeMs === right.birthtimeMs;
}

function sameRolloutRevision(left, right) {
  return left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function exactTerminalKnown(cached, turnId) {
  return !turnId || (cached?.terminalStatusesByTurnId ?? []).some(([id]) => id === turnId)
    || (cached?.scannedTerminalTurnIds ?? []).includes(turnId);
}

export async function readCodexRolloutActivityOnCurrentThread(rolloutPath, options, readMetrics) {
  const { attachmentRecoveryThreadId: threadId, exactTerminalTurnId: turnId } = options ?? {};
  if (threadId && turnId) {
    const info = await stat(rolloutPath).catch(() => null);
    if (info?.size > CODEX_EXACT_TERMINAL_COLD_SCAN_MAX_BYTES) {
      return readLargeAttachmentRecoveryRollout(rolloutPath, info, threadId, turnId, readMetrics);
    }
  }
  return scanRolloutActivity(rolloutPath, options, readMetrics);
}

const attachmentRecoveryIndexes = new Map();
const ATTACHMENT_RECOVERY_INDEXED_FILES = 16;
const ATTACHMENT_RECOVERY_READ_BYTES = 1024 * 1024;

async function readLargeAttachmentRecoveryRollout(rolloutPath, info, threadId, turnId, readMetrics) {
  const key = codexActivityReadPathKey(rolloutPath);
  const cached = attachmentRecoveryIndexes.get(key);
  if (cached?.threadId === threadId && sameRolloutFile(cached.info, info)
    && sameRolloutRevision(cached.info, info) && cached.verified) {
    if (readMetrics) readMetrics.scan = "attachmentRecoveryCached";
    attachmentRecoveryIndexes.delete(key);
    attachmentRecoveryIndexes.set(key, cached);
    return attachmentRecoveryActivity(cached, turnId);
  }
  const handle = await open(rolloutPath, "r").catch(() => null);
  if (!handle) return { sourceUnavailable: true };
  try {
    const opened = await handle.stat();
    if (!sameRolloutFile(info, opened) || !sameRolloutRevision(info, opened)) return { sourceUnavailable: true };
    const generation = await rolloutObservationGeneration(rolloutPath, info,
      CODEX_ROLLOUT_PROVENANCE_BYTES, { handle, expectedSessionId: threadId });
    if (!generation) return { sourceUnavailable: true };

    // Growth and unchanged sample records cannot prove there were no image
    // records inserted elsewhere in the old prefix. Check its raw bytes once
    // per observed revision, without decoding or reparsing that prefix.
    const reusable = cached?.generation === generation && sameRolloutFile(cached.info, info)
      && info.size >= cached.info.size;
    const extendsIndex = reusable && await matchesAttachmentRecoveryPrefix(handle, cached, readMetrics);
    const index = extendsIndex ? cached : {
      offset: 0, turns: new Map(), owners: new Map(), resolvedImageResults: new Map(), ambiguousImage: false,
      commandOnlyCalls: new Set(),
    };
    const prefixSize = extendsIndex ? cached.info.size : 0;
    const hash = extendsIndex ? cached.hash.copy() : createHash("sha256");
    // Keep an in-progress index out of the cache until the read finishes.
    attachmentRecoveryIndexes.delete(key);
    if (readMetrics) readMetrics.scan = extendsIndex ? "attachmentRecoveryAppend" : "attachmentRecoveryIndex";
    if (index.offset < info.size) {
      async function* readRecords() {
        let position = index.offset;
        const input = handle.createReadStream({
          start: position, end: info.size - 1, autoClose: false, highWaterMark: ATTACHMENT_RECOVERY_READ_BYTES,
        });
        for await (const chunk of input) {
          // A partial last line can be reparsed from the old prefix.
          hash.update(chunk.subarray(Math.max(0, prefixSize - position)));
          position += chunk.length;
          if (readMetrics) readMetrics.streamBytes += chunk.length;
          yield chunk;
        }
      }
      const { bytesRead, pending } = await scanCodexAttachmentRecoveryRollout(readRecords(), index);
      if (index.offset + bytesRead !== info.size) return { sourceUnavailable: true };
      index.offset += bytesRead - pending.length;
    }

    const after = await stat(rolloutPath).catch(() => null);
    if (!after || !sameRolloutFile(info, after) || after.size < info.size) return { sourceUnavailable: true };
    index.verified = sameRolloutRevision(info, after);
    index.info = info;
    index.generation = generation;
    index.threadId = threadId;
    index.hash = hash;
    index.digest = hash.copy().digest("hex");
    attachmentRecoveryIndexes.set(key, index);
    if (attachmentRecoveryIndexes.size > ATTACHMENT_RECOVERY_INDEXED_FILES) {
      attachmentRecoveryIndexes.delete(attachmentRecoveryIndexes.keys().next().value);
    }
    if (!index.verified) return { sourceUnavailable: true };
    return attachmentRecoveryActivity(index, turnId);
  } finally { await handle.close(); }
}

async function matchesAttachmentRecoveryPrefix(handle, cached, readMetrics) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(ATTACHMENT_RECOVERY_READ_BYTES);
  for (let position = 0; position < cached.info.size;) {
    const length = Math.min(buffer.length, cached.info.size - position);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    if (readMetrics) readMetrics.proofBytes = (readMetrics.proofBytes ?? 0) + bytesRead;
    if (!bytesRead) return false;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest("hex") === cached.digest;
}

function attachmentRecoveryActivity(index, turnId) {
  const turn = index.turns.get(turnId);
  const full = index.offset === index.info.size;
  return {
    terminalStatusesByTurnId: full && turn?.started && turn.status ? { [turnId]: turn.status } : {},
    generatedImageSources: {
      [turnId]: [...(turn?.paths ?? [])].map(value => ({ type: "generated-path", value })),
    },
    ambiguousGeneratedImageOwner: index.ambiguousImage,
    pendingGeneratedImageTurnIds: turn?.pending.size ? [turnId] : [],
    expectedGeneratedImageCount: turn?.completed.size ?? 0,
  };
}

async function restoreDeferredImages(rolloutPath, checkpoint, info, readMetrics) {
  const origin = checkpoint.deferredImageScan;
  const options = { tailBytes: origin.tailBytes, maximumLineBytes: origin.maximumLineBytes, freshnessMs: Infinity };
  // Use the original boundary so an image call in the old tail can bind its
  // result in a later append, even after both move outside the current tail.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!sameRolloutFile(origin, info) || info.size < origin.size) return { info, entry: null };
    const prefix = { info: { ...info, size: origin.size }, prior: null, captureReadVersion: true };
    let entry = await scanRolloutActivity(rolloutPath, {
      ...options, exactTerminalTurnId: origin.exactTerminalTurnId,
    }, readMetrics, prefix);
    const start = prefix.readVersion;
    if (sameRolloutFile(origin, start) && start.size >= origin.size) {
      if (start.size > origin.size) {
        entry = await scanRolloutActivity(rolloutPath, options, readMetrics, { info: start, prior: entry });
      }
      // The stream is bounded to start's EOF. Validate the whole observation,
      // including any appended records, before publishing its lifecycle or images.
      const generation = await rolloutObservationGeneration(rolloutPath, start);
      info = await stat(rolloutPath);
      if (sameRolloutFile(start, info) && sameRolloutRevision(start, info)) {
        if (generation !== entry.sourceObservationGeneration || generation !== checkpoint.sourceObservationGeneration) {
          return { info, entry: null };
        }
        return { info, entry: { ...entry, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs } };
      }
    } else {
      info = await stat(rolloutPath);
    }
  }
  // A continuously changing source can be retried by the next caller. Keep
  // the last checkpoint intact instead of caching a torn or empty projection.
  return null;
}

function emptyRolloutActivity() {
  return {
    running: false,
    activeTurnIds: [],
    activeVscodeTurnIds: [],
    internalTurnIds: [],
    activityAtMsByTurnId: {},
    startedAtMsByTurnId: {},
    completedAtMsByTurnId: {},
    lastActivityAtMs: null,
    model: null,
    reasoningEffort: null,
    latestTurnId: null,
    latestMessages: {},
    finalMessages: {},
    userMessages: {},
    generatedImageSources: {},
    unscopedLatestMessage: null,
    userMessageSnapshotAuthority: "incremental",
    userMessageSnapshotAuthorityByTurnId: {},
  };
}

async function scanRolloutActivity(
  rolloutPath,
  {
    nowMs = Date.now(),
    freshnessMs = CODEX_ACTIVE_FRESHNESS_MS,
    tailBytes = CODEX_ROLLOUT_TAIL_BYTES,
    maximumLineBytes = CODEX_ROLLOUT_LINE_BYTES,
    pinCache = false,
    reparseTail = false,
    fullHistory = false,
    pinCacheState = null,
    exactTerminalTurnId = "",
    activityOnly = false,
    includeHistoricalImages = true,
  } = {},
  readMetrics = null,
  imageReplay = null,
) {
  const normalized = String(rolloutPath ?? "").trim();
  const requestedTerminalTurnId = String(exactTerminalTurnId ?? "").trim();
  const shouldPinCache = () => pinCache === true || pinCacheState?.requested === true;
  if (!normalized) return emptyRolloutActivity();
  let info;
  try {
    info = imageReplay?.info ?? await stat(normalized);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { ...emptyRolloutActivity(), sourceUnavailable: true };
    }
    throw error;
  }
  if (activityOnly && (!info.isFile() || info.size === 0)) return { sourceUnavailable: true };
  const wantsTail = includeHistoricalImages === false && !fullHistory;
  let prior = imageReplay ? imageReplay.prior : fullHistory ? null : cachedActivity(normalized, shouldPinCache());
  let sourceGeneration;
  let extendsPrior;
  const deferred = prior?.deferredImageScan;
  if (deferred && (!sameRolloutFile(deferred, info)
    || (prior.size === info.size && prior.ctimeMs !== info.ctimeMs))) prior = null;
  if (prior && deferred) {
    const sameStat = prior.size === info.size && prior.mtimeMs === info.mtimeMs;
    const stale = nowMs - info.mtimeMs > freshnessMs;
    const needsImages = !wantsTail || info.size <= CODEX_EXACT_TERMINAL_COLD_SCAN_MAX_BYTES;
    const mightAppend = !reparseTail && info.size > prior.size && exactTerminalKnown(prior, requestedTerminalTurnId);
    if (needsImages) {
      sourceGeneration = await rolloutObservationGeneration(normalized, info);
      const sameGeneration = prior.sourceObservationGeneration === sourceGeneration;
      extendsPrior = sameGeneration && info.size > prior.size && prior.suffix === await rolloutSuffix(normalized, prior.size);
      if (!sameGeneration || (stale && !sameStat && !extendsPrior)) {
        prior = null;
      } else if (sameStat || (extendsPrior && (mightAppend || stale))) {
        const restored = await restoreDeferredImages(normalized, prior, info, readMetrics);
        if (!restored) return { ...emptyRolloutActivity(), sourceUnavailable: true };
        info = restored.info;
        const entry = restored.entry;
        if (entry && sameRolloutRevision(prior, info) && entry.suffix === prior.suffix) {
          prior = { ...prior, generatedImageSources: entry.generatedImageSources,
            pendingGeneratedImageCalls: entry.pendingGeneratedImageCalls,
            pendingViewImageCalls: entry.pendingViewImageCalls, commandOnlyCalls: entry.commandOnlyCalls };
          delete prior.deferredImageScan;
        } else {
          prior = entry;
        }
        sourceGeneration = entry?.sourceObservationGeneration;
        extendsPrior = false;
        if (prior) cacheActivity(normalized, prior, shouldPinCache());
      }
    }
  }
  const snapshotTail = wantsTail && info.size > CODEX_EXACT_TERMINAL_COLD_SCAN_MAX_BYTES;
  // An empty rollout can be the gap before Codex writes the new history.
  const sourceAvailability = info.size === 0 ? { sourceUnavailable: true } : null;
  if (!fullHistory && nowMs - info.mtimeMs > freshnessMs) {
    const cached = prior;
    return ({
      running: false,
      activeTurnIds: [],
      activeVscodeTurnIds: [],
      internalTurnIds: [],
      activityAtMsByTurnId: {},
      startedAtMsByTurnId: {},
      completedAtMsByTurnId: codexCompletedAtMsByTurnId(
        cached?.finalMessages,
        new Map(cached?.lastSeenAtByTurnId ?? []),
      ),
      lastActivityAtMs: info.mtimeMs,
      ...sourceAvailability,
      model: cached?.model || null,
      reasoningEffort: cached?.reasoningEffort || null,
      latestTurnId: cached?.latestTurnId || null,
      latestMessages: Object.fromEntries(cached?.latestMessages ?? []),
      ...(cached?.latestAgentMessages?.length
        ? { latestAgentMessages: Object.fromEntries(cached.latestAgentMessages) } : {}),
      finalMessages: Object.fromEntries(cached?.finalMessages ?? []),
      terminalStatusesByTurnId: Object.fromEntries(cached?.terminalStatusesByTurnId ?? []),
      terminalFailuresByTurnId: Object.fromEntries(cached?.terminalFailuresByTurnId ?? []),
      ...((cached?.responseAnnotationReferences ?? []).length
        ? { responseAnnotationReferences: Object.fromEntries(cached.responseAnnotationReferences) }
        : {}),
       ...projectCodexRolloutUsers(cached),
      generatedImageSources: Object.fromEntries(cached?.generatedImageSources ?? []),
      ...pendingGeneratedImageOwners(cached?.pendingGeneratedImageCalls),
      ...(cached?.activityGroups?.length
        ? { activityGroups: Object.fromEntries(cached.activityGroups) }
        : {}),
      unscopedLatestMessage: cached?.unscopedLatestMessage || null,
    });
  }
  // Reading an old source with freshness disabled is useful for history, but
  // does not make its unfinished user sequence live. Neither history nor the
  // freshness cutoff settles the native turn or discards the cached candidate.
  const deferPendingUser = !fullHistory && nowMs - info.mtimeMs <= CODEX_ACTIVE_FRESHNESS_MS;
  // A complete history read cannot use, overwrite or evict a live activity entry.
  const identityCached = fullHistory
    ? codexHistoryActivityCache.get(normalized) : prior;
  const cached = reparseTail ? null : identityCached;
  const cachedExactTerminalKnown = exactTerminalKnown(cached, requestedTerminalTurnId);
  if (cached?.size === info.size && cached?.mtimeMs === info.mtimeMs
    && cachedExactTerminalKnown) {
    const activity = codexActivity(
        new Set(cached.activeTurnIds),
        new Map(cached.lastSeenAtByTurnId),
        {
          nowMs,
          freshnessMs,
          vscodeTurnIds: new Set(cached.vscodeTurnIds ?? []),
          startedAtMsByTurnId: new Map(cached.startedAtMsByTurnId ?? []),
        },
      );
    return ({
      ...withoutStalePromptlessTurns(
        activity,
        new Map(cached.userMessages ?? []),
        new Map(cached.latestMessages ?? []),
        nowMs,
      ),
      lastActivityAtMs: info.mtimeMs,
      ...sourceAvailability,
      model: cached.model || null,
      reasoningEffort: cached.reasoningEffort || null,
      latestTurnId: cached.latestTurnId || null,
      latestMessages: Object.fromEntries(cached.latestMessages ?? []),
      ...(cached.latestAgentMessages?.length
        ? { latestAgentMessages: Object.fromEntries(cached.latestAgentMessages) } : {}),
      finalMessages: Object.fromEntries(cached.finalMessages ?? []),
      terminalStatusesByTurnId: Object.fromEntries(cached.terminalStatusesByTurnId ?? []),
      terminalFailuresByTurnId: Object.fromEntries(cached.terminalFailuresByTurnId ?? []),
      ...((cached.responseAnnotationReferences ?? []).length
        ? { responseAnnotationReferences: Object.fromEntries(cached.responseAnnotationReferences) }
        : {}),
      completedAtMsByTurnId: codexCompletedAtMsByTurnId(
        cached.finalMessages,
        new Map(cached.lastSeenAtByTurnId ?? []),
      ),
       ...projectCodexRolloutUsers(cached, deferPendingUser ? activity.activeTurnIds : []),
      generatedImageSources: Object.fromEntries(cached.generatedImageSources ?? []),
      ...pendingGeneratedImageOwners(cached.pendingGeneratedImageCalls),
      ...(cached.activityGroups?.length
        ? { activityGroups: Object.fromEntries(cached.activityGroups) }
        : {}),
      unscopedLatestMessage: cached.unscopedLatestMessage || null,
    });
  }

  const sourceObservationGeneration = sourceGeneration ?? await rolloutObservationGeneration(normalized, info);
  const sourceExtendsCached = extendsPrior ?? Boolean(
    identityCached
      && info.size > identityCached.size
      && identityCached.suffix === await rolloutSuffix(normalized, identityCached.size)
      && identityCached.sourceObservationGeneration === sourceObservationGeneration,
  );
  const appendOnly = Boolean(cached && sourceExtendsCached && cachedExactTerminalKnown);
  const agentMessageGeneration = appendOnly && cached.agentMessageGeneration
    ? cached.agentMessageGeneration : randomUUID();
  const generatedImageCacheReusable = Boolean(
    identityCached
      && info.size === identityCached.size
      && info.mtimeMs === identityCached.mtimeMs
      && identityCached.sourceObservationGeneration === sourceObservationGeneration,
  );
  const activeTurnIds = new Set(appendOnly ? cached.activeTurnIds : []);
  const lastSeenAtByTurnId = new Map(appendOnly ? cached.lastSeenAtByTurnId : []);
  const observationStart = appendOnly
    ? cached.size
    : fullHistory ? 0
      : Math.max(0, info.size - Math.max(1, Number(tailBytes) || CODEX_ROLLOUT_TAIL_BYTES));
  const metadata = {
    fullHistory,
    requireSourceProvenance: true,
    inferActiveTurns: !appendOnly && observationStart > 0,
    terminatedTurnIds: new Set(),
    latestTurnId: appendOnly ? String(cached.latestTurnId ?? "") : "",
    parentThreadId: appendOnly ? String(cached.parentThreadId ?? "") : "",
    vscodeTurnIds: new Set(appendOnly ? cached.vscodeTurnIds ?? [] : []),
    model: appendOnly ? String(cached.model ?? "") : "",
    reasoningEffort: appendOnly ? String(cached.reasoningEffort ?? "") : "",
    latestMessages: new Map(appendOnly ? cached.latestMessages ?? [] : []),
    latestAgentMessages: new Map(appendOnly ? cached.latestAgentMessages ?? [] : []),
    finalMessages: new Map(appendOnly ? cached.finalMessages ?? [] : []),
    requestedTerminalTurnId,
    terminalStatusesByTurnId: new Map(appendOnly ? cached.terminalStatusesByTurnId ?? [] : []),
    terminalFailuresByTurnId: new Map(appendOnly ? cached.terminalFailuresByTurnId ?? [] : []),
    responseAnnotationReferences: new Map(
      appendOnly ? cached.responseAnnotationReferences ?? [] : [],
    ),
    userMessages: new Map(appendOnly ? cached.userMessages ?? [] : []),
    generatedImageSources: new Map(
      appendOnly || generatedImageCacheReusable
        ? (appendOnly ? cached : identityCached).generatedImageSources ?? []
        : [],
    ),
    activityGroups: new Map(appendOnly ? cached.activityGroups ?? [] : []),
    activityGroupIndexes: new Map(),
    activityGroupSequenceByTurnId: new Map(appendOnly ? cached.activityGroupSequenceByTurnId ?? [] : []),
    sharedActivityGroups: new Set((appendOnly ? cached.activityGroups ?? [] : []).map(([turnId]) => turnId)),
    sharedTraceGroups: new WeakSet((appendOnly ? cached.activityGroups ?? [] : []).flatMap(([, groups]) => groups)),
    pendingViewImageCalls: new Map(appendOnly ? cached.pendingViewImageCalls ?? [] : []),
    commandOnlyCalls: new Set(appendOnly || generatedImageCacheReusable
      ? (appendOnly ? cached : identityCached).commandOnlyCalls ?? [] : []),
    pendingGeneratedImageCalls: new Map(
      appendOnly || generatedImageCacheReusable
        ? (appendOnly ? cached : identityCached).pendingGeneratedImageCalls ?? []
        : [],
    ),
    pendingUserMessages: appendOnly
      ? (cached.pendingUserMessages ?? []).map((message) => ({ ...message }))
      : [],
    pendingUserResponseProjection: appendOnly && cached.pendingUserResponseProjection
      ? { ...cached.pendingUserResponseProjection }
      : null,
    unscopedLatestMessage: appendOnly ? String(cached.unscopedLatestMessage ?? "") : "",
    startedAtMsByTurnId: new Map(appendOnly ? cached.startedAtMsByTurnId ?? [] : []),
    incompleteUserTurnIds: new Set(appendOnly ? cached.incompleteUserTurnIds ?? [] : []),
    userProjectionIncomplete: appendOnly
      ? cached.userProjectionIncomplete === true
      : observationStart > 0 || !sourceObservationGeneration,
  };
  // Cold history projection remains bounded to the configured raw tail. On the
  // first read of a source, older bytes are streamed only for generated-image
  // ownership/path metadata; oversized base64 payloads are sampled, not kept.
  const needImagePrefix = !activityOnly && !appendOnly
    && !generatedImageCacheReusable
    && observationStart > 0;
  const scanGeneratedImagesBeforeTail = needImagePrefix && !snapshotTail;
  const scanExactTerminalBeforeTail = !appendOnly
    && Boolean(requestedTerminalTurnId)
    && observationStart > 0
    && info.size <= CODEX_EXACT_TERMINAL_COLD_SCAN_MAX_BYTES;
  const inputStart = appendOnly
    ? cached.size
    : scanGeneratedImagesBeforeTail || scanExactTerminalBeforeTail ? 0
      : snapshotTail ? Math.max(0, observationStart - 1) : observationStart;
  if (readMetrics?.kind === "activity" && !readMetrics.streamBytes) {
    if (appendOnly) readMetrics.scan = "append";
    else if (scanExactTerminalBeforeTail) readMetrics.scan = scanGeneratedImagesBeforeTail ? "imageAndTerminalPrefix" : "terminalPrefix";
    else if (scanGeneratedImagesBeforeTail) readMetrics.scan = requestedTerminalTurnId ? "exactImagePrefix" : "imagePrefix";
    else readMetrics.scan = inputStart ? "tail" : "whole";
  }
  const replayFile = imageReplay?.captureReadVersion ? await open(normalized, "r") : null;
  const input = createReadStream(normalized, {
    ...(replayFile ? { fd: replayFile } : {}),
    ...(inputStart > 0 ? { start: inputStart } : {}),
    end: Math.max(0, info.size - 1),
  });
  let pending = appendOnly && cached.trailingBuffer
    ? Buffer.from(cached.trailingBuffer, "base64")
    : Buffer.alloc(0);
  let pendingStartOffset = appendOnly
    ? Number(cached.trailingStartOffset ?? cached.size - pending.length)
    : inputStart;
  const sameOccurrenceGeneration = Boolean(
    identityCached
      && identityCached.sourceObservationGeneration === sourceObservationGeneration
      && sourceObservationGeneration,
  );
  const previousOccurrenceAssignments = sameOccurrenceGeneration
    ? (identityCached.sourceOccurrenceAssignments ?? []).filter((assignment) => (
      Number.isSafeInteger(assignment?.byteOffset)
        && assignment.byteOffset >= 0
        && String(assignment?.fingerprint ?? "").trim()
        && String(assignment?.sourceOccurrenceId ?? "").trim()
    ))
    : [];
  const occurrenceByRawPosition = new Map(previousOccurrenceAssignments.map((assignment) => [
    `${assignment.byteOffset}\0${assignment.fingerprint}`,
    assignment.sourceOccurrenceId,
  ]));
  const rewriteOccurrencesByFingerprint = new Map();
  if (sameOccurrenceGeneration && !sourceExtendsCached) {
    for (const assignment of previousOccurrenceAssignments) {
      const values = rewriteOccurrencesByFingerprint.get(assignment.fingerprint) ?? [];
      values.push(assignment.sourceOccurrenceId);
      rewriteOccurrencesByFingerprint.set(assignment.fingerprint, values);
    }
  }
  const usedOccurrenceIds = new Set();
  const sourceOccurrenceAssignments = appendOnly
    ? previousOccurrenceAssignments.map((assignment) => ({ ...assignment }))
    : [];
  const sourceOccurrenceIdForEntry = (entry, byteOffset) => {
    if (!codexEntryCanProjectUserMessage(entry)) return "";
    const fingerprint = rolloutRecordFingerprint(entry);
    if (!fingerprint) return "";
    const rawPosition = `${byteOffset}\0${fingerprint}`;
    let sourceOccurrenceId = occurrenceByRawPosition.get(rawPosition) ?? "";
    if (!sourceOccurrenceId && sameOccurrenceGeneration && !sourceExtendsCached) {
      const rewriteCandidates = rewriteOccurrencesByFingerprint.get(fingerprint) ?? [];
      sourceOccurrenceId = rewriteCandidates.find((candidate) => !usedOccurrenceIds.has(candidate)) ?? "";
    }
    if (!sourceOccurrenceId) {
      sourceOccurrenceId = rolloutSourceByteOccurrenceId(
        sourceObservationGeneration,
        fingerprint,
        byteOffset,
      );
    }
    if (!sourceOccurrenceId) return "";
    usedOccurrenceIds.add(sourceOccurrenceId);
    if (!sourceOccurrenceAssignments.some((assignment) => (
      assignment.sourceOccurrenceId === sourceOccurrenceId
        && assignment.byteOffset === byteOffset
        && assignment.fingerprint === fingerprint
    ))) {
      sourceOccurrenceAssignments.push({ byteOffset, fingerprint, sourceOccurrenceId });
    }
    return sourceOccurrenceId;
  };
  let oversizedLine = null;
  const oversizedSampleLimit = 128 * 1024;
  const appendOversizedTail = (value) => {
    if (!oversizedLine) return;
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    oversizedLine.tail = Buffer.concat([oversizedLine.tail, bytes])
      .subarray(-oversizedSampleLimit);
  };
  let discardUntilNewline = appendOnly
    ? cached.discardUntilNewline === true
    : inputStart > 0;
  const observeLine = (rawLine, lineOffset, selected) => {
    const content = rawLine.at(-1) === 0x0d ? rawLine.subarray(0, -1) : rawLine;
    if (!content.length) return;
    try {
      const entry = JSON.parse(content.toString("utf8"));
      if (selected) {
        observeCodexEntry(
          activeTurnIds,
          lastSeenAtByTurnId,
          metadata,
          entry,
          sourceOccurrenceIdForEntry(entry, lineOffset),
          { generation: agentMessageGeneration, unit: "byte", position: lineOffset },
        );
      } else {
        if (scanGeneratedImagesBeforeTail) observeCodexGeneratedImageEntry(metadata, entry);
        if (scanExactTerminalBeforeTail && codexEntryTurnId(entry) === requestedTerminalTurnId
          && entry.type === "event_msg"
          && ["task_started", "task_complete", "turn_aborted"].includes(entry.payload?.type)) {
          observeCodexEntry(activeTurnIds, lastSeenAtByTurnId, metadata, entry);
        }
      }
    } catch {
      if (selected) {
        metadata.pendingUserResponseProjection = null;
        metadata.userProjectionIncomplete = true;
      }
    }
  };
  // Keep split records as stream chunks until a delimiter, the size limit or
  // EOF. Joining on every chunk repeatedly copies the start of a long record.
  let fragments = [];
  let fragmentBytes = 0;
  const joinPending = (last) => {
    if (!fragmentBytes) return pending.length ? Buffer.concat([pending, last]) : last;
    const line = Buffer.concat([pending, ...fragments, last], pending.length + fragmentBytes + last.length);
    fragments = [];
    fragmentBytes = 0;
    return line;
  };
  try {
    if (replayFile) imageReplay.readVersion = await replayFile.stat();
    for await (const chunk of input) {
      if ((pending.length || fragmentBytes) && pending.length + fragmentBytes + chunk.length <= maximumLineBytes
        && !chunk.includes(0x0a)) {
        fragments.push(chunk);
        fragmentBytes += chunk.length;
        continue;
      }
      pending = joinPending(chunk);
      let newline;
      while ((newline = pending.indexOf(0x0a)) >= 0) {
        const rawLine = pending.subarray(0, newline);
        const lineOffset = pendingStartOffset;
        pending = pending.subarray(newline + 1);
        pendingStartOffset += newline + 1;
        const selected = appendOnly || lineOffset >= observationStart;
        if (discardUntilNewline) {
          appendOversizedTail(rawLine);
          if (oversizedLine?.selected || oversizedLine?.captureGeneratedImages) {
            observeOversizedCodexLine(metadata, {
              head: oversizedLine.head.toString("utf8"),
              tail: oversizedLine.tail.toString("utf8"),
            });
          }
          oversizedLine = null;
          discardUntilNewline = false;
          continue;
        }
        observeLine(rawLine, lineOffset, selected);
      }
      if (pending.length > maximumLineBytes) {
        const selected = appendOnly || pendingStartOffset >= observationStart;
        if (selected) {
          metadata.pendingUserResponseProjection = null;
          metadata.userProjectionIncomplete = true;
        }
        if (!oversizedLine) {
          oversizedLine = {
            head: pending.subarray(0, oversizedSampleLimit),
            tail: Buffer.alloc(0),
            selected,
            captureGeneratedImages: scanGeneratedImagesBeforeTail,
          };
        }
        appendOversizedTail(pending);
        pendingStartOffset += pending.length;
        pending = Buffer.alloc(0);
        discardUntilNewline = true;
      }
    }
  } finally {
    if (readMetrics) readMetrics.streamBytes += input.bytesRead;
    input.destroy();
  }
  if (fragmentBytes) pending = joinPending(Buffer.alloc(0));
  if (discardUntilNewline && oversizedLine?.tail.toString("utf8").trimEnd().endsWith("}")) {
    if (oversizedLine.selected || oversizedLine.captureGeneratedImages) {
      observeOversizedCodexLine(metadata, {
        head: oversizedLine.head.toString("utf8"),
        tail: oversizedLine.tail.toString("utf8"),
      });
    }
    oversizedLine = null;
    discardUntilNewline = false;
  }
  let trailingBuffer = discardUntilNewline ? Buffer.alloc(0) : pending;
  if (trailingBuffer.length) {
    try {
      const content = trailingBuffer.at(-1) === 0x0d
        ? trailingBuffer.subarray(0, -1)
        : trailingBuffer;
      const entry = JSON.parse(content.toString("utf8"));
      if (appendOnly || pendingStartOffset >= observationStart) {
        observeCodexEntry(
          activeTurnIds,
          lastSeenAtByTurnId,
          metadata,
          entry,
          sourceOccurrenceIdForEntry(entry, pendingStartOffset),
          { generation: agentMessageGeneration, unit: "byte", position: pendingStartOffset },
        );
      } else {
        if (scanGeneratedImagesBeforeTail) observeCodexGeneratedImageEntry(metadata, entry);
        if (scanExactTerminalBeforeTail && codexEntryTurnId(entry) === requestedTerminalTurnId
          && entry.type === "event_msg"
          && ["task_started", "task_complete", "turn_aborted"].includes(entry.payload?.type)) {
          observeCodexEntry(activeTurnIds, lastSeenAtByTurnId, metadata, entry);
        }
      }
      trailingBuffer = Buffer.alloc(0);
    } catch {
      // Preserve a line caught in the middle of an append for the next read.
    }
  }
  const sourceStartedAtZero = appendOnly
    ? cached.sourceStartedAtZero === true
    : observationStart === 0;
  const snapshotAuthority = codexUserSnapshotAuthority(metadata, {
    sourceComplete: sourceStartedAtZero,
    trailingIncomplete: Boolean(trailingBuffer.length || discardUntilNewline),
  });
  const activity = codexActivity(activeTurnIds, lastSeenAtByTurnId, {
    nowMs,
    freshnessMs,
    vscodeTurnIds: metadata.vscodeTurnIds,
    startedAtMsByTurnId: metadata.startedAtMsByTurnId,
  });
  const cacheEntry = {
    size: info.size,
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
    agentMessageGeneration,
    activeTurnIds: [...activeTurnIds],
    lastSeenAtByTurnId: [...lastSeenAtByTurnId],
    startedAtMsByTurnId: [...metadata.startedAtMsByTurnId],
    trailingBuffer: trailingBuffer.toString("base64"),
    trailingStartOffset: pendingStartOffset,
    latestTurnId: metadata.latestTurnId,
    parentThreadId: metadata.parentThreadId,
    vscodeTurnIds: [...metadata.vscodeTurnIds],
    model: metadata.model,
    reasoningEffort: metadata.reasoningEffort,
    latestMessages: [...metadata.latestMessages],
    latestAgentMessages: [...metadata.latestAgentMessages],
    finalMessages: [...metadata.finalMessages],
    terminalStatusesByTurnId: [...metadata.terminalStatusesByTurnId],
    terminalFailuresByTurnId: [...metadata.terminalFailuresByTurnId],
    scannedTerminalTurnIds: [...new Set([
      ...(appendOnly ? cached.scannedTerminalTurnIds ?? [] : []),
      ...(requestedTerminalTurnId && (observationStart === 0 || scanExactTerminalBeforeTail)
        && !metadata.terminalStatusesByTurnId.has(requestedTerminalTurnId)
        ? [requestedTerminalTurnId] : []),
    ])].filter((turnId) => !metadata.terminalStatusesByTurnId.has(turnId))
      .slice(-CODEX_TERMINAL_STATUS_CACHE_LIMIT),
    responseAnnotationReferences: [...metadata.responseAnnotationReferences],
    userMessages: [...metadata.userMessages],
    generatedImageSources: [...metadata.generatedImageSources],
    activityGroups: [...metadata.activityGroups],
    activityGroupSequenceByTurnId: [...metadata.activityGroupSequenceByTurnId],
    pendingViewImageCalls: [...metadata.pendingViewImageCalls],
    pendingGeneratedImageCalls: [...metadata.pendingGeneratedImageCalls],
    commandOnlyCalls: [...metadata.commandOnlyCalls],
    pendingUserMessages: metadata.pendingUserMessages.map((message) => ({ ...message })),
    pendingUserResponseProjection: metadata.pendingUserResponseProjection
      ? { ...metadata.pendingUserResponseProjection }
      : null,
    unscopedLatestMessage: metadata.unscopedLatestMessage,
    ...snapshotAuthority,
    sourceStartedAtZero,
    sourceObservationGeneration,
    userProjectionIncomplete: metadata.userProjectionIncomplete === true,
    incompleteUserTurnIds: [...metadata.incompleteUserTurnIds],
    sourceOccurrenceAssignments: sourceOccurrenceAssignments
      .slice(-CODEX_ROLLOUT_OCCURRENCE_CACHE_LIMIT),
    discardUntilNewline,
    suffix: await rolloutSuffix(normalized, info.size),
  };
  if (snapshotTail && needImagePrefix) {
    cacheEntry.deferredImageScan = { size: info.size, mtimeMs: info.mtimeMs,
      tailBytes, maximumLineBytes, exactTerminalTurnId: requestedTerminalTurnId,
      dev: info.dev, ino: info.ino, birthtimeMs: info.birthtimeMs };
  } else if (prior?.deferredImageScan && (appendOnly || generatedImageCacheReusable)) {
    cacheEntry.deferredImageScan = prior.deferredImageScan;
  }
  if (imageReplay) return cacheEntry;
  if (fullHistory) {
    cacheEntry.cacheBytes = Buffer.byteLength(JSON.stringify(cacheEntry));
    retainCachedActivity(codexHistoryActivityCache, normalized, cacheEntry, 1, CODEX_ACTIVITY_CACHE_BYTE_LIMIT);
  } else {
    cacheActivity(normalized, cacheEntry, shouldPinCache());
  }
  return ({
    ...(activityOnly ? { scanBytes: info.size - inputStart } : {}),
    ...withoutStalePromptlessTurns(
      activity,
      metadata.userMessages,
      metadata.latestMessages,
      nowMs,
    ),
    lastActivityAtMs: info.mtimeMs,
    ...sourceAvailability,
    model: metadata.model || null,
    reasoningEffort: metadata.reasoningEffort || null,
    latestTurnId: metadata.latestTurnId || null,
    ...(metadata.parentThreadId ? { parentThreadId: metadata.parentThreadId } : {}),
    latestMessages: Object.fromEntries(metadata.latestMessages),
    ...(metadata.latestAgentMessages.size
      ? { latestAgentMessages: Object.fromEntries(metadata.latestAgentMessages) } : {}),
    finalMessages: Object.fromEntries(metadata.finalMessages),
    terminalStatusesByTurnId: Object.fromEntries(metadata.terminalStatusesByTurnId),
    terminalFailuresByTurnId: Object.fromEntries(metadata.terminalFailuresByTurnId),
    ...(metadata.responseAnnotationReferences.size
      ? { responseAnnotationReferences: Object.fromEntries(metadata.responseAnnotationReferences) }
      : {}),
    completedAtMsByTurnId: codexCompletedAtMsByTurnId(metadata.finalMessages, lastSeenAtByTurnId),
    ...projectCodexRolloutUsers(cacheEntry, deferPendingUser ? activity.activeTurnIds : []),
    generatedImageSources: Object.fromEntries(metadata.generatedImageSources),
    ...pendingGeneratedImageOwners(metadata.pendingGeneratedImageCalls),
    ...(metadata.activityGroups.size
      ? { activityGroups: Object.fromEntries(metadata.activityGroups) }
      : {}),
    unscopedLatestMessage: metadata.unscopedLatestMessage || null,
  });
}

export function pinCodexRolloutActivityCache(rolloutPath) {
  const normalized = String(rolloutPath ?? "").trim();
  if (!normalized) return false;
  return Boolean(cachedActivity(normalized, true));
}

function codexActivityReadPathKey(rolloutPath) {
  const resolved = path.resolve(rolloutPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function codexActivityReadKey(rolloutPath, {
  freshnessMs,
  tailBytes,
  maximumLineBytes,
  reparseTail,
  fullHistory,
  exactTerminalTurnId,
  includeHistoricalImages,
}) {
  return [
    codexActivityReadPathKey(rolloutPath),
    `freshness:${String(freshnessMs)}`,
    `tail:${String(tailBytes)}`,
    `line:${String(maximumLineBytes)}`,
    `reparse:${reparseTail === true}`,
    `full:${fullHistory === true}`,
    `images:${includeHistoricalImages}`,
    `terminal:${String(exactTerminalTurnId ?? "").trim()}`,
  ].join("\u0000");
}

export function readCodexAdmissionActivity(rolloutPath, threadId = "", deadlineAt) {
  return readCodexAdmissionActivityInWorker(rolloutPath, `${codexActivityReadPathKey(rolloutPath)}\0${threadId}`, threadId, deadlineAt);
}

export function readCodexTerminalAttachmentActivity(rolloutPath, options, onTiming) {
  return readCodexTerminalRolloutInWorker(rolloutPath, { ...options, readCaller: "terminalAttachment" }, onTiming);
}

export function readCodexAttachmentRecoveryActivity(rolloutPath, options) {
  return readCodexAttachmentRecoveryInWorker(rolloutPath, { ...options, readCaller: "terminalAttachment" });
}

export function readCodexRolloutActivity(rolloutPath, options = {}) {
  if (String(rolloutPath ?? "").trim()) {
  }
  const normalized = String(rolloutPath ?? "").trim();
  const {
    nowMs = Date.now(),
    freshnessMs = CODEX_ACTIVE_FRESHNESS_MS,
    tailBytes = CODEX_ROLLOUT_TAIL_BYTES,
    maximumLineBytes = CODEX_ROLLOUT_LINE_BYTES,
    pinCache = false,
    reparseTail = false,
    fullHistory = false,
    exactTerminalTurnId = "",
    includeHistoricalImages = true,
  } = options;
  if (!normalized) {
    return readCodexRolloutActivityOnCurrentThread(normalized, {
      nowMs,
      freshnessMs,
      tailBytes,
      maximumLineBytes,
      pinCache,
      reparseTail,
      fullHistory,
      exactTerminalTurnId,
      includeHistoricalImages,
    });
  }
  const key = codexActivityReadKey(normalized, {
    freshnessMs,
    tailBytes,
    maximumLineBytes,
    reparseTail,
    fullHistory,
    exactTerminalTurnId,
    includeHistoricalImages,
  });
  const active = codexActivityReadsInFlight.get(key);
  if (active) {
    if (pinCache) {
      active.pinCacheState.requested = true;
      cachedActivity(normalized, true);
    }
    return active.operation;
  }
  const pinCacheState = { requested: pinCache === true };
  const initiallyPinned = pinCacheState.requested;
  const operation = readCodexRolloutActivityInWorker(normalized, {
    readCaller: options.readCaller,
    nowMs,
    freshnessMs,
    tailBytes,
    maximumLineBytes,
    pinCache: initiallyPinned,
    reparseTail,
    fullHistory,
    exactTerminalTurnId,
    includeHistoricalImages,
  }).then(async (activity) => {
    if (pinCacheState.requested && !initiallyPinned) {
      await pinCodexRolloutActivityCacheInWorker(normalized);
    }
    return activity;
  });
  const entry = { operation, pinCacheState };
  codexActivityReadsInFlight.set(key, entry);
  const clear = () => {
    if (codexActivityReadsInFlight.get(key) === entry) {
      codexActivityReadsInFlight.delete(key);
    }
  };
  operation.then(clear, clear);
  return operation;
}

export async function readCodexRolloutRunning(rolloutPath, options = {}) {
  return (await readCodexRolloutActivity(rolloutPath, options)).running;
}

export function codexThreadRunning(
  thread,
  { rolloutRunning = false, ignoredTurnIds: ignoredIds = [] } = {},
) {
  const ignoredTurnIds = new Set(ignoredIds);
  return Boolean(rolloutRunning)
    || (thread?.turns ?? []).some((turn) => (
      turn?.status === "inProgress" && !ignoredTurnIds.has(String(turn?.id ?? ""))
    ));
}

export function catalogEntriesWithoutLiveActivity(entries = []) {
  return (Array.isArray(entries) ? entries : []).map((entry) => ({
    ...entry,
    running: false,
    activityUnknown: entry?.running === true,
  }));
}

export function codexObservedExecutionOwner(activity = {}, turnId = null) {
  void activity;
  void turnId;
  return TASK_EXECUTION_OWNERS.EXTERNAL;
}

export function selectCodexTurn(
  turns,
  { requestedTurnId = null, rolloutActiveTurnIds = [], strictRequested = false } = {},
) {
  const values = Array.isArray(turns) ? turns : [];
  const requested = values.find((turn) => turn?.id === requestedTurnId);
  if (strictRequested && requested) return requested;
  if (requested?.status === "inProgress") return requested;
  const rolloutIds = new Set(rolloutActiveTurnIds);
  return values.findLast((turn) => (
    turn?.status === "inProgress" && rolloutIds.has(turn.id)
  )) ?? values.findLast((turn) => turn?.status === "inProgress")
    ?? requested
    ?? values.at(-1)
    ?? null;
}

export function codexRolloutTurnState(
  activity = {},
  requestedTurnId = null,
  { exact = false, threadActive = false } = {},
) {
  const requested = String(requestedTurnId ?? "").trim();
  const activeTurnIds = [...new Set(
    (activity.activeTurnIds ?? []).map((value) => String(value ?? "").trim()).filter(Boolean),
  )];
  const requestedActive = Boolean(requested) && activeTurnIds.includes(requested);
  const activeTurnId = requestedActive
    ? requested
    : exact ? null : activeTurnIds.at(-1) ?? null;
  const turnId = exact && requested
    ? requested
    : activeTurnId || requested || String(activity.latestTurnId ?? "").trim() || null;
  const active = exact
    ? requestedActive
    : Boolean(activeTurnId) || Boolean(threadActive);
  const terminalStatus = String(activity.terminalStatusesByTurnId?.[turnId] ?? "").trim();
  const failure = activity.terminalFailuresByTurnId?.[turnId];
  const latestAnswer = turnId
    ? codexRolloutLatestAnswer(activity, turnId)
    : String(activity.unscopedLatestMessage ?? "").trim();
  const finalAnswer = turnId
    ? String(activity.finalMessages?.[turnId] ?? "").trim()
    : "";
  const userMessages = turnId && Array.isArray(activity.userMessages?.[turnId])
    ? activity.userMessages[turnId].map((message) => ({ ...message }))
    : [];
  const responseAnnotationReferences = turnId
    && Array.isArray(activity.responseAnnotationReferences?.[turnId])
    ? activity.responseAnnotationReferences[turnId].map((reference) => ({ ...reference }))
    : [];
  const startedAtMs = Number(activity.startedAtMsByTurnId?.[turnId]);
  const completedAtMs = Number(activity.completedAtMsByTurnId?.[turnId]);
  return {
    turnId,
    active,
    completed: !active && Boolean(terminalStatus),
    terminalStatus,
    ...(terminalStatus === "failed" ? failure : {}),
    userMessageSnapshotAuthority: turnId
      ? activity.userMessageSnapshotAuthorityByTurnId?.[turnId]
        ?? activity.userMessageSnapshotAuthority
        ?? "incremental"
      : "incremental",
    latestAnswer,
    ...(activity.latestAgentMessages?.[turnId]
      ? { responseItem: structuredClone(activity.latestAgentMessages[turnId]) } : {}),
    finalAnswer,
    ...(responseAnnotationReferences.length ? { responseAnnotationReferences } : {}),
    userMessages,
    startedAt: Number.isFinite(startedAtMs) ? new Date(startedAtMs).toISOString() : null,
    completedAt: Number.isFinite(completedAtMs) ? new Date(completedAtMs).toISOString() : null,
  };
}

export function selectExactActiveCodexTurnId(activity = {}) {
  const vscodeTurnIds = [...new Set(
    (activity.activeVscodeTurnIds ?? []).map((value) => String(value ?? "").trim()).filter(Boolean),
  )];
  if (vscodeTurnIds.length === 1) return vscodeTurnIds[0];
  if (vscodeTurnIds.length > 1) {
    throw new Error("Cannot bind the notification: several VS Code turns are active in this task");
  }
  const activeTurnIds = [...new Set(
    (activity.activeTurnIds ?? []).map((value) => String(value ?? "").trim()).filter(Boolean),
  )];
  if (activeTurnIds.length === 1) return activeTurnIds[0];
  if (activeTurnIds.length > 1) {
    throw new Error("Cannot bind the notification: several Codex turns are active in this task");
  }
  return null;
}

export function codexCatalogEntry(thread, project, {
  rolloutRunning = false,
  activeTurnId = null,
  executionOwner = null,
  model = null,
  lastActivityAtMs = null,
  startedAtMs = null,
  ignoredTurnIds = [],
} = {}) {
  const title = String(thread?.name ?? thread?.preview ?? "Без названия")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  const turnId = String(activeTurnId ?? "").trim();
  const providerRunning = codexThreadRunning(thread, { rolloutRunning, ignoredTurnIds });
  const running = Boolean(providerRunning && turnId);
  return {
    provider: "codex",
    threadId: String(thread.id),
    ...(thread.threadSource ?? thread.thread_source ? { threadSource: thread.threadSource ?? thread.thread_source } : {}),
    projectRoot: project.path,
    projectName: project.name,
    title: title || "Без названия",
    model,
    updatedAtMs: Number(thread.updatedAt ?? 0) * 1000,
    running,
    ...(running ? { turnId } : {}),
    ...(providerRunning && !turnId ? { activityUnknown: true } : {}),
    executionOwner,
    lastActivityAtMs,
    startedAt: startedAtMs !== null
      && startedAtMs !== ""
      && Number.isFinite(Number(startedAtMs))
      ? new Date(Number(startedAtMs)).toISOString()
      : null,
  };
}
