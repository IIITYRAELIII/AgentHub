import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { open, readdir, stat } from "node:fs/promises";
import { serialize, deserialize } from "node:v8";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setImmediate } from "node:timers/promises";
import { parse as parseJavaScript } from "acorn";

import { uuidV7TimestampMs } from "./codex-subagent-accounting.mjs";
import { IMAGE_GENERATION_ESTIMATE_CREDITS } from "../../domain/codex-usage-estimate.mjs";
import { isCodexContextProbeClientId } from "../../domain/codex-service-usage-identity.mjs";
import {
  codexAssistantResponseProjection,
} from "../../domain/codex-response-annotation.mjs";
import { addTokenUsage, captureMeasuredTokenUsage, emptyTokenUsage, isGpt62UsageModel,
  normalizeTokenUsage } from "../../domain/token-usage.mjs";
import { mergeUsageLimitSamples } from "../../domain/usage-facts.mjs";
import { codexTerminalFailureCode } from "../../domain/provider-terminal-failure.mjs";
import { displayUserPrompt } from "../../application/task-history.mjs";

const rolloutPathIndexes = new Map();
const pendingUniqueRolloutPathIndexes = new Map();
const rolloutSessionCache = new Map();
const DEFAULT_ROLLOUT_SESSION_CACHE_LIMIT = 128;
const DEFAULT_ROLLOUT_SESSION_CACHE_BYTES = 32 * 1024 * 1024;
const DEFAULT_ROLLOUT_SESSION_SCAN_BYTES = 1024 * 1024;
const DEFAULT_ROLLOUT_SESSION_SCAN_LINES = 4_096;
const DEFAULT_ROLLOUT_SESSION_LINE_BYTES = 256 * 1024;
const DEFAULT_ROLLOUT_SESSION_SCAN_MS = 1_000;
const IMAGE_GENERATION_CALL_OWNER_LIMIT = 128;
const AMBIGUOUS_IMAGE_GENERATION_CALL_OWNER = Object.freeze({ state: "ambiguous" });

function rememberImageGenerationCallOwner(owners, callId, turnId) {
  const normalizedCallId = String(callId ?? "").trim();
  const normalizedTurnId = String(turnId ?? "").trim();
  if (!normalizedCallId || !normalizedTurnId) return;
  const currentOwner = owners.get(normalizedCallId);
  const nextOwner = currentOwner === undefined || currentOwner === normalizedTurnId
    ? normalizedTurnId
    : AMBIGUOUS_IMAGE_GENERATION_CALL_OWNER;
  owners.delete(normalizedCallId);
  owners.set(normalizedCallId, nextOwner);
  while (owners.size > IMAGE_GENERATION_CALL_OWNER_LIMIT) {
    owners.delete(owners.keys().next().value);
  }
}

function imageGenerationCallOwnerTurnId(owners, callId) {
  const normalizedCallId = String(callId ?? "").trim();
  const owner = normalizedCallId ? owners.get(normalizedCallId) : null;
  return typeof owner === "string" ? owner : "";
}

function consumeImageGenerationCallOwner(owners, callId, turnId) {
  const normalizedCallId = String(callId ?? "").trim();
  const normalizedTurnId = String(turnId ?? "").trim();
  if (!normalizedCallId || !normalizedTurnId) return;
  const currentOwner = owners.get(normalizedCallId);
  if (currentOwner === normalizedTurnId) {
    owners.delete(normalizedCallId);
  } else if (currentOwner !== undefined
    && currentOwner?.state !== AMBIGUOUS_IMAGE_GENERATION_CALL_OWNER.state) {
    owners.delete(normalizedCallId);
    owners.set(normalizedCallId, AMBIGUOUS_IMAGE_GENERATION_CALL_OWNER);
  }
}

function restoredImageGenerationCallOwners(value) {
  const owners = new Map();
  const entries = Array.isArray(value)
    ? value.slice(-IMAGE_GENERATION_CALL_OWNER_LIMIT)
    : [];
  for (const entry of entries) {
    if (!Array.isArray(entry)) continue;
    if (entry[1]?.state === AMBIGUOUS_IMAGE_GENERATION_CALL_OWNER.state) {
      const callId = String(entry[0] ?? "").trim();
      if (callId) owners.set(callId, AMBIGUOUS_IMAGE_GENERATION_CALL_OWNER);
    } else {
      rememberImageGenerationCallOwner(owners, entry[0], entry[1]);
    }
  }
  return owners;
}

function rolloutSessionCacheKey(file) {
  return path.resolve(file).toLowerCase();
}

function rolloutSessionBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return DEFAULT_ROLLOUT_SESSION_CACHE_BYTES;
  }
}

function trimRolloutSessionCache(cache, limit, maxBytes = DEFAULT_ROLLOUT_SESSION_CACHE_BYTES) {
  const normalizedLimit = Math.max(1, Number(limit) || DEFAULT_ROLLOUT_SESSION_CACHE_LIMIT);
  let retainedBytes = [...cache.values()].reduce((total, value) => total + rolloutSessionBytes(value), 0);
  while (cache.size > normalizedLimit || retainedBytes > maxBytes) {
    const oldestKey = cache.keys().next().value;
    retainedBytes -= rolloutSessionBytes(cache.get(oldestKey));
    cache.delete(oldestKey);
  }
}

function pruneRolloutSessionCache(cache, codexHome, seenKeys) {
  const roots = ["sessions", "archived_sessions"]
    .map((name) => `${rolloutSessionCacheKey(path.join(codexHome, name))}${path.sep}`);
  for (const key of cache.keys()) {
    if (roots.some((root) => key.startsWith(root)) && !seenKeys.has(key)) {
      cache.delete(key);
    }
  }
}

function nestedParentThreadId(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 8) return "";
  const direct = String(value.parent_thread_id ?? value.parentThreadId ?? "").trim();
  if (direct) return direct;
  for (const child of Object.values(value)) {
    const parentThreadId = nestedParentThreadId(child, depth + 1);
    if (parentThreadId) return parentThreadId;
  }
  return "";
}

function codexRolloutSession(entry, transcriptPath = "") {
  if (entry?.type !== "session_meta") return null;
  const payload = entry.payload ?? {};
  const threadId = String(payload.id ?? payload.session_id ?? "").trim();
  if (!threadId) return null;
  return {
    id: threadId,
    threadId,
    parentThreadId: nestedParentThreadId(payload),
    cwd: String(payload.cwd ?? "").trim(),
    workspaceRoot: String(payload.cwd ?? "").trim(),
    path: String(transcriptPath ?? "").trim(),
    repositoryUrl: String(
      payload.git?.repository_url
      ?? payload.git?.repositoryUrl
      ?? "",
    ).trim(),
    createdAt: String(payload.timestamp ?? entry.timestamp ?? "").trim(),
    updatedAt: String(payload.timestamp ?? entry.timestamp ?? "").trim(),
    source: payload.source ?? "",
    ...(typeof payload.thread_source === "string" ? { threadSource: payload.thread_source } : {}),
  };
}

export async function readCodexRolloutSession(transcriptPath, {
  createReadStreamImpl = createReadStream,
  maxBytes = DEFAULT_ROLLOUT_SESSION_SCAN_BYTES,
  maxLines = DEFAULT_ROLLOUT_SESSION_SCAN_LINES,
  maxLineBytes = DEFAULT_ROLLOUT_SESSION_LINE_BYTES,
  maxDurationMs = DEFAULT_ROLLOUT_SESSION_SCAN_MS,
} = {}) {
  const byteLimit = Math.max(1, Number(maxBytes) || DEFAULT_ROLLOUT_SESSION_SCAN_BYTES);
  const lineLimit = Math.max(1, Number(maxLines) || DEFAULT_ROLLOUT_SESSION_SCAN_LINES);
  const lineByteLimit = Math.max(1, Number(maxLineBytes) || DEFAULT_ROLLOUT_SESSION_LINE_BYTES);
  const durationLimit = Math.max(1, Number(maxDurationMs) || DEFAULT_ROLLOUT_SESSION_SCAN_MS);
  const input = createReadStreamImpl(transcriptPath, { start: 0, end: byteLimit - 1 });
  const iterator = input[Symbol.asyncIterator]();
  const deadline = Date.now() + durationLimit;
  let bytesRead = 0;
  let linesRead = 0;
  let pendingParts = [];
  let pendingLength = 0;
  let droppingLongLine = false;
  let reachedEof = false;

  const acceptLine = (parts, length) => {
    if (!length) return null;
    try {
      const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
      return codexRolloutSession(JSON.parse(line.toString("utf8").replace(/\r$/u, "")), transcriptPath);
    } catch {
      return null;
    }
  };

  try {
    while (bytesRead < byteLimit && linesRead < lineLimit) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      let timer;
      const next = await Promise.race([
        iterator.next().then((value) => ({ value })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), remainingMs);
        }),
      ]);
      clearTimeout(timer);
      if (next.timedOut) break;
      if (next.value.done) {
        reachedEof = true;
        break;
      }
      const source = Buffer.isBuffer(next.value.value)
        ? next.value.value
        : Buffer.from(next.value.value);
      const chunk = source.subarray(0, Math.min(source.length, byteLimit - bytesRead));
      bytesRead += chunk.length;
      let start = 0;
      let newline = chunk.indexOf(0x0a);
      while (newline >= 0 && linesRead < lineLimit) {
        const part = chunk.subarray(start, newline);
        linesRead += 1;
        if (!droppingLongLine && pendingLength + part.length <= lineByteLimit) {
          const session = acceptLine([...pendingParts, part], pendingLength + part.length);
          if (session) return session;
        }
        pendingParts = [];
        pendingLength = 0;
        droppingLongLine = false;
        start = newline + 1;
        newline = chunk.indexOf(0x0a, start);
      }
      if (start < chunk.length && linesRead < lineLimit) {
        const part = chunk.subarray(start);
        if (!droppingLongLine && pendingLength + part.length <= lineByteLimit) {
          pendingParts.push(part);
          pendingLength += part.length;
        } else {
          pendingParts = [];
          pendingLength = 0;
          droppingLongLine = true;
        }
      }
    }
    if (reachedEof && !droppingLongLine && pendingLength && linesRead < lineLimit) {
      return acceptLine(pendingParts, pendingLength);
    }
  } catch {
    return null;
  } finally {
    input.destroy?.();
  }
  return null;
}

function parsedEntries(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line, index) => {
      try {
        return [{ index, value: JSON.parse(line) }];
      } catch {
        return [];
      }
    });
}

function entryTurnId(entry) {
  return String(
    entry?.payload?.internal_chat_message_metadata_passthrough?.turn_id
      ?? entry?.payload?.turn_id
      ?? "",
  ).trim();
}

const EXEC_IMAGE_GENERATION_TOOL = "image_gen__imagegen";

