import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { commandFingerprint } from "../domain/command-fingerprint.mjs";
import { applyTerminalFailureFields, terminalFailureFields } from "../domain/provider-terminal-failure.mjs";

import {
  codexAssistantResponseProjection,
  visibleCodexAssistantText,
} from "../domain/codex-response-annotation.mjs";
import { estimateMissingCodexUsage } from "../domain/codex-usage-estimate.mjs";
import {
  consistentInterstreamRecordIdentity,
  interstreamMessageDetails,
  normalizeInterstreamClientUserMessageId,
  normalizeInterstreamOrigin,
  sameInterstreamOrigin,
} from "../domain/interstream-message.mjs";
import { normalizeServiceTier, normalizeTokenUsage } from "../domain/token-usage.mjs";
import { mergeUsageLimitSamples } from "../domain/usage-facts.mjs";
import { normalizeWorkLogId } from "./work-log-usage-projection.mjs";

export const TURN_END_TITLE_LIMIT = 100;
export const TURN_END_BODY_LIMIT = 700;

export function turnEndThreadKey({ provider, threadId }) {
  return `${String(provider ?? "").trim().toLowerCase()}\0${String(threadId ?? "").trim()}`;
}

export function turnEndKey({ provider, threadId, turnId }) {
  return `${turnEndThreadKey({ provider, threadId })}\0${String(turnId ?? "").trim()}`;
}

function validBase(value) {
  if (!value || typeof value !== "object") return null;
  const provider = String(value.provider ?? "").trim().toLowerCase();
  const threadId = String(value.threadId ?? "").trim();
  if (!["codex", "claude", "opencode"].includes(provider) || !threadId) return null;
  return { provider, threadId };
}

function normalizedMessage(value) {
  const base = validBase(value);
  const providerText = String(value?.text ?? "");
  const text = visibleCodexAssistantText(providerText).trim().slice(0, TURN_END_BODY_LIMIT);
  const providerTitle = String(value?.title ?? "");
  const title = (base?.provider === "codex"
    ? visibleCodexAssistantText(providerTitle)
    : providerTitle).trim().replace(/\s+/g, " ").slice(0, TURN_END_TITLE_LIMIT);
  const projectRoot = String(value?.projectRoot ?? "").trim();
  if (!base || !text || !projectRoot) return null;
  let workLogId = null;
  try {
    workLogId = value.workLogId ? normalizeWorkLogId(value.workLogId) : null;
  } catch {
    workLogId = null;
  }
  return {
    ...base,
    id: String(value.id ?? crypto.randomUUID()),
    turnId: String(value.turnId ?? "").trim() || null,
    projectRoot: path.resolve(projectRoot),
    taskTitle: String(value.taskTitle ?? "").trim(),
    chatId: Number(value.chatId),
    category: String(value.category ?? "done").trim() || "done",
    silent: value.silent === true,
    workLogId,
    title,
    text,
    createdAt: String(value.createdAt ?? new Date().toISOString()),
  };
}

function normalizedPrompts(value, rootMessage) {
  const userMessages = Array.isArray(value?.userMessages) ? value.userMessages : [];
  const rootIndex = userMessages.indexOf(rootMessage);
  const rawPrompt = String(value?.rawPrompt ?? value?.prompt ?? "").trim();
  const values = [
    ...(rawPrompt ? [rawPrompt] : []),
    ...(userMessages.length
      ? userMessages.flatMap((message, index) => (
        rawPrompt && index === rootIndex ? [] : [message?.text]
      ))
      : Array.isArray(value?.prompts) ? value.prompts : []),
  ]
    .map((prompt) => String(prompt ?? "").trim())
    .filter(Boolean);
  return [...new Set(values)].slice(0, 100);
}