function execCallsImageGeneration(source) {
  if (!source.includes(EXEC_IMAGE_GENERATION_TOOL)) return false;
  let syntax;
  try {
    syntax = parseJavaScript(source, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    });
  } catch {
    return false;
  }
  const pending = [syntax];
  while (pending.length) {
    const node = pending.pop();
    const target = node.type === "CallExpression" ? node.callee : null;
    if (target?.type === "MemberExpression" && target.object.type === "Identifier"
      && target.object.name === "tools"
      && (target.computed
        ? target.property.type === "Literal" && target.property.value === EXEC_IMAGE_GENERATION_TOOL
        : target.property.name === EXEC_IMAGE_GENERATION_TOOL)) return true;
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) pending.push(child);
      } else if (value?.type) pending.push(value);
    }
  }
  return false;
}

export function imageGenerationCallId(entry) {
  const payload = entry?.payload ?? {};
  const payloadType = String(payload.type ?? "");
  if (entry?.type !== "response_item"
    || !payloadType.endsWith("_call")
    || payloadType.endsWith("_call_output")) return "";
  const callId = String(payload.call_id ?? "").trim();
  const name = String(payload.name ?? "").trim().toLowerCase();
  const input = String(payload.input ?? payload.arguments ?? "");
  return callId && (
    name === "imagegen"
    || name === EXEC_IMAGE_GENERATION_TOOL
    || (name === "exec" && execCallsImageGeneration(input))
  ) ? callId : "";
}