function normalizedAttachments(value) {
  const known = new Set();
  return (Array.isArray(value) ? value : []).flatMap((attachment) => {
    const id = String(attachment?.id ?? "").trim();
    if (!id || known.has(id)) return [];
    known.add(id);
    return [{
      id,
      name: String(attachment?.name ?? "").trim() || id,
      type: String(attachment?.type ?? "application/octet-stream").trim(),
      ...(attachment?.missing === true ? { missing: true } : {}),
    }];
  });
}

export function normalizedCompletion(value) {
  const base = validBase(value);
  const turnId = String(value?.turnId ?? "").trim();
  const projectRoot = String(value?.projectRoot ?? "").trim();
  if (!base || !turnId || !projectRoot) return null;
  const usageReported = value.usageReported === true;
  const rootMessage = Array.isArray(value?.userMessages)
    ? value.userMessages.find((message) => message?.role === "user") ?? value.userMessages[0]
    : null;
  const identity = consistentInterstreamRecordIdentity({
    clientUserMessageIds: [value?.clientUserMessageId, rootMessage?.clientUserMessageId],
    origins: [
      value?.messageOrigin ?? value?.origin,
      rootMessage?.origin ?? rootMessage?.messageOrigin,
    ],
  });
  const rawPrompt = String(value?.rawPrompt ?? value?.prompt ?? "");
  const parsedOrigin = interstreamMessageDetails(rawPrompt)?.origin ?? null;
  const rawOriginConflict = Boolean(
    parsedOrigin
    && identity.messageOrigin
    && !sameInterstreamOrigin(parsedOrigin, identity.messageOrigin),
  );
  const clientUserMessageId = identity.conflicted || rawOriginConflict
    ? null
    : normalizeInterstreamClientUserMessageId(identity.clientUserMessageId);
  const messageOrigin = identity.conflicted || rawOriginConflict
    ? null
    : normalizeInterstreamOrigin(identity.messageOrigin);
  const prompts = normalizedPrompts(value, rootMessage);
  const estimate = base.provider === "codex"
    ? estimateMissingCodexUsage({
      status: value.status,
      usageReported,
      prompt: prompts.join("\n\n"),
      imageGenerationCount: value.imageGenerationCount,
    })
    : null;
  const estimatedCredits = Math.max(
    0,
    Number(
      value.estimatedCredits
        ?? (value.estimatedUnits != null ? Number(value.estimatedUnits) / 8_000 : null)
        ?? estimate?.estimatedCredits,
    ) || 0,
  );
  const skillsUsed = [...new Set(
    (Array.isArray(value.skillsUsed) ? value.skillsUsed : [])
      .map((name) => String(name ?? "").trim())
      .filter(Boolean),
  )];
  const mcpCalls = (Array.isArray(value.mcpCalls) ? value.mcpCalls : []).flatMap((call) => {
    const id = String(call?.id ?? "").trim();
    if (!id) return [];
    return [{
      id,
      server: String(call?.server ?? "").trim(),
      tool: String(call?.tool ?? "").trim(),
      status: String(call?.status ?? "completed").trim() || "completed",
    }];
  });
  const answerProjection = codexAssistantResponseProjection(value.finalAnswer, value.responseAnnotationReferences);
  return {
    ...base,
    turnId,
    projectRoot: path.resolve(projectRoot),
    taskTitle: String(value.taskTitle ?? "").trim(),
    chatId: Number(value.chatId),
    status: String(value.status ?? "completed").trim() || "completed",
    ...terminalFailureFields(value),
    usage: normalizeTokenUsage(value.usage),
    usageReported,
    estimatedCredits,
    estimateKind: estimatedCredits > 0
      ? String(value.estimateKind ?? estimate?.estimateKind ?? "").trim()
      : "",
    model: String(value.model ?? "").trim().toLowerCase(),
    serviceTier: value.serviceTier != null || value.service_tier != null
      ? normalizeServiceTier(value.serviceTier ?? value.service_tier)
      : "",
    provisional: value.provisional === true,
    deliveryGroupId: String(value.deliveryGroupId ?? "").trim() || null,
    deliverySequence: Number.isSafeInteger(value.deliverySequence) ? value.deliverySequence : null,
    startedAt: String(value.startedAt ?? ""),
    completedAt: String(value.completedAt ?? new Date().toISOString()),
    ...(String(value.operationKind ?? "").trim()
      ? { operationKind: String(value.operationKind).trim().toLowerCase() }
      : {}),
    ...(clientUserMessageId
      ? { clientUserMessageId }
      : {}),
    ...(messageOrigin ? { messageOrigin } : {}),
    prompt: prompts[0] ?? "",
    prompts,
    finalAnswer: answerProjection.text.trim(),
    ...(answerProjection.responseAnnotationReferences.length
      ? {
        responseAnnotationReferences: answerProjection.responseAnnotationReferences,
      }
      : {}),
    responseAttachments: normalizedAttachments(value.responseAttachments),
    changedFiles: Array.isArray(value.changedFiles)
      ? value.changedFiles.map((file) => String(file).trim()).filter(Boolean)
      : [],
    diff: String(value.diff ?? ""),
    gitBaseline: value.gitBaseline && typeof value.gitBaseline === "object"
      ? structuredClone(value.gitBaseline)
      : null,
    skillsUsed,
    mcpCalls,
    toolMetricsKnown: value.toolMetricsKnown === true,
    limitSamples: mergeUsageLimitSamples(value.limitSamples),
    message: value.message ? normalizedMessage(value.message) : null,
  };
}