function generatedImagePathsFromText(value) {
  const paths = [];
  const pattern = /Generated images are saved to[\s\S]*?\sas\s+((?:[A-Za-z]:)?(?:\\|\/)[^"\r\n]+?\.(?:png|jpe?g|webp|gif|bmp))/giu;
  for (const match of String(value ?? "").matchAll(pattern)) {
    const candidate = String(match[1] ?? "").replace(/\\\\/gu, "\\").trim();
    if (candidate) paths.push(candidate);
  }
  return [...new Set(paths)];
}

export function rememberCodexCommandOnlyCall(calls, entry, imageCallId) {
  const payload = entry?.payload;
  if (entry?.type !== "response_item" || !String(payload?.type ?? "").endsWith("_call")) return;
  const callId = String(payload.call_id ?? "").trim();
  if (!callId) return;
  if (imageCallId) {
    calls.delete(callId);
    return;
  }
  const name = String(payload.name ?? "").trim().toLowerCase();
  if (!["exec", "exec_command", "write_stdin"].includes(name)) return;
  // The result can arrive after later calls or in a later scan of this file.
  // Preserve the known origin so replay cannot look like a legacy result.
  calls.add(callId);
}

export function generatedImageOutputPaths(entry, commandOnlyCalls) {
  const payload = entry?.payload ?? {};
  if (entry?.type === "event_msg" && payload.type === "item_completed") {
    const item = payload.item;
    if (item?.type !== "Extension" || item.kind !== "image_gen.generation"
      || item.status !== "completed" || item.failure != null) return [];
    const value = String(item.savedPath ?? "").trim();
    return value ? [value] : [];
  }
  if (entry?.type === "event_msg" && payload.type === "image_generation_end") {
    const value = String(payload.saved_path ?? "").trim();
    return value ? [value] : [];
  }
  if (entry?.type !== "response_item" || ![
    "custom_tool_call_output",
    "customToolCallOutput",
    "function_call_output",
    "functionCallOutput",
  ].includes(String(payload.type ?? ""))) return [];
  // Shell output can print complete image-tool fixtures from source files.
  if (commandOnlyCalls.has(String(payload.call_id ?? "").trim())) return [];
  const blocks = Array.isArray(payload.output)
    ? payload.output
    : Array.isArray(payload.content) ? payload.content : [];
  return generatedImagePathsFromText(blocks
    .filter((block) => ["input_text", "output_text", "text"].includes(String(block?.type ?? "")))
    .map((block) => String(block?.text ?? ""))
    .join("\n"));
}

function completedImageGenerationId(entry) {
  const payload = entry?.payload ?? {};
  if (entry?.type !== "event_msg") return "";
  if (payload.type === "item_completed") {
    const item = payload.item;
    if (item?.type !== "Extension" || item.kind !== "image_gen.generation"
      || item.status !== "completed" || item.failure != null) return "";
    const id = String(item.id ?? "").trim();
    return id;
  }
  if (payload.type !== "image_generation_end" || payload.status !== "completed") return "";
  const callId = String(payload.call_id ?? "").trim();
  return callId;
}

const LONG_CONTEXT_USAGE_FIELDS = [
  "longContextInputTokens",
  "longContextCachedInputTokens",
  "longContextCacheWriteInputTokens",
  "longContextOutputTokens",
  "longContextReasoningOutputTokens",
];
const GPT_6_1_LONG_CONTEXT_THRESHOLD = 272_000;

function normalizedRolloutUsage(value, { request = false, model } = {}) {
  const normalize = isGpt62UsageModel(model) ? captureMeasuredTokenUsage : normalizeTokenUsage;
  const usage = normalize({
    inputTokens: value?.input_tokens,
    cachedInputTokens: value?.cached_input_tokens,
    cacheWriteInputTokens: value?.cache_write_input_tokens,
    outputTokens: value?.output_tokens,
    reasoningOutputTokens: value?.reasoning_output_tokens,
    totalTokens: value?.total_tokens,
  });
  if (request && usage.inputTokens > GPT_6_1_LONG_CONTEXT_THRESHOLD) {
    usage.longContextInputTokens = usage.inputTokens;
    usage.longContextCachedInputTokens = usage.cachedInputTokens;
    usage.longContextCacheWriteInputTokens = usage.cacheWriteInputTokens;
    usage.longContextOutputTokens = usage.outputTokens;
    usage.longContextReasoningOutputTokens = usage.reasoningOutputTokens;
  }
  return usage;
}

function preserveRequestPricingUsage(exact, previous) {
  const merged = { ...exact };
  if (!merged.cacheWriteInputTokens && (previous?.cacheWriteInputTokens ?? 0) > 0) {
    merged.cacheWriteInputTokens = previous.cacheWriteInputTokens;
  }
  for (const field of LONG_CONTEXT_USAGE_FIELDS) {
    if ((previous?.[field] ?? 0) > 0) merged[field] = previous[field];
  }
  return merged;
}

function addRequestPricingUsage(exact, request, { includeCacheWrite = false } = {}) {
  const merged = { ...exact };
  if (includeCacheWrite && (request?.cacheWriteInputTokens ?? 0) > 0) {
    merged.cacheWriteInputTokens = (merged.cacheWriteInputTokens ?? 0)
      + request.cacheWriteInputTokens;
  }
  for (const field of LONG_CONTEXT_USAGE_FIELDS) {
    if ((request?.[field] ?? 0) > 0) merged[field] = (merged[field] ?? 0) + request[field];
  }
  return merged;
}

function exactTurnTokenUsage(entry, model) {
  if (entry?.type !== "token_usage_record" || !entryTurnId(entry)) return null;
  const usage = entry.payload?.turn_token_usage;
  if (!usage || !["input_tokens", "cached_input_tokens", "output_tokens", "total_tokens"]
    .every((key) => Number.isSafeInteger(usage[key]) && usage[key] >= 0)) return null;
  return normalizedRolloutUsage(usage, { model });
}

function isoFromEpochSeconds(value) {
  const milliseconds = Number(value) * 1000;
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return "";
  return new Date(milliseconds).toISOString();
}

function timestamp(value) {
  const candidate = String(value ?? "").trim();
  return Number.isFinite(Date.parse(candidate)) ? candidate : "";
}

function codexLimitSamplesFromTokenEvent(entry) {
  const observedAt = timestamp(entry?.timestamp);
  const source = entry?.payload?.rate_limits ?? entry?.rate_limits;
  if (!observedAt || !source || typeof source !== "object") return [];
  const buckets = source.limit_id || source.limitId
    ? [source]
    : Object.values(source.rateLimitsByLimitId ?? source).filter((value) => (
      value && typeof value === "object"
    ));
  const samples = [];
  for (const bucket of buckets) {
    const limitId = String(bucket?.limit_id ?? bucket?.limitId ?? bucket?.limitName ?? "").trim();
    if (!limitId) continue;
    for (const [window, value] of Object.entries(bucket)) {
      if (["limit_id", "limitId", "limitName", "plan_type", "planType"].includes(window)) continue;
      if (!value || typeof value !== "object") continue;
      const usedPercent = Number(value.used_percent ?? value.usedPercent);
      if (!Number.isFinite(usedPercent)) continue;
      samples.push({
        observedAt,
        limitId,
        window,
        windowMinutes: Number(value.window_minutes ?? value.windowDurationMins) || null,
        usedPercent,
        resetsAt: timestamp(value.resets_at ?? value.resetsAt)
          || isoFromEpochSeconds(value.resets_at ?? value.resetsAt),
        planType: String(bucket.plan_type ?? bucket.planType ?? "").trim(),
      });
    }
  }
  return mergeUsageLimitSamples(samples);
}

function isFinalAssistantItem(entry, turnId) {
  if (entry?.type !== "response_item" || entryTurnId(entry) !== turnId) return false;
  const payload = entry.payload;
  return payload?.type === "message"
    && payload?.role === "assistant"
    && ["final", "final_answer", "finalAnswer"].includes(String(payload?.phase ?? ""));
}

function messageText(payload) {
  if (!Array.isArray(payload?.content)) return String(payload?.text ?? "").trim();
  return payload.content
    .map((item) => String(item?.text ?? item?.input_text ?? item?.output_text ?? "").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

function lifecycleTerminalStatus(value, payload) {
  if (value === "task_complete") return payload?.error ? "failed" : "completed";
  if (value === "turn_aborted") return "aborted";
  if (["turn_cancelled", "task_cancelled"].includes(value)) return "cancelled";
  if (["turn_failed", "task_failed"].includes(value)) return "failed";
  return "";
}

function acceptUserOperationIdentity(turn, entry) {
  if (!turn) return;
  const payload = entry?.payload;
  const clientId = String(payload?.client_id ?? payload?.clientUserMessageId ?? "").trim();
  if (clientId) turn.clientUserMessageId = clientId;
  if (entry?.type === "response_item" && payload?.type === "message" && payload?.role === "user") {
    turn.prompt ||= displayUserPrompt(messageText(payload));
  }
}

function patchInputFiles(value, workspaceRoot = "") {
  const files = [];
  const text = String(value ?? "");
  for (const match of text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu)) {
    const candidate = String(match[1] ?? "").trim();
    if (!candidate) continue;
    files.push(path.isAbsolute(candidate)
      ? path.resolve(candidate)
      : workspaceRoot
        ? path.resolve(workspaceRoot, candidate)
        : candidate);
  }
  return files;
}

function normalizedApplyPatch(value) {
  const text = String(value ?? "").trim();
  if (!text.startsWith("*** Begin Patch") || !text.endsWith("*** End Patch")) return "";
  return text;
}

function availableSkillNames(value) {
  const text = String(value ?? "");
  const heading = /^### Available skills\s*$/mu.exec(text);
  if (!heading) return [];
  const section = text.slice(heading.index + heading[0].length).split(/^###?\s/mu, 1)[0];
  return [...section.matchAll(/^- ([A-Za-z0-9][A-Za-z0-9_.:-]*):\s+\S/gmu)]
    .map((match) => match[1]);
}

function explicitSkillNames(value, knownSkills) {
  const names = new Set();
  for (const match of String(value ?? "").matchAll(/(?:^|[\s([{])\$([A-Za-z0-9][A-Za-z0-9_.:-]*)/gu)) {
    if (knownSkills.has(match[1])) names.add(match[1]);
  }
  return [...names];
}

function trustedSkillCatalogPath(value) {
  return /(?:^|\/)(?:skills|[^/]+_skills)(?:\/|$)/iu.test(value);
}

function explicitSkillFileRead(entry, source, matchIndex) {
  const toolName = String(
    entry?.payload?.name
    ?? entry?.payload?.invocation?.tool
    ?? "",
  ).trim();
  if (/^(?:read_file|read_text_file)$/iu.test(toolName)) return true;
  const prefix = source.slice(Math.max(0, matchIndex - 512), matchIndex);
  return /(?:\bGet-Content\b|\bcat\s+(?:-[A-Za-z]+\s+)*|\breadFile(?:Sync)?\s*\()/iu.test(prefix);
}

function skillReads(entry, knownSkills) {
  const sources = [];
  if (entry?.type === "response_item"
    && ["custom_tool_call", "function_call"].includes(entry.payload?.type)) {
    sources.push(entry.payload?.input, entry.payload?.arguments);
  }
  if (entry?.type === "event_msg" && entry.payload?.type === "mcp_tool_call_end") {
    sources.push(entry.payload?.invocation?.arguments);
  }
  const names = new Set();
  for (const source of sources) {
    const text = (typeof source === "string" ? source : JSON.stringify(source ?? ""))
      .replaceAll("\\", "/")
      .replace(/\/{2,}/gu, "/");
    for (const match of text.matchAll(/(?:^|\/)([^/"']+)\/SKILL\.md\b/giu)) {
      const directoryName = match[1];
      const resolved = [...knownSkills].find((name) => (
        name === directoryName || name.endsWith(`:${directoryName}`)
      ));
      if (resolved && explicitSkillFileRead(entry, text, match.index)) {
        names.add(resolved);
      } else if (/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(directoryName)
        && trustedSkillCatalogPath(text.slice(0, match.index + match[0].length))
        && explicitSkillFileRead(entry, text, match.index)) {
        names.add(directoryName);
      }
    }
  }
  return [...names];
}

function completedMcpCall(entry) {
  if (entry?.type !== "event_msg" || entry.payload?.type !== "mcp_tool_call_end") return null;
  const callId = String(entry.payload?.call_id ?? "").trim();
  if (!callId) return null;
  const invocation = entry.payload?.invocation ?? {};
  const result = entry.payload?.result;
  return {
    id: callId,
    server: String(invocation.server ?? "").trim(),
    tool: String(invocation.tool ?? "").trim(),
    status: result?.Err != null || result?.isError === true ? "failed" : "completed",
  };
}

function subagentActivity(entry) {
  if (entry?.type !== "event_msg" || entry.payload?.type !== "sub_agent_activity") return null;
  const childThreadId = String(entry.payload?.agent_thread_id ?? "").trim();
  if (!childThreadId || String(entry.payload?.kind ?? "") !== "started") return null;
  return {
    threadId: childThreadId,
    eventId: String(entry.payload?.event_id ?? "").trim(),
    agentPath: String(entry.payload?.agent_path ?? "").trim(),
    occurredAt: Number(entry.payload?.occurred_at_ms) || 0,
  };
}

function activityTurnId(entry, activeTurnIds, latestResponseTurnId = "") {
  const exact = entryTurnId(entry);
  if (exact) return exact;
  if (latestResponseTurnId) return latestResponseTurnId;
  return activeTurnIds.size === 1 ? [...activeTurnIds][0] : "";
}

function createTurnAccumulator(turnId) {
  const requestedTurnId = String(turnId ?? "").trim();
  if (!requestedTurnId) throw new Error("Codex turn id is required");

  const activeTurnIds = new Set();
  let latestResponseTurnId = "";
  let usage = emptyTokenUsage();
  let exactUsageReported = false;
  let exactCacheWriteReported = false;
  let reported = false;
  let started = false;
  let terminal = false;
  let finalAnswerIndex = -1;
  let terminalAnswerSeen = false;
  let finalTokenIndex = -1;
  let finalAnswer = "";
  let responseAnnotationReferences = [];
  let startedAt = "";
  let completedAt = "";
  let limitSamples = [];
  let prompt = "";
  const prompts = [];
  let status = "";
  let terminalFailureCode = null;
  let workspaceRoot = "";
  let latestModel = "";
  let latestServiceTier = "default";
  let model = "";
  let serviceTier = "default";
  let index = -1;
  const changedFiles = new Set();
  const knownSkills = new Set();
  const skillsUsed = new Set();
  const mcpCalls = new Map();
  const patches = [];
  const imageGenerationCalls = new Map();
  const commandOnlyCalls = new Set();
  const completedImageGenerationCalls = new Set();
  const generatedImageSources = new Set();
  const spawnedSubagents = new Map();
  const userOperation = {};

  const accept = (entry) => {
    index += 1;
    if (entry?.type === "session_meta") {
      workspaceRoot ||= String(entry.payload?.cwd ?? "").trim();
    }
    if (entry?.type === "response_item"
      && entry.payload?.type === "message"
      && ["developer", "system"].includes(entry.payload?.role)) {
      for (const name of availableSkillNames(messageText(entry.payload))) knownSkills.add(name);
    }
    if (entry?.type === "event_msg" && entry.payload?.type === "thread_settings_applied") {
      latestModel = String(entry.payload?.thread_settings?.model ?? latestModel).trim();
      latestServiceTier = String(
        entry.payload?.thread_settings?.service_tier ?? latestServiceTier,
      ).trim() || "default";
    }
    const lifecycle = entry?.type === "event_msg" ? String(entry.payload?.type ?? "") : "";
    const lifecycleTurnId = lifecycle ? String(entry.payload?.turn_id ?? "").trim() : "";
    if (lifecycle === "task_started" && lifecycleTurnId) {
      activeTurnIds.add(lifecycleTurnId);
      if (lifecycleTurnId === requestedTurnId) {
        started = true;
        startedAt ||= String(entry?.timestamp ?? "");
      }
    } else if (lifecycleTerminalStatus(lifecycle, entry.payload) && lifecycleTurnId) {
      activeTurnIds.delete(lifecycleTurnId);
      if (lifecycleTurnId === requestedTurnId) {
        terminal = true;
        completedAt ||= String(entry?.timestamp ?? "");
        status = lifecycleTerminalStatus(lifecycle, entry.payload);
        terminalFailureCode = codexTerminalFailureCode(entry.payload, status);
        const terminalProjection = codexAssistantResponseProjection(entry.payload?.last_agent_message);
        const terminalAnswer = terminalProjection.text.trim();
        if (terminalAnswer && !finalAnswer) {
          finalAnswer = terminalAnswer;
          responseAnnotationReferences = terminalProjection.responseAnnotationReferences;
          terminalAnswerSeen = true;
        }
      }
    }
    if (lifecycle === "patch_apply_end" && lifecycleTurnId === requestedTurnId) {
      for (const file of Object.keys(entry.payload?.changes ?? {})) {
        if (String(file).trim()) changedFiles.add(String(file).trim());
      }
    }

    const exactTurnId = entryTurnId(entry);
    if (exactTurnId === requestedTurnId) acceptUserOperationIdentity(userOperation, entry);
    const exactUsage = exactTurnTokenUsage(entry, model || latestModel);
    if (exactUsage && exactTurnId === requestedTurnId) {
      usage = preserveRequestPricingUsage(exactUsage, usage);
      exactUsageReported = true;
      exactCacheWriteReported = (exactUsage.cacheWriteInputTokens ?? 0) > 0;
      reported = true;
      finalTokenIndex = index;
      latestResponseTurnId = exactTurnId;
    }
    if (exactTurnId && ["response_item", "turn_context"].includes(String(entry?.type ?? ""))) {
      latestResponseTurnId = exactTurnId;
      if (exactTurnId === requestedTurnId) started = true;
    }
    if (entry?.type === "turn_context" && exactTurnId === requestedTurnId) {
      model = String(entry.payload?.model ?? latestModel).trim();
      serviceTier = String(entry.payload?.service_tier ?? latestServiceTier).trim() || "default";
    }
    const imageCallId = imageGenerationCallId(entry);
    rememberCodexCommandOnlyCall(commandOnlyCalls, entry, imageCallId);
    if (imageCallId && exactTurnId) {
      rememberImageGenerationCallOwner(imageGenerationCalls, imageCallId, exactTurnId);
    }
    const completedImageId = completedImageGenerationId(entry);
    if (completedImageId) {
      const callId = String(entry.payload?.call_id ?? "").trim();
      const attributedTurnId = exactTurnId
        || imageGenerationCallOwnerTurnId(imageGenerationCalls, callId);
      if (attributedTurnId === requestedTurnId) {
        completedImageGenerationCalls.add(completedImageId);
      }
    }
    const generatedPaths = generatedImageOutputPaths(entry, commandOnlyCalls);
    if (generatedPaths.length) {
      const callId = String(entry.payload?.call_id ?? "").trim();
      const attributedTurnId = exactTurnId
        || imageGenerationCallOwnerTurnId(imageGenerationCalls, callId);
      if (attributedTurnId === requestedTurnId) {
        for (const generatedPath of generatedPaths) generatedImageSources.add(generatedPath);
        consumeImageGenerationCallOwner(imageGenerationCalls, callId, attributedTurnId);
      }
    }
    const spawned = subagentActivity(entry);
    if (spawned && activityTurnId(entry, activeTurnIds, latestResponseTurnId) === requestedTurnId) {
      spawnedSubagents.set(spawned.threadId, spawned);
    }
    if (exactTurnId === requestedTurnId) {
      for (const name of skillReads(entry, knownSkills)) skillsUsed.add(name);
    }
    const mcpCall = completedMcpCall(entry);
    if (mcpCall) {
      const attributedTurnId = String(entry.payload?.turn_id ?? "").trim()
        || latestResponseTurnId
        || (activeTurnIds.size === 1 ? [...activeTurnIds][0] : "");
      if (attributedTurnId === requestedTurnId) mcpCalls.set(mcpCall.id, mcpCall);
    }
    if (entry?.type === "response_item"
      && exactTurnId === requestedTurnId
      && entry.payload?.type === "message"
      && entry.payload?.role === "user") {
      const rawPrompt = messageText(entry.payload);
      const candidate = displayUserPrompt(rawPrompt);
      if (candidate) {
        prompt ||= candidate;
        prompts.push(candidate);
      }
      for (const name of explicitSkillNames(rawPrompt, knownSkills)) skillsUsed.add(name);
    }
    if (entry?.type === "response_item"
      && exactTurnId === requestedTurnId
      && entry.payload?.type === "custom_tool_call"
      && entry.payload?.name === "apply_patch") {
      for (const file of patchInputFiles(entry.payload.input, workspaceRoot)) changedFiles.add(file);
      const patch = normalizedApplyPatch(entry.payload.input);
      if (patch) patches.push(patch);
    }
    if (isFinalAssistantItem(entry, requestedTurnId)) {
      finalAnswerIndex = index;
      const projection = codexAssistantResponseProjection(messageText(entry.payload));
      finalAnswer = projection.text.trim() || finalAnswer;
      if (projection.responseAnnotationReferences.length) {
        responseAnnotationReferences = projection.responseAnnotationReferences;
      }
    }

    if (entry?.type !== "event_msg" || entry.payload?.type !== "token_count") return;
    const attributedTurnId = latestResponseTurnId
      || (activeTurnIds.size === 1 ? [...activeTurnIds][0] : "");
    if (attributedTurnId === requestedTurnId) {
      const requestUsage = normalizedRolloutUsage(entry.payload?.info?.last_token_usage, {
        request: true, model: model || latestModel,
      });
      if (!exactUsageReported) {
        usage = reported ? addTokenUsage(usage, requestUsage) : requestUsage;
      } else {
        usage = addRequestPricingUsage(usage, requestUsage, {
          includeCacheWrite: !exactCacheWriteReported,
        });
      }
      limitSamples = mergeUsageLimitSamples(limitSamples, codexLimitSamplesFromTokenEvent(entry));
      reported = true;
      finalTokenIndex = index;
    }
    latestResponseTurnId = "";
  };

  const result = () => {
    const imageGenerationCount = completedImageGenerationCalls.size;
    return {
      turnId: requestedTurnId,
      ...(userOperation.clientUserMessageId ? { clientUserMessageId: userOperation.clientUserMessageId } : {}),
      serviceUsageKind: isCodexContextProbeClientId(userOperation.clientUserMessageId)
        ? "context-probe" : "",
      usage,
      reported,
      started,
      terminal,
      finalAnswerSeen: finalAnswerIndex >= 0 || terminalAnswerSeen,
      finalAnswer,
      responseAnnotationReferences,
      finalTokenSeen: terminalAnswerSeen || finalAnswerIndex < 0
        ? reported
        : finalTokenIndex > finalAnswerIndex,
      startedAt,
      completedAt,
      ...(terminalFailureCode ? { terminalFailureCode } : {}),
      prompt,
      prompts,
      changedFiles: [...changedFiles],
      diff: patches.join("\n\n"),
      skillsUsed: [...skillsUsed],
      mcpCalls: [...mcpCalls.values()],
      spawnedSubagents: [...spawnedSubagents.values()],
      toolMetricsKnown: true,
      imageGenerationCount,
      generatedImageSources: [...generatedImageSources].map((value) => ({
        type: "generated-path",
        value,
      })),
      estimatedCredits: imageGenerationCount * IMAGE_GENERATION_ESTIMATE_CREDITS,
      estimateKind: imageGenerationCount > 0 ? "imagegen-default" : "",
      limitSamples,
      model: model || latestModel,
      serviceTier,
      status: status || (terminal ? "completed" : started ? "inProgress" : ""),
    };
  };

  return { accept, result };
}

export function codexTurnUsageFromJsonl(text, turnId) {
  const accumulator = createTurnAccumulator(turnId);
  for (const { value } of parsedEntries(text)) accumulator.accept(value);
  return accumulator.result();
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DEFAULT_ROLLOUT_TAIL_BYTES = 64 * 1024 * 1024;
const DEFAULT_TERMINAL_TAIL_BYTES = 16 * 1024 * 1024;
const DEFAULT_TURN_START_SEARCH_BYTES = 1024 * 1024;
const TURN_START_MARKER = Buffer.from("task_started");
const JSON_UNICODE_ESCAPE = Buffer.from("\\u");

export async function readCodexRolloutTail(transcriptPath, {
  openImpl = open,
  maxBytes = DEFAULT_ROLLOUT_TAIL_BYTES,
} = {}) {
  const handle = await openImpl(transcriptPath, "r");
  try {
    const info = await handle.stat();
    const length = Math.min(info.size, Math.max(1, Number(maxBytes) || DEFAULT_ROLLOUT_TAIL_BYTES));
    const position = Math.max(0, info.size - length);
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    let text = buffer.subarray(0, bytesRead).toString("utf8");
    if (position > 0) {
      const firstLineEnd = text.indexOf("\n");
      text = firstLineEnd >= 0 ? text.slice(firstLineEnd + 1) : "";
    }
    return text;
  } finally {
    await handle.close();
  }
}

export function findCodexTurnStartOffsetFromTail(transcriptPath, turnId, options) {
  return findCodexTurnsStartOffsetFromTail(transcriptPath, [turnId], options);
}

// Return the earliest of the requested turns' latest starts, or zero if any is missing.
export async function findCodexTurnsStartOffsetFromTail(transcriptPath, turnIds, {
  openImpl = open,
  handle: openHandle = null,
  endOffset,
  minOffset = 0,
  maxRecordBytes = Infinity,
  onRead,
  onTurnStart,
  chunkBytes = DEFAULT_TURN_START_SEARCH_BYTES,
} = {}) {
  const remaining = new Set(turnIds.map(id => String(id ?? "").trim()));
  if (!remaining.size || remaining.has("")) throw new Error("Codex turn id is required");
  const handle = openHandle ?? await openImpl(transcriptPath, "r");
  try {
    const info = await handle.stat();
    const requestedChunkBytes = Math.max(1, Number(chunkBytes) || DEFAULT_TURN_START_SEARCH_BYTES);
    let cursor = Math.min(info.size, endOffset ?? info.size);
    const rightParts = [];
    let rightBytes = 0;
    let discardedRight = false;

    while (cursor > minOffset) {
      const start = Math.max(minOffset, cursor - requestedChunkBytes);
      const buffer = Buffer.allocUnsafe(cursor - start);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const current = await handle.read(
          buffer,
          bytesRead,
          buffer.length - bytesRead,
          start + bytesRead,
        );
        if (!current.bytesRead) break;
        bytesRead += current.bytesRead;
      }
      onRead?.(bytesRead);
      const chunk = buffer.subarray(0, bytesRead);
      const firstNewline = chunk.indexOf(0x0a);
      cursor = start;
      if (start > 0 && firstNewline < 0) {
        // A long record can span many chunks. Keep views until the left
        // boundary is known so each byte is copied at most once.
        if (rightBytes + chunk.length > maxRecordBytes) {
          discardedRight = true;
          rightParts.length = 0;
          rightBytes = 0;
        } else if (chunk.length && !discardedRight) {
          rightParts.push(chunk);
          rightBytes += chunk.length;
        }
        continue;
      }

      const completeStart = start > 0 ? firstNewline + 1 : 0;
      // Skip complete lines with no possible marker. A line crossing the right
      // boundary still needs inspection because the marker itself can be split.
      const mayContainStart = chunk.includes(TURN_START_MARKER, completeStart)
        || chunk.includes(JSON_UNICODE_ESCAPE, completeStart);
      let lineEnd = chunk.length;
      while (discardedRight || rightBytes > 0 || (mayContainStart && lineEnd > completeStart)) {
        const newline = lineEnd > 0 ? chunk.lastIndexOf(0x0a, lineEnd - 1) : -1;
        const lineStart = Math.max(completeStart, newline + 1);
        const fragment = chunk.subarray(lineStart, lineEnd);
        let line = fragment;
        const oversized = discardedRight || fragment.length + rightBytes > maxRecordBytes;
        discardedRight = false;
        if (rightBytes) {
          if (!oversized) {
            rightParts.push(fragment);
            line = Buffer.concat(rightParts.reverse(), fragment.length + rightBytes);
          }
          rightParts.length = 0;
          rightBytes = 0;
        }
        // An escaped JSON key or value can still contain the lifecycle marker.
        if (!oversized && (line.includes(TURN_START_MARKER) || line.includes(JSON_UNICODE_ESCAPE))) {
          try {
            const entry = JSON.parse(line.toString("utf8"));
            if (entry?.type === "event_msg" && entry.payload?.type === "task_started") {
              const id = String(entry.payload.turn_id ?? "").trim();
              onTurnStart?.(id, start + lineStart);
              if (remaining.delete(id) && !remaining.size) return start + lineStart;
            }
          } catch {
            // Continue toward the beginning; only complete JSONL records are candidates.
          }
        }
        if (newline < completeStart) break;
        lineEnd = newline;
      }

      if (start > 0 && firstNewline > 0) {
        rightParts.push(chunk.subarray(0, firstNewline));
        rightBytes = firstNewline;
      }
    }
    return 0;
  } finally {
    if (!openHandle) await handle.close();
  }
}

export function codexRecentTerminalTurnsFromJsonl(text) {
  const values = new Map();
  for (const { value: entry } of parsedEntries(text)) {
    const lifecycle = entry?.type === "event_msg" ? String(entry.payload?.type ?? "") : "";
    const status = lifecycleTerminalStatus(lifecycle, entry.payload);
    const turnId = String(entry?.payload?.turn_id ?? "").trim();
    if (!status || !turnId) continue;
    values.set(turnId, {
      turnId,
      status,
      completedAt: String(entry?.timestamp ?? ""),
    });
  }
  return [...values.values()].slice(-16);
}

export async function readCodexRecentTerminalTurns(transcriptPath, {
  readTailImpl = readCodexRolloutTail,
  maxBytes = DEFAULT_TERMINAL_TAIL_BYTES,
} = {}) {
  return codexRecentTerminalTurnsFromJsonl(
    await readTailImpl(transcriptPath, { maxBytes }),
  );
}

async function scanJsonlChunks(input, acceptEntry, byteLimit = Number.POSITIVE_INFINITY, {
  signal, onRead, acceptBytes,
} = {}) {
  let pendingParts = [];
  let pendingLength = 0;
  let bytesRead = 0;

  const acceptLine = (buffer, start, end) => {
    if (end === start || (end === start + 1 && buffer[start] === 0x0d)) return;
    if (acceptBytes && !acceptBytes(buffer.subarray(start, end))) return;
    try {
      const entry = JSON.parse(buffer.toString("utf8", start, end));
      if (acceptBytes) acceptEntry(entry, buffer.subarray(start, end));
      else acceptEntry(entry);
    } catch {
      // Ignore one malformed complete line without losing later JSONL records.
    }
  };

  for await (const chunk of input) {
    onRead?.(Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk));
    if (signal) await setImmediate(undefined, { signal });
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytesRead += buffer.length;
    let start = 0;
    let newline = buffer.indexOf(0x0a, start);
    while (newline >= 0) {
      if (pendingLength) {
        pendingParts.push(buffer.subarray(start, newline));
        pendingLength += newline - start;
        acceptLine(Buffer.concat(pendingParts, pendingLength), 0, pendingLength);
        pendingParts = [];
        pendingLength = 0;
      } else {
        acceptLine(buffer, start, newline);
      }
      start = newline + 1;
      newline = buffer.indexOf(0x0a, start);
    }
    if (start < buffer.length) {
      const part = buffer.subarray(start);
      pendingParts.push(part);
      pendingLength += part.length;
    }
    if (bytesRead - pendingLength >= byteLimit) break;
  }

  return {
    bytesRead,
    pending: pendingParts.length === 1
      ? pendingParts[0]
      : Buffer.concat(pendingParts, pendingLength),
  };
}

const ATTACHMENT_RECOVERY_RECORD_MARKERS = [
  "task_started", "task_complete", "turn_aborted", "imagegen", "image_generation_end",
  '"exec"', '"exec_command"', '"write_stdin"',
  "image_gen.generation", "custom_tool_call_output", "customToolCallOutput",
  "function_call_output", "functionCallOutput", "\\u",
].map(value => Buffer.from(value));

export async function scanCodexAttachmentRecoveryRollout(input, state) {
  const { turns, owners, resolvedImageResults, commandOnlyCalls } = state;
  const ensureTurn = id => {
    if (!turns.has(id)) turns.set(id, {
      started: false, status: "", completed: new Set(), paths: new Set(), pending: new Set(),
    });
    return turns.get(id);
  };
  const accept = (entry, bytes) => {
    const lifecycle = entry?.type === "event_msg" ? entry.payload?.type : "";
    const lifecycleId = lifecycle ? String(entry.payload?.turn_id ?? "").trim() : "";
    if (lifecycleId && lifecycle === "task_started") ensureTurn(lifecycleId).started = true;
    const status = lifecycleTerminalStatus(lifecycle, entry?.payload);
    if (lifecycleId && status) ensureTurn(lifecycleId).status = status;

    const exactId = entryTurnId(entry);
    const callStarted = imageGenerationCallId(entry);
    rememberCodexCommandOnlyCall(commandOnlyCalls, entry, callStarted);
    if (callStarted && exactId) {
      rememberImageGenerationCallOwner(owners, callStarted, exactId);
      ensureTurn(exactId).pending.add(callStarted);
    }
    const completedId = completedImageGenerationId(entry);
    const paths = generatedImageOutputPaths(entry, commandOnlyCalls);
    if (!completedId && !paths.length) return;
    const callId = String(entry.payload?.call_id ?? "").trim();
    const ownerId = exactId || imageGenerationCallOwnerTurnId(owners, callId);
    const digest = callId && createHash("sha256").update(bytes).digest("hex");
    const previousOwner = digest && resolvedImageResults.get(digest);
    if (previousOwner) {
      if ((ownerId && ownerId !== previousOwner) || (!ownerId && owners.has(callId))) state.ambiguousImage = true;
      return;
    }
    if (!ownerId) {
      state.ambiguousImage = true;
      return;
    }
    const turn = ensureTurn(ownerId);
    if (digest) resolvedImageResults.set(digest, ownerId);
    if (completedId) turn.completed.add(completedId);
    for (const file of paths) turn.paths.add(file);
    if (paths.length) {
      consumeImageGenerationCallOwner(owners, callId, ownerId);
      turn.pending.delete(callId);
    }
  };
  return scanJsonlChunks(input, accept, Number.POSITIVE_INFINITY, {
    acceptBytes: line => ATTACHMENT_RECOVERY_RECORD_MARKERS.some(marker => line.includes(marker)),
  });
}

export async function scanCodexTerminalEventsFromOffset(transcriptPath, {
  startOffset = 0,
  maxBytes = Number.POSITIVE_INFINITY,
  rolloutId = "",
  initialActiveTurns = [],
  createReadStreamImpl = createReadStream,
} = {}) {
  const terminals = new Map();
  const activeTurns = new Map((initialActiveTurns ?? []).flatMap((turn) => {
    const turnId = String(turn?.turnId ?? "").trim();
    return turnId ? [[turnId, {
      turnId,
      startedAt: String(turn?.startedAt ?? ""),
      lastActivityAt: String(turn?.lastActivityAt ?? turn?.startedAt ?? ""),
      ...(turn?.prompt ? { prompt: turn.prompt } : {}),
      ...(turn?.clientUserMessageId ? { clientUserMessageId: turn.clientUserMessageId } : {}),
    }]] : [];
  }));
  const start = Math.max(0, Number(startOffset) || 0);
  const input = createReadStreamImpl(transcriptPath, { start });
  let rolloutCreatedAt = uuidV7TimestampMs(rolloutId);
  const byteLimit = Number.isFinite(Number(maxBytes))
    ? Math.max(1, Number(maxBytes))
    : Number.POSITIVE_INFINITY;

  function acceptEntry(entry) {
    if (!rolloutCreatedAt && entry?.type === "session_meta") {
      rolloutCreatedAt = uuidV7TimestampMs(entry?.payload?.id);
    }
    const lifecycle = entry?.type === "event_msg"
      ? String(entry.payload?.type ?? "")
      : "";
    const timestamp = String(entry?.timestamp ?? "");
    const turnId = String(
      entry?.payload?.turn_id
      ?? entry?.payload?.internal_chat_message_metadata_passthrough?.turn_id
      ?? "",
    ).trim();
    if (!turnId) return;
    const turnCreatedAt = uuidV7TimestampMs(turnId);
    if (rolloutCreatedAt > 0 && turnCreatedAt > 0 && turnCreatedAt < rolloutCreatedAt) return;
    if (lifecycle === "task_started") {
      activeTurns.set(turnId, {
        turnId,
        startedAt: timestamp,
        lastActivityAt: timestamp,
      });
      return;
    }
    const active = activeTurns.get(turnId);
    if (active) {
      active.lastActivityAt = timestamp;
      acceptUserOperationIdentity(active, entry);
    }
    const status = lifecycleTerminalStatus(lifecycle, entry.payload);
    if (!status) return;
    activeTurns.delete(turnId);
    terminals.set(turnId, {
      turnId,
      status,
      completedAt: String(entry?.timestamp ?? ""),
    });
  }

  const { bytesRead, pending } = await scanJsonlChunks(input, acceptEntry, byteLimit);

  if (pending.length) {
    try {
      acceptEntry(JSON.parse(pending.toString("utf8").replace(/\r$/u, "")));
      return {
        terminals: [...terminals.values()],
        activeTurns: [...activeTurns.values()],
        nextOffset: start + bytesRead,
      };
    } catch {
      // Preserve an incomplete final JSONL record for the next audit.
    }
  }

  return {
    terminals: [...terminals.values()],
    activeTurns: [...activeTurns.values()],
    nextOffset: start + bytesRead - pending.length,
  };
}

export async function scanCodexTurnJsonl(transcriptPath, turnId, {
  createReadStreamImpl = createReadStream,
} = {}) {
  const accumulator = createTurnAccumulator(turnId);
  const input = createReadStreamImpl(transcriptPath, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line) continue;
      try {
        accumulator.accept(JSON.parse(line));
      } catch {
        // A corrupt or partially flushed line must not discard the rest of a large rollout.
      }
    }
  } finally {
    lines.close();
  }
  return accumulator.result();
}

function createHistoricalTurn(turnId) {
  return {
    turnId,
    usage: emptyTokenUsage(),
    exactCacheWriteReported: false,
    reported: false,
    started: false,
    terminal: false,
    finalAnswer: "",
    responseAnnotationReferences: [],
    startedAt: "",
    completedAt: "",
    lastActivityAt: "",
    prompt: "",
    prompts: [],
    changedFiles: new Set(),
    patches: [],
    skillsUsed: new Set(),
    mcpCalls: new Map(),
    spawnedSubagents: new Map(),
    imageGenerationCalls: new Set(),
    generatedImageSources: new Set(),
    estimatedCredits: 0,
    estimateKind: "",
    model: "",
    serviceTier: "default",
    status: "",
    contextCompacted: false,
    hasOwnTurnContent: false,
    limitSamples: [],
  };
}

function restoreHistoricalTurn(value) {
  const turnId = String(value?.turnId ?? "").trim();
  if (!turnId) return null;
  return {
    ...createHistoricalTurn(turnId),
    ...value,
    turnId,
    usage: {
      ...emptyTokenUsage(),
      ...(value?.usage ?? {}),
    },
    prompts: Array.isArray(value?.prompts) ? [...value.prompts] : [],
    changedFiles: new Set(value?.changedFiles ?? []),
    patches: Array.isArray(value?.patches) ? [...value.patches] : [],
    skillsUsed: new Set(value?.skillsUsed ?? []),
    mcpCalls: new Map((value?.mcpCalls ?? []).flatMap((call) => (
      call?.id ? [[String(call.id), call]] : []
    ))),
    spawnedSubagents: new Map((value?.spawnedSubagents ?? []).flatMap((spawned) => (
      spawned?.threadId ? [[String(spawned.threadId), spawned]] : []
    ))),
    imageGenerationCalls: new Set(value?.imageGenerationCalls ?? []),
    generatedImageSources: new Set((value?.generatedImageSources ?? []).flatMap((source) => {
      const candidate = typeof source === "string"
        ? source
        : source?.type === "generated-path" ? source.value : "";
      const normalized = String(candidate ?? "").trim();
      return normalized ? [normalized] : [];
    })),
    limitSamples: mergeUsageLimitSamples(value?.limitSamples),
  };
}

function historicalTurnResult(turn, latestModel, latestServiceTier) {
  const imageGenerationCount = turn.imageGenerationCalls.size;
  const compactionOnly = turn.contextCompacted
    && !turn.hasOwnTurnContent
    && !turn.prompt
    && !turn.finalAnswer
    && !turn.changedFiles.size
    && !turn.patches.length
    && !turn.mcpCalls.size
    && !turn.spawnedSubagents.size
    && !turn.imageGenerationCalls.size
    && !turn.generatedImageSources.size;
  return {
    ...turn,
    changedFiles: [...turn.changedFiles],
    diff: turn.patches.join("\n\n"),
    skillsUsed: [...turn.skillsUsed],
    mcpCalls: [...turn.mcpCalls.values()],
    spawnedSubagents: [...turn.spawnedSubagents.values()],
    imageGenerationCalls: [...turn.imageGenerationCalls],
    generatedImageSources: [...turn.generatedImageSources].map((value) => ({
      type: "generated-path",
      value,
    })),
    toolMetricsKnown: true,
    imageGenerationCount,
    estimatedCredits: imageGenerationCount * IMAGE_GENERATION_ESTIMATE_CREDITS,
    estimateKind: imageGenerationCount > 0 ? "imagegen-default" : "",
    model: turn.model || latestModel,
    serviceTier: turn.serviceTier || latestServiceTier,
    compactionOnly,
    serviceUsageKind: compactionOnly ? "context-compaction"
      : isCodexContextProbeClientId(turn.clientUserMessageId)
        ? "context-probe" : "",
  };
}

/**
 * Streams a rollout or one bounded byte range and returns its native turns.
 * resumeState carries unfinished turns across byte checkpoints; the caller
 * still decides whether a turn is inherited parent history because that needs
 * the session/thread relationship.
 */
export async function scanCodexHistoricalRollout(transcriptPath, {
  startOffset = 0,
  maxBytes = Number.POSITIVE_INFINITY,
  resumeState = null,
  createReadStreamImpl = createReadStream,
} = {}) {
  const restoredTurns = (resumeState?.turns ?? [])
    .map(restoreHistoricalTurn)
    .filter(Boolean);
  const turns = new Map(restoredTurns.map((turn) => [turn.turnId, turn]));
  const activeTurnIds = new Set(resumeState?.activeTurnIds ?? restoredTurns.map((turn) => turn.turnId));
  const imageGenerationCalls = restoredImageGenerationCallOwners(
    resumeState?.imageGenerationCalls,
  );
  const commandOnlyCalls = new Set(resumeState?.commandOnlyCalls ?? []);
  const observedGeneratedImages = new Map();
  const knownSkills = new Set(resumeState?.knownSkills ?? []);
  let latestResponseTurnId = String(resumeState?.latestResponseTurnId ?? "").trim();
  let latestStartedTurnId = String(resumeState?.latestStartedTurnId ?? "").trim();
  let latestModel = String(resumeState?.latestModel ?? "").trim();
  let latestServiceTier = String(resumeState?.latestServiceTier ?? "default").trim() || "default";
  let workspaceRoot = String(resumeState?.workspaceRoot ?? "").trim();
  let session = resumeState?.session ?? null;

  const ensureTurn = (turnId) => {
    const normalized = String(turnId ?? "").trim();
    if (!normalized) return null;
    if (!turns.has(normalized)) turns.set(normalized, createHistoricalTurn(normalized));
    return turns.get(normalized);
  };
  const touch = (turn, timestamp) => {
    if (!turn) return;
    const value = String(timestamp ?? "").trim();
    if (value) turn.lastActivityAt = value;
  };

  const accept = (entry) => {
    const timestamp = String(entry?.timestamp ?? "").trim();
    if (entry?.type === "session_meta") {
      workspaceRoot ||= String(entry.payload?.cwd ?? "").trim();
      const rolloutSession = codexRolloutSession(entry, transcriptPath);
      session ||= rolloutSession ? {
        threadId: rolloutSession.threadId,
        parentThreadId: rolloutSession.parentThreadId,
        workspaceRoot,
        createdAt: rolloutSession.createdAt || timestamp,
        source: rolloutSession.source,
      } : null;
    }
    if (entry?.type === "response_item"
      && entry.payload?.type === "message"
      && ["developer", "system"].includes(entry.payload?.role)) {
      for (const name of availableSkillNames(messageText(entry.payload))) knownSkills.add(name);
    }
    if (entry?.type === "event_msg" && entry.payload?.type === "thread_settings_applied") {
      latestModel = String(entry.payload?.thread_settings?.model ?? latestModel).trim();
      latestServiceTier = String(
        entry.payload?.thread_settings?.service_tier ?? latestServiceTier,
      ).trim() || "default";
    }

    const lifecycle = entry?.type === "event_msg" ? String(entry.payload?.type ?? "") : "";
    const lifecycleTurnId = lifecycle ? String(entry.payload?.turn_id ?? "").trim() : "";
    if (lifecycle === "task_started" && lifecycleTurnId) {
      const turn = ensureTurn(lifecycleTurnId);
      activeTurnIds.add(lifecycleTurnId);
      latestStartedTurnId = lifecycleTurnId;
      turn.started = true;
      turn.startedAt ||= timestamp;
      touch(turn, timestamp);
    } else if (lifecycleTerminalStatus(lifecycle, entry.payload) && lifecycleTurnId) {
      const turn = ensureTurn(lifecycleTurnId);
      activeTurnIds.delete(lifecycleTurnId);
      turn.terminal = true;
      turn.completedAt = timestamp || turn.completedAt;
      turn.status = lifecycleTerminalStatus(lifecycle, entry.payload);
      const failureCode = codexTerminalFailureCode(entry.payload, turn.status);
      if (failureCode) turn.terminalFailureCode = failureCode;
      else delete turn.terminalFailureCode;
      touch(turn, timestamp);
    }
    if (lifecycle === "patch_apply_end" && lifecycleTurnId) {
      const turn = ensureTurn(lifecycleTurnId);
      for (const file of Object.keys(entry.payload?.changes ?? {})) {
        if (String(file).trim()) turn.changedFiles.add(String(file).trim());
      }
      touch(turn, timestamp);
    }

    // A manual `thread/compact/start` creates a synthetic task_started entry
    // in some App Server versions, followed only by this compaction marker.
    // It has no user input and is not an agent turn, even though the
    // replacement history contains messages from earlier real turns.
    if (entry?.type === "compacted" && latestStartedTurnId) {
      const turn = ensureTurn(latestStartedTurnId);
      if (turn) {
        turn.contextCompacted = true;
        touch(turn, timestamp);
      }
      return;
    }

    const exactTurnId = entryTurnId(entry);
    const exactTurn = ensureTurn(exactTurnId);
    acceptUserOperationIdentity(exactTurn, entry);
    const exactUsage = exactTurnTokenUsage(entry, exactTurn?.model || latestModel);
    if (exactUsage && exactTurn) {
      exactTurn.usage = preserveRequestPricingUsage(exactUsage, exactTurn.usage);
      exactTurn.exactUsageReported = true;
      exactTurn.exactCacheWriteReported = (exactUsage.cacheWriteInputTokens ?? 0) > 0;
      exactTurn.reported = true;
      latestResponseTurnId = exactTurnId;
      touch(exactTurn, timestamp);
    }
    if (exactTurnId && ["response_item", "turn_context"].includes(String(entry?.type ?? ""))) {
      latestResponseTurnId = exactTurnId;
      exactTurn.started = true;
      if (entry.type === "response_item") exactTurn.hasOwnTurnContent = true;
      touch(exactTurn, timestamp);
    }
    if (entry?.type === "turn_context" && exactTurn) {
      exactTurn.model = String(entry.payload?.model ?? latestModel).trim();
      exactTurn.serviceTier = String(
        entry.payload?.service_tier ?? latestServiceTier,
      ).trim() || "default";
    }
    const imageCallId = imageGenerationCallId(entry);
    rememberCodexCommandOnlyCall(commandOnlyCalls, entry, imageCallId);
    if (imageCallId && exactTurnId) {
      rememberImageGenerationCallOwner(imageGenerationCalls, imageCallId, exactTurnId);
    }
    const completedImageId = completedImageGenerationId(entry);
    if (completedImageId) {
      const callId = String(entry.payload?.call_id ?? "").trim();
      const attributedTurnId = exactTurnId
        || imageGenerationCallOwnerTurnId(imageGenerationCalls, callId);
      const turn = turns.get(attributedTurnId) ?? (exactTurnId ? ensureTurn(exactTurnId) : null);
      if (turn) turn.imageGenerationCalls.add(completedImageId);
      touch(turn, timestamp);
    }
    const generatedPaths = generatedImageOutputPaths(entry, commandOnlyCalls);
    if (generatedPaths.length) {
      const callId = String(entry.payload?.call_id ?? "").trim();
      const ownerTurnId = exactTurnId
        || imageGenerationCallOwnerTurnId(imageGenerationCalls, callId)
        || "";
      const ownerTurn = turns.get(ownerTurnId) ?? (exactTurnId ? ensureTurn(exactTurnId) : null);
      if (ownerTurnId) {
        const observed = observedGeneratedImages.get(ownerTurnId) ?? new Set();
        for (const generatedPath of generatedPaths) {
          ownerTurn?.generatedImageSources.add(generatedPath);
          observed.add(generatedPath);
        }
        observedGeneratedImages.set(ownerTurnId, observed);
        touch(ownerTurn, timestamp);
        consumeImageGenerationCallOwner(imageGenerationCalls, callId, ownerTurnId);
      }
    }
    if (exactTurn) {
      for (const name of skillReads(entry, knownSkills)) exactTurn.skillsUsed.add(name);
    }
    const mcpCall = completedMcpCall(entry);
    if (mcpCall) {
      const attributedTurnId = String(entry.payload?.turn_id ?? "").trim()
        || latestResponseTurnId
        || (activeTurnIds.size === 1 ? [...activeTurnIds][0] : "");
      const turn = ensureTurn(attributedTurnId);
      if (turn) turn.mcpCalls.set(mcpCall.id, mcpCall);
      touch(turn, timestamp);
    }
    const spawned = subagentActivity(entry);
    if (spawned) {
      const attributedTurnId = activityTurnId(entry, activeTurnIds, latestResponseTurnId);
      const turn = ensureTurn(attributedTurnId);
      if (turn) turn.spawnedSubagents.set(spawned.threadId, spawned);
      touch(turn, timestamp);
    }
    if (entry?.type === "response_item"
      && exactTurn
      && entry.payload?.type === "message"
      && entry.payload?.role === "user") {
      const rawPrompt = messageText(entry.payload);
      const candidate = displayUserPrompt(rawPrompt);
      if (candidate) {
        exactTurn.prompt ||= candidate;
        exactTurn.prompts.push(candidate);
      }
      for (const name of explicitSkillNames(rawPrompt, knownSkills)) exactTurn.skillsUsed.add(name);
    }
    if (entry?.type === "response_item"
      && exactTurn
      && entry.payload?.type === "custom_tool_call"
      && entry.payload?.name === "apply_patch") {
      for (const file of patchInputFiles(entry.payload.input, workspaceRoot)) {
        exactTurn.changedFiles.add(file);
      }
      const patch = normalizedApplyPatch(entry.payload.input);
      if (patch) exactTurn.patches.push(patch);
    }
    if (exactTurn && isFinalAssistantItem(entry, exactTurnId)) {
      const projection = codexAssistantResponseProjection(messageText(entry.payload));
      exactTurn.finalAnswer = projection.text.trim() || exactTurn.finalAnswer;
      if (projection.responseAnnotationReferences.length) {
        exactTurn.responseAnnotationReferences = projection.responseAnnotationReferences;
      }
    }

    if (entry?.type !== "event_msg" || entry.payload?.type !== "token_count") return;
    const attributedTurnId = latestResponseTurnId
      || (activeTurnIds.size === 1 ? [...activeTurnIds][0] : "");
    const attributedTurn = ensureTurn(attributedTurnId);
    if (attributedTurn) {
      const requestUsage = normalizedRolloutUsage(entry.payload?.info?.last_token_usage, {
        request: true, model: attributedTurn.model || latestModel,
      });
      if (!attributedTurn.exactUsageReported) {
        attributedTurn.usage = attributedTurn.reported
          ? addTokenUsage(attributedTurn.usage, requestUsage) : requestUsage;
      } else {
        attributedTurn.usage = addRequestPricingUsage(attributedTurn.usage, requestUsage, {
          includeCacheWrite: !attributedTurn.exactCacheWriteReported,
        });
      }
      attributedTurn.limitSamples = mergeUsageLimitSamples(
        attributedTurn.limitSamples,
        codexLimitSamplesFromTokenEvent(entry),
      );
      attributedTurn.reported = true;
      touch(attributedTurn, timestamp);
    }
    latestResponseTurnId = "";
  };

  const start = Math.max(0, Number(startOffset) || 0);
  const byteLimit = Number.isFinite(Number(maxBytes))
    ? Math.max(1, Number(maxBytes))
    : Number.POSITIVE_INFINITY;
  const input = createReadStreamImpl(transcriptPath, { start });
  const { bytesRead, pending } = await scanJsonlChunks(input, accept, byteLimit);
  let nextOffset = start + bytesRead - pending.length;
  if (pending.length) {
    try {
      accept(JSON.parse(pending.toString("utf8").replace(/\r$/u, "")));
      nextOffset = start + bytesRead;
    } catch {
      // Preserve an incomplete final JSONL record for the next bounded scan.
    }
  }

  const turnResults = [...turns.values()].map((turn) => (
    historicalTurnResult(turn, latestModel, latestServiceTier)
  ));
  const activeResults = turnResults.filter((turn) => turn.terminal !== true);

  return {
    session: session ?? {
      threadId: "",
      parentThreadId: "",
      workspaceRoot,
      createdAt: "",
      source: "",
    },
    turns: turnResults,
    attachmentCandidates: [...observedGeneratedImages].map(([turnId, paths]) => ({
      turnId,
      generatedImageSources: [...paths].map((value) => ({ type: "generated-path", value })),
    })),
    nextOffset,
    resumeState: {
      turns: activeResults,
      activeTurnIds: [...activeTurnIds],
      imageGenerationCalls: [...imageGenerationCalls.entries()],
      commandOnlyCalls: [...commandOnlyCalls],
      knownSkills: [...knownSkills],
      latestResponseTurnId,
      latestStartedTurnId,
      latestModel,
      latestServiceTier,
      workspaceRoot,
      session,
    },
  };
}

export function codexSubagentSpawnFromJsonl(text, childThreadId) {
  const childId = String(childThreadId ?? "").trim();
  if (!childId) return null;
  const activeTurnIds = new Set();
  let latestResponseTurnId = "";
  let matched = null;
  for (const { value: entry } of parsedEntries(text)) {
    const lifecycle = entry?.type === "event_msg" ? String(entry.payload?.type ?? "") : "";
    const lifecycleTurnId = lifecycle ? String(entry.payload?.turn_id ?? "").trim() : "";
    if (lifecycle === "task_started" && lifecycleTurnId) activeTurnIds.add(lifecycleTurnId);
    else if (lifecycleTerminalStatus(lifecycle, entry.payload) && lifecycleTurnId) activeTurnIds.delete(lifecycleTurnId);
    const exactTurnId = entryTurnId(entry);
    if (exactTurnId && ["response_item", "turn_context"].includes(String(entry?.type ?? ""))) {
      latestResponseTurnId = exactTurnId;
    }
    const spawned = subagentActivity(entry);
    if (spawned?.threadId === childId) {
      const parentTurnId = activityTurnId(entry, activeTurnIds, latestResponseTurnId);
      if (parentTurnId) matched = { ...spawned, parentTurnId };
    }
    if (entry?.type === "event_msg" && entry.payload?.type === "token_count") {
      latestResponseTurnId = "";
    }
  }
  return matched;
}

export async function readCodexSubagentSpawn(transcriptPath, childThreadId, {
  readTailImpl = readCodexRolloutTail,
  maxBytes = DEFAULT_ROLLOUT_TAIL_BYTES,
} = {}) {
  return codexSubagentSpawnFromJsonl(
    await readTailImpl(transcriptPath, { maxBytes }),
    childThreadId,
  );
}

export async function scanCodexTurnPricingMetadata(transcriptPath, turnIds, {
  createReadStreamImpl = createReadStream,
  threadId = "",
  recoverUsageIds = [],
  signal,
  onReadBytes,
} = {}) {
  const requested = new Set(
    [...(turnIds ?? [])].map((value) => String(value ?? "").trim()).filter(Boolean),
  );
  const result = new Map();
  if (!requested.size) return result;
  const recover = new Set(recoverUsageIds);
  const exactUsage = new Map();
  let latestModel = "";
  let latestServiceTier = "default";
  signal?.throwIfAborted();
  const input = createReadStreamImpl(transcriptPath, { encoding: "utf8", signal });
  let processedLines = 0;
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      signal?.throwIfAborted();
      if (++processedLines % 256 === 0) await setImmediate(undefined, { signal });
      // Chat bodies and tool outputs can dwarf the pricing records in a rollout.
      if (!line || (recover.size && !line.includes('"token_usage_record"')
        && !line.includes('"turn_context"') && !line.includes('"thread_settings_applied"')
        && !line.includes('"task_started"'))) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (recover.size && entry?.type === "token_usage_record" && entry.payload?.thread_id === threadId) {
        const id = entry.payload.turn_id;
        const metadata = entry.payload.internal_chat_message_metadata_passthrough;
        if ((metadata?.turn_id !== undefined && metadata.turn_id !== id)
          || (metadata?.thread_id !== undefined && metadata.thread_id !== threadId)) continue;
        if (recover.has(id)) {
          const values = entry.payload.turn_token_usage;
          const fields = ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"];
          if (fields.every(field => Number.isSafeInteger(values?.[field]) && values[field] >= 0)
            && (values.cache_write_input_tokens === undefined || (Number.isSafeInteger(values.cache_write_input_tokens) && values.cache_write_input_tokens >= 0))) {
            exactUsage.set(id, normalizedRolloutUsage(values));
          } else {
            exactUsage.delete(id);
          }
        }
        continue;
      }
      if (entry?.type === "event_msg" && entry.payload?.type === "thread_settings_applied") {
        latestModel = String(entry.payload?.thread_settings?.model ?? latestModel).trim();
        latestServiceTier = String(
          entry.payload?.thread_settings?.service_tier ?? latestServiceTier,
        ).trim() || "default";
        continue;
      }
      if (entry?.type === "event_msg" && entry.payload?.type === "task_started") {
        const turnId = String(entry.payload?.turn_id ?? "").trim();
        if (requested.has(turnId) && latestModel) {
          result.set(turnId, {
            model: latestModel,
            serviceTier: latestServiceTier,
          });
        }
        if (!recover.size && result.size === requested.size) break;
        continue;
      }
      if (entry?.type !== "turn_context") continue;
      const turnId = entryTurnId(entry);
      if (!requested.has(turnId)) continue;
      result.set(turnId, {
        model: String(entry.payload?.model ?? latestModel).trim(),
        serviceTier: String(
          entry.payload?.service_tier ?? latestServiceTier,
        ).trim() || "default",
      });
      if (!recover.size && result.size === requested.size) break;
    }
  } finally {
    lines.close();
    const closed = onReadBytes && Number.isSafeInteger(input.bytesRead) && !input.closed
      ? new Promise(resolve => input.once("close", resolve)) : null;
    input.destroy();
    if (closed) await closed;
    if (Number.isSafeInteger(input.bytesRead)) onReadBytes?.(input.bytesRead);
  }
  for (const [id, usage] of exactUsage) result.set(id, { ...result.get(id), exactUsage: usage });
  return result;
}

async function buildCodexRolloutPathIndex(codexHome, readdirImpl, requireUnique, compressed) {
  const paths = new Map();
  const plainThreadIds = new Set();
  const ambiguousThreadIds = new Set();
  let complete = true;
  const visit = async (directory, optionalRoot = false) => {
    let entries;
    try {
      entries = await readdirImpl(directory, { withFileTypes: true });
    } catch (error) {
      if (requireUnique && !(optionalRoot && error?.code === "ENOENT")) complete = false;
      return;
    }
    for (const entry of entries) {
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(candidate);
        continue;
      }
      if (!entry.isFile()) continue;
      const match = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/iu
        .exec(entry.name);
      if (!match) continue;
      const threadId = match[1].toLowerCase();
      const archived = Boolean(match[2]);
      if (compressed && !archived) plainThreadIds.add(threadId);
      if (compressed !== archived) continue;
      if (requireUnique && paths.has(threadId)) ambiguousThreadIds.add(threadId);
      paths.set(threadId, candidate);
    }
  };
  await visit(path.join(codexHome, "sessions"), true);
  await visit(path.join(codexHome, "archived_sessions"), true);
  for (const id of plainThreadIds) paths.delete(id);
  return { paths, ambiguousThreadIds, complete };
}

export async function discoverCodexRollouts({
  codexHome = process.env.CODEX_HOME || path.join(homedir(), ".codex"),
  readdirImpl = readdir,
  readSession = readCodexRolloutSession,
  sessionCache = readSession === readCodexRolloutSession ? rolloutSessionCache : null,
  sessionCacheLimit = DEFAULT_ROLLOUT_SESSION_CACHE_LIMIT,
} = {}) {
  const files = [];
  const visit = async (directory) => {
    let entries;
    try {
      entries = await readdirImpl(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(candidate);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
        files.push(candidate);
      }
    }
  };
  await visit(path.join(codexHome, "sessions"));
  await visit(path.join(codexHome, "archived_sessions"));

  const result = [];
  const seenKeys = new Set();
  for (const file of files) {
    const key = rolloutSessionCacheKey(file);
    seenKeys.add(key);
    const cached = sessionCache?.get(key);
    const session = cached ?? await readSession(file);
    if (!cached && session?.threadId && sessionCache) {
      sessionCache.set(key, session);
      trimRolloutSessionCache(sessionCache, sessionCacheLimit);
    }
    if (session?.threadId) result.push(session);
  }
  if (sessionCache) pruneRolloutSessionCache(sessionCache, codexHome, seenKeys);
  return result;
}

export async function discoverCodexSubagentRollouts(options = {}) {
  return (await discoverCodexRollouts(options))
    .filter((session) => session.parentThreadId);
}

async function codexRolloutPathIndex(codexHome, readdirImpl, requireUnique, compressed) {
  if (readdirImpl !== readdir) return buildCodexRolloutPathIndex(codexHome, readdirImpl, requireUnique, compressed);
  const key = path.resolve(codexHome).toLowerCase() + (compressed ? "\0compressed" : "");
  // Share an active proof scan without reusing it for later reads or changing the ordinary index.
  const indexes = requireUnique ? pendingUniqueRolloutPathIndexes : rolloutPathIndexes;
  if (!indexes.has(key)) {
    const scan = buildCodexRolloutPathIndex(codexHome, readdirImpl, requireUnique, compressed);
    indexes.set(key, requireUnique ? scan.finally(() => indexes.delete(key)) : scan);
  }
  return indexes.get(key);
}

export async function findCodexRolloutPath(threadId, startedAt, {
  codexHome = process.env.CODEX_HOME || path.join(homedir(), ".codex"),
  readdirImpl = readdir,
  requireUnique = false,
  compressed = false,
} = {}) {
  const normalizedThreadId = String(threadId ?? "").trim();
  const timestamp = Date.parse(String(startedAt ?? ""));
  if (!normalizedThreadId) return "";
  const candidates = [];
  if (!compressed && !requireUnique && Number.isFinite(timestamp)) {
    for (const offsetDays of [0, -1, 1]) {
      const date = new Date(timestamp + offsetDays * 86_400_000);
      const directory = path.join(
        codexHome,
        "sessions",
        String(date.getUTCFullYear()),
        String(date.getUTCMonth() + 1).padStart(2, "0"),
        String(date.getUTCDate()).padStart(2, "0"),
      );
      let entries;
      try {
        entries = await readdirImpl(directory, { withFileTypes: true });
      } catch {
        continue;
      }
      const suffix = `-${normalizedThreadId}.jsonl`.toLowerCase();
      for (const entry of entries) {
        if (entry.isFile() && entry.name.toLowerCase().endsWith(suffix)) {
          candidates.push(path.join(directory, entry.name));
        }
      }
    }
  }
  if (candidates.length) return candidates.at(-1);
  const { paths, ambiguousThreadIds, complete } = await codexRolloutPathIndex(codexHome, readdirImpl, requireUnique, compressed);
  const key = normalizedThreadId.toLowerCase();
  if (requireUnique && (!complete || ambiguousThreadIds.has(key))) return "";
  return paths.get(key) ?? "";
}

const exactTurnReads = {
  requests: 0, forwardPasses: 0, reverseBytes: 0, forwardBytes: 0, cachedResults: 0, cachedStarts: 0,
};
const exactTurnCallers = new Map(["reconciliation", "lifecycle", "imageBackfill", "other"]
  .map(key => [key, { ...exactTurnReads }]));

export function codexExactTurnCallerDiagnostics() {
  return Object.fromEntries([...exactTurnCallers].map(([key, counts]) => [key, { ...counts }]));
}

function countExactRead(caller, metric, amount = 1) {
  exactTurnReads[metric] += amount;
  (exactTurnCallers.get(caller) ?? exactTurnCallers.get("other"))[metric] += amount;
}

const historicalTurnSources = new Map();
const MAX_INDEXED_SOURCES = 16;
const MAX_STARTS_PER_SOURCE = 1024;
const MAX_RESULT_BYTES_PER_SOURCE = 1024 * 1024;

function historicalSourceVersion(info) {
  if (!info.isFile() || !info.ino || !info.birthtimeNs || !info.ctimeNs || !info.mtimeNs
    || info.size < 16n * 1024n * 1024n) return "";
  const latestChange = info.ctimeNs > info.mtimeNs ? info.ctimeNs : info.mtimeNs;
  // Avoid reusing a recent timestamp on filesystems with coarse time resolution.
  if (BigInt(Date.now()) * 1_000_000n - latestChange < 2_000_000_000n) return "";
  return [info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size].join(":");
}

async function readHistoricalExactTurn(filePath, turnId, options) {
  options.signal?.throwIfAborted();
  // The regular scanner owns retry behavior when a rollout has not appeared yet.
  const file = await open(filePath, "r").catch(() => null);
  if (!file) return null;
  try {
    const version = historicalSourceVersion(await file.stat({ bigint: true }));
    if (!version) return null;
    const id = String(turnId ?? "").trim();
    const source = historicalTurnSources.get(version) ?? { offsets: new Map(), results: new Map(), bytes: 0 };
    historicalTurnSources.delete(version);
    historicalTurnSources.set(version, source);
    if (historicalTurnSources.size > MAX_INDEXED_SOURCES) {
      historicalTurnSources.delete(historicalTurnSources.keys().next().value);
    }
    const hit = source.results.get(id);
    if (hit) {
      if (historicalSourceVersion(await stat(filePath, { bigint: true })) !== version) return null;
      options.signal?.throwIfAborted();
      countExactRead(options.readCaller, "requests");
      countExactRead(options.readCaller, "cachedResults");
      return deserialize(hit);
    }
    // Keep new offsets private until the same open file and path have been checked after the scan.
    const observed = new Map();
    const findTurnStartImpl = (path, turn, { onRead }) => {
      if (source.offsets.has(id)) {
        countExactRead(options.readCaller, "cachedStarts");
        return source.offsets.get(id);
      }
      return findCodexTurnStartOffsetFromTail(path, turn, {
        handle: file,
        onRead: bytes => {
          onRead(bytes);
          options.signal?.throwIfAborted();
        },
        onTurnStart(key, offset) {
          if (key && key.length <= 256 && observed.size < MAX_STARTS_PER_SOURCE && !observed.has(key)) {
            observed.set(key, offset);
          }
        },
      });
    };
    let result;
    let scanError;
    try {
      result = await scanCodexTurnJsonlIncrementally(filePath, turnId, {
        ...options, findTurnStartImpl,
        createReadStreamImpl: (_path, { start, signal }) => historicalFileChunks(file, start, signal),
      });
    } catch (error) {
      options.signal?.throwIfAborted();
      scanError = error;
    }
    if (historicalSourceVersion(await file.stat({ bigint: true })) !== version
      || historicalSourceVersion(await stat(filePath, { bigint: true })) !== version) return null;
    options.signal?.throwIfAborted();
    if (scanError) throw scanError;
    for (const [key, offset] of observed) {
      if (source.offsets.size >= MAX_STARTS_PER_SOURCE) break;
      source.offsets.set(key, offset);
    }
    if (result.reported && result.finalTokenSeen && result.terminal && id.length <= 256) {
      rememberHistoricalResult(source, id, result);
    }
    return result;
  } finally {
    await file.close();
  }
}

function rememberHistoricalResult(source, id, result) {
  // Reject obviously oversized DTOs before allocating their serialized copy.
  let remaining = MAX_RESULT_BYTES_PER_SOURCE;
  function fits(value) {
    remaining -= typeof value === "string" ? value.length + 1 : 1;
    if (remaining < 0) return false;
    if (value && typeof value === "object") {
      for (const key in value) {
        remaining -= key.length;
        if (!fits(value[key])) return false;
      }
    }
    return true;
  }
  if (source.results.has(id) || !fits(result)) return;
  const body = serialize(result);
  if (body.length > MAX_RESULT_BYTES_PER_SOURCE) return;
  while (source.bytes + body.length > MAX_RESULT_BYTES_PER_SOURCE) {
    const oldest = source.results.keys().next().value;
    source.bytes -= source.results.get(oldest).length;
    source.results.delete(oldest);
  }
  source.results.set(id, body);
  source.bytes += body.length;
}

// Read from the descriptor that established the version. Retry offsets and cancellation
// belong to the scanner, while the surrounding request owns the descriptor lifetime.
async function* historicalFileChunks(file, position, signal) {
  for (;;) {
    signal?.throwIfAborted();
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    if (!bytesRead) return;
    yield buffer.subarray(0, bytesRead);
    position += bytesRead;
  }
}

export function codexExactTurnReadDiagnostics() {
  return { ...exactTurnReads };
}

async function scanCodexTurnJsonlFromOffset(
  transcriptPath,
  accumulator,
  start,
  { createReadStreamImpl = createReadStream, signal, readCaller } = {},
) {
  const input = createReadStreamImpl(transcriptPath, { start, signal });
  const { bytesRead, pending } = await scanJsonlChunks(input, (entry) => {
    accumulator.accept(entry);
  }, Number.POSITIVE_INFINITY, { signal, onRead: bytes => countExactRead(readCaller, "forwardBytes", bytes) });
  if (pending.length) {
    try {
      accumulator.accept(JSON.parse(pending.toString("utf8").replace(/\r$/u, "")));
      return start + bytesRead;
    } catch {
      // The writer may still be flushing this final JSONL record; retry from its start.
    }
  }
  return start + bytesRead - pending.length;
}

export async function scanCodexTurnJsonlIncrementally(transcriptPath, turnId, {
  createReadStreamImpl = createReadStream,
  findTurnStartImpl = findCodexTurnStartOffsetFromTail,
  readCaller,
  attempts = 5,
  retryDelayMs = 40,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const accumulator = createTurnAccumulator(turnId);
  countExactRead(readCaller, "requests");
  let position;
  try {
    position = await findTurnStartImpl(transcriptPath, turnId, { onRead: bytes => countExactRead(readCaller, "reverseBytes", bytes) });
  } catch {
    position = 0;
  }
  let result = null;
  let error = null;
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    signal?.throwIfAborted();
    try {
      countExactRead(readCaller, "forwardPasses");
      position = await scanCodexTurnJsonlFromOffset(
        transcriptPath,
        accumulator,
        position,
        { createReadStreamImpl, signal, readCaller },
      );
      result = accumulator.result();
      if (result.reported && result.finalTokenSeen && result.terminal) return result;
    } catch (currentError) {
      signal?.throwIfAborted();
      error = currentError;
    }
    if (attempt + 1 < attempts) await delay(retryDelayMs);
  }
  if (result?.reported || result?.started || result?.terminal) return result;
  if (error) throw error;
  throw new Error(`Token usage was not found for Codex turn ${turnId}`);
}

export async function readCodexTurnUsage(transcriptPath, turnId, {
  readFileImpl = null,
  readTailImpl = null,
  scanImpl = null,
  scanIncrementalImpl = scanCodexTurnJsonlIncrementally,
  readCaller,
  attempts = 5,
  retryDelayMs = 40,
  signal,
} = {}) {
  if (!readFileImpl && !readTailImpl && !scanImpl) {
    const options = { attempts, retryDelayMs, ...(signal ? { signal } : {}), ...(readCaller ? { readCaller } : {}) };
    if (scanIncrementalImpl === scanCodexTurnJsonlIncrementally) {
      try {
        const historical = await readHistoricalExactTurn(transcriptPath, turnId, options);
        if (historical) return historical;
      } catch (error) {
        signal?.throwIfAborted();
        if (!["ENOENT", "EBADF"].includes(error.code)) throw error;
      }
    }
    return scanIncrementalImpl(transcriptPath, turnId, options);
  }
  let result = null;
  let error = null;
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    try {
      if (readFileImpl || readTailImpl) {
        const text = readFileImpl
          ? await readFileImpl(transcriptPath, "utf8")
          : await readTailImpl(transcriptPath);
        result = codexTurnUsageFromJsonl(text, turnId);
      } else {
        result = await scanImpl(transcriptPath, turnId);
      }
      if (result.reported && result.finalTokenSeen && result.terminal) return result;
    } catch (currentError) {
      error = currentError;
    }
    if (attempt + 1 < attempts) await delay(retryDelayMs);
  }
  if (result?.reported) return result;
  if (result?.started || result?.terminal) return result;
  if (error) throw error;
  throw new Error(`Token usage was not found for Codex turn ${turnId}`);
}