function normalizedCompletionReference(value) {
  const base = validBase(value);
  const turnId = String(value?.turnId ?? "").trim();
  const terminalRevision = value?.terminalRevision;
  return base && turnId && Number.isSafeInteger(terminalRevision) && terminalRevision > 0
    ? { ...base, turnId, terminalRevision } : null;
}

export function legacyCompletionFingerprint(completion) {
  // Compare the body as a legacy full snapshot would restore it, including
  // normalization of missing service tiers and numeric JSON values.
  return commandFingerprint(normalizedCompletion(JSON.parse(JSON.stringify(completion))));
}

export function legacyCompletionReference(source, outbox) {
  const reference = normalizedCompletionReference(outbox);
  const durable = normalizedCompletion(outbox?.payload?.completion);
  // The handoff proof allows extra durable evidence. The snapshot can use
  // that revision only if its legacy projection round-trips the same body.
  return reference && durable && turnEndKey(durable) === turnEndKey(reference)
    && isDeepStrictEqual(normalizedCompletion(JSON.parse(JSON.stringify(source))), durable)
    ? { ...reference, bodyFingerprint: legacyCompletionFingerprint(durable) } : null;
}

export class TurnEndNotificationRegistry {
  #pendingByThread = new Map();
  #completions = new Map();
  #legacyImportTokens = new WeakMap();
  #completionReferences = new WeakMap();
  #unreadReferences = new Map();
  #delivered = new Set();
  #limit;
  #pendingTtlMs;
  #now;

  constructor(snapshot = {}, {
    limit = 1_000,
    pendingTtlMs = 7 * 24 * 60 * 60 * 1_000,
    now = Date.now,
  } = {}) {
    this.#limit = Math.max(10, Number(limit) || 1_000);
    this.#pendingTtlMs = Math.max(60_000, Number(pendingTtlMs) || 7 * 24 * 60 * 60 * 1_000);
    this.#now = now;
    this.restore(snapshot);
  }

  restore(snapshot = {}) {
    this.#pendingByThread.clear();
    this.#completions.clear();
    this.#unreadReferences.clear();
    this.#delivered.clear();
    let droppedLegacyPending = 0;
    let droppedStalePending = 0;
    const cutoff = this.#now() - this.#pendingTtlMs;
    for (const value of Array.isArray(snapshot.pending) ? snapshot.pending : []) {
      const message = normalizedMessage(value);
      if (!message) continue;
      if (!message.turnId) {
        droppedLegacyPending += 1;
        continue;
      }
      const createdAt = Date.parse(message.createdAt);
      if (!Number.isFinite(createdAt) || createdAt < cutoff) {
        droppedStalePending += 1;
        continue;
      }
      this.#queueMessage(message);
    }
    const referencesByPosition = new Map();
    for (const entry of Array.isArray(snapshot.completionReferences) ? snapshot.completionReferences : []) {
      const reference = normalizedCompletionReference(entry);
      if (reference && Number.isSafeInteger(entry.position) && entry.position >= 0
        && typeof entry.bodyFingerprint === "string" && /^[a-f0-9]{64}$/u.test(entry.bodyFingerprint)) {
        referencesByPosition.set(entry.position, { ...reference, bodyFingerprint: entry.bodyFingerprint });
      }
    }
    const completions = Array.isArray(snapshot.completions) ? snapshot.completions : [];
    for (const [position, value] of completions.entries()) {
      const completion = normalizedCompletion(value);
      const reference = referencesByPosition.get(position);
      if (completion) this.#completions.set(turnEndKey(completion), completion);
      if (reference && (!completion || turnEndKey(completion) === turnEndKey(reference))) {
        const key = turnEndKey(reference);
        if (!this.#completions.has(key)) this.#completions.set(key, null);
        this.#unreadReferences.set(key, reference);
        if (completion) this.#matchUnreadCompletion(completion, reference);
      }
    }
    for (const key of Array.isArray(snapshot.delivered) ? snapshot.delivered : []) {
      if (typeof key === "string" && key) this.#delivered.add(key);
    }
    this.#trim();
    return { droppedLegacyPending, droppedStalePending };
  }

  #queueMessage(message) {
    const key = turnEndThreadKey(message);
    const values = this.#pendingByThread.get(key) ?? [];
    values.push(message);
    values.sort((left, right) => (
      (Date.parse(left.createdAt) || 0) - (Date.parse(right.createdAt) || 0)
    ));
    this.#pendingByThread.set(key, values.slice(-20));
  }

  registerMessage(value) {
    const message = normalizedMessage(value);
    if (!message) throw new Error("Invalid deferred end-of-turn message");
    if (!message.turnId) {
      throw new Error("Deferred end-of-turn messages require an exact turn ID");
    }
    if (message.turnId) {
      const key = turnEndKey(message);
      const completion = this.#completions.get(key);
      if (completion) {
        if (!isDeepStrictEqual(completion.message, message)
          || (message.taskTitle && message.taskTitle !== completion.taskTitle)) {
          this.#legacyImportTokens.delete(completion);
        }
        completion.message = message;
        completion.taskTitle = message.taskTitle || completion.taskTitle;
        return message;
      }
    }
    this.#queueMessage(message);
    this.#trim();
    return message;
  }

  #takeMessage(completion) {
    const key = turnEndThreadKey(completion);
    const values = this.#pendingByThread.get(key) ?? [];
    const exactIndex = values.findIndex((message) => message.turnId === completion.turnId);
    if (exactIndex < 0) return null;
    const [message] = values.splice(exactIndex, 1);
    if (values.length) this.#pendingByThread.set(key, values);
    else this.#pendingByThread.delete(key);
    return message;
  }

  recordCompletion(value) {
    const incoming = normalizedCompletion(value);
    if (!incoming) throw new Error("Invalid turn completion");
    const key = turnEndKey(incoming);
    if (this.#delivered.has(key)) return null;
    const existing = this.#completions.get(key);
    const previous = existing && this.completionReference(this.#legacyImportTokens.get(existing))
      ? { ...existing } : null;
    const completion = existing ?? incoming;
    completion.projectRoot = incoming.projectRoot || completion.projectRoot;
    completion.chatId = Number.isSafeInteger(incoming.chatId) ? incoming.chatId : completion.chatId;
    completion.status = incoming.status || completion.status;
    applyTerminalFailureFields(completion, incoming, completion.status);
    completion.provisional = incoming.provisional === true;
    completion.completedAt = completion.completedAt || incoming.completedAt;
    completion.startedAt = completion.startedAt || incoming.startedAt;
    if (incoming.operationKind) completion.operationKind = incoming.operationKind;
    if (incoming.clientUserMessageId && (
      !completion.clientUserMessageId
      || completion.clientUserMessageId === incoming.clientUserMessageId
    )) completion.clientUserMessageId = incoming.clientUserMessageId;
    if (incoming.messageOrigin && (
      !completion.messageOrigin
      || sameInterstreamOrigin(completion.messageOrigin, incoming.messageOrigin)
    ) && completion.clientUserMessageId === incoming.clientUserMessageId) {
      completion.messageOrigin = incoming.messageOrigin;
    }
    completion.prompts = [...new Set([
      ...(Array.isArray(completion.prompts) ? completion.prompts : [completion.prompt]),
      ...incoming.prompts,
    ].map((prompt) => String(prompt ?? "").trim()).filter(Boolean))].slice(0, 100);
    completion.prompt = completion.prompts[0] ?? incoming.prompt ?? completion.prompt;
    completion.finalAnswer = incoming.finalAnswer || completion.finalAnswer;
    if (incoming.responseAnnotationReferences?.length) {
      completion.responseAnnotationReferences = incoming.responseAnnotationReferences;
    }
    if (incoming.responseAttachments.length) {
      completion.responseAttachments = incoming.responseAttachments;
    }
    if (incoming.changedFiles.length) completion.changedFiles = incoming.changedFiles;
    if (incoming.diff) completion.diff = incoming.diff;
    if (incoming.gitBaseline) completion.gitBaseline = incoming.gitBaseline;
    if (incoming.toolMetricsKnown) {
      completion.skillsUsed = incoming.skillsUsed;
      completion.mcpCalls = incoming.mcpCalls;
      completion.toolMetricsKnown = true;
    }
    completion.limitSamples = mergeUsageLimitSamples(completion.limitSamples, incoming.limitSamples);
    completion.deliveryGroupId = incoming.deliveryGroupId ?? completion.deliveryGroupId;
    completion.deliverySequence = incoming.deliverySequence ?? completion.deliverySequence;
    if (incoming.usageReported || !completion.usageReported) {
      completion.usage = incoming.usage;
      completion.usageReported = incoming.usageReported;
    }
    if (incoming.estimatedCredits > 0) {
      completion.estimatedCredits = incoming.estimatedCredits;
      completion.estimateKind = incoming.estimateKind;
    }
    if (incoming.model) completion.model = incoming.model;
    completion.serviceTier = incoming.serviceTier || completion.serviceTier;
    completion.message = incoming.message ?? completion.message ?? this.#takeMessage(completion);
    completion.taskTitle = completion.message?.taskTitle || incoming.taskTitle || completion.taskTitle;
    this.#completions.set(key, completion);
    if (!previous || !isDeepStrictEqual(previous, completion)) this.#legacyImportTokens.delete(completion);
    this.#matchUnreadCompletion(completion, this.#unreadReferences.get(key));
    this.#trim();
    return completion;
  }

  get(value) {
    return this.#completions.get(typeof value === "string" ? value : turnEndKey(value)) ?? null;
  }

  takePendingMessage(value) {
    return this.#takeMessage(value);
  }

  retract(value) {
    const key = typeof value === "string" ? value : turnEndKey(value);
    this.#completions.delete(key);
    this.#unreadReferences.delete(key);
    this.#delivered.delete(key);
  }

  values() {
    return [...this.#completions.values()].filter(Boolean);
  }

  legacyImportToken(completion) {
    if (this.#completions.get(turnEndKey(completion)) !== completion) return null;
    let token = this.#legacyImportTokens.get(completion);
    if (!token) {
      token = {};
      this.#legacyImportTokens.set(completion, token);
    }
    return token;
  }

  completionReference(token) {
    return this.#completionReferences.get(token) ?? null;
  }

  confirmCompletionReference(completion, token, reference) {
    if (reference && token && this.legacyImportToken(completion) === token) {
      this.#completionReferences.set(token, reference);
    }
  }

  #matchUnreadCompletion(completion, reference) {
    if (reference && legacyCompletionFingerprint(completion) === reference.bodyFingerprint) {
      this.confirmCompletionReference(completion, this.legacyImportToken(completion), reference);
    }
  }

  async recoverCompletionReferences(read, commandTrace, { signal } = {}) {
    const references = [...this.#unreadReferences.values()];
    if (!references.length || !read) return [];
    const span = commandTrace?.startBestEffortSpan?.({
      commandId: `terminal:${references[0].provider}:${references[0].threadId}:${references[0].turnId}`,
      stage: "terminal-legacy-snapshot-read",
      transport: "server-runtime",
      metadata: { candidates: references.length },
    });
    const restored = [];
    try {
      const { completions, errorCode } = await read(references, signal);
      signal?.throwIfAborted();
      for (const [index, completion] of completions) {
        const reference = references[index];
        const key = turnEndKey(reference);
        if (reference !== this.#unreadReferences.get(key) || this.#delivered.has(key)) continue;
        const update = this.#completions.get(key);
        this.#completions.set(key, completion);
        this.confirmCompletionReference(completion, this.legacyImportToken(completion), reference);
        if (update) this.recordCompletion(update);
        else {
          const message = this.#takeMessage(completion);
          if (message) this.registerMessage(message);
        }
        this.#unreadReferences.delete(key);
        restored.push(this.#completions.get(key));
      }
      const unavailable = references.length - completions.length;
      span?.finish({ outcome: unavailable ? "failed" : "succeeded",
        metadata: { restored: restored.length, unavailable, ...(errorCode ? { errorCode } : {}) } });
    } catch (error) {
      span?.finish({ outcome: "failed", metadata: { errorCode: error?.code ?? "LEGACY_SNAPSHOT_READ_FAILED" } });
      signal?.throwIfAborted();
    }
    return restored;
  }

  markDelivered(value) {
    const key = typeof value === "string" ? value : turnEndKey(value);
    this.#completions.delete(key);
    this.#unreadReferences.delete(key);
    this.#delivered.delete(key);
    this.#delivered.add(key);
    this.#trim();
  }

  hasDelivered(value) {
    return this.#delivered.has(typeof value === "string" ? value : turnEndKey(value));
  }

  snapshot({ forRuntimeStore = false } = {}) {
    const completions = [];
    const completionReferences = [];
    for (const [key, completion] of this.#completions) {
      const confirmed = forRuntimeStore && completion
        ? this.completionReference(this.#legacyImportTokens.get(completion)) : null;
      const unread = this.#unreadReferences.get(key);
      const reference = unread ?? confirmed;
      if (reference) completionReferences.push({ ...reference, position: completions.length });
      completions.push(confirmed && (!unread || confirmed === unread) ? null : completion);
    }
    return {
      completions,
      ...(completionReferences.length ? { completionReferences } : {}),
      pending: [...this.#pendingByThread.values()].flat(),
      delivered: [...this.#delivered],
    };
  }

  #trim() {
    while (this.#completions.size > this.#limit) {
      const key = this.#completions.keys().next().value;
      this.#completions.delete(key);
      this.#unreadReferences.delete(key);
    }
    while (this.#delivered.size > this.#limit) {
      this.#delivered.delete(this.#delivered.values().next().value);
    }
    const messages = [...this.#pendingByThread.values()].flat()
      .sort((left, right) => (Date.parse(left.createdAt) || 0) - (Date.parse(right.createdAt) || 0));
    for (let index = 0; index < messages.length - this.#limit; index += 1) {
      const stale = messages[index];
      const key = turnEndThreadKey(stale);
      const values = this.#pendingByThread.get(key) ?? [];
      const filtered = values.filter((message) => message.id !== stale.id);
      if (filtered.length) this.#pendingByThread.set(key, filtered);
      else this.#pendingByThread.delete(key);
    }
  }
}
