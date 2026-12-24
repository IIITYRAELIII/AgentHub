import { bindResponseAnnotationTarget, codexAssistantResponseProjection } from "../../domain/codex-response-annotation.mjs";
import { normalizeTerminalFailureDetail, terminalFailureFields } from "../../domain/provider-terminal-failure.mjs";

export function openCodeV2Route(sessionID) {
  if (!/^ses_[\w-]+$/u.test(sessionID)) throw new Error("Invalid OpenCode session identity");
  return `/api/session/${encodeURIComponent(sessionID)}`;
}

export function openCodeV2Input(id, parts, options) {
  return {
    id,
    text: parts.filter(part => part.type === "text").map(part => part.text).join("\n"),
    files: parts.filter(part => part.type === "file").map(part => ({ uri: part.url, name: part.filename })),
    ...options,
  };
}

export async function readOpenCodeV2Message(request, route, directory, id, signal) {
  try {
    const { data } = await request(`${route}/message/${encodeURIComponent(id)}`, { directory, signal });
    return data?.id === id && data.type === "user" ? data : null;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

export async function readOpenCodeV2Compaction(request, threadId, directory, id, signal) {
  try {
    const route = openCodeV2Route(threadId);
    const { data } = await request(`${route}/message/${encodeURIComponent(id)}`, { directory, signal });
    if (data?.id !== id || data.type !== "compaction" || data.reason !== "manual") return null;
    if (data.sessionID !== undefined && data.sessionID !== threadId) return null;
    if (data.status !== "completed" && data.status !== "failed") return null;
    return {
      status: data.status, completedAt: data.time?.completed,
      providerID: data.model?.providerID, cost: data.cost, tokens: data.tokens,
    };
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

export async function readOpenCodeV2Turn(request, route, directory, original, signal) {
  const options = { directory, signal };
  const messages = [];
  const cursors = new Set();
  let cursor, originalMessage;
  for (;;) {
    const page = await request(`${route}/message${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, options);
    if (!Array.isArray(page?.data)) throw new Error("Invalid OpenCode V2 history");
    const first = page.data.findIndex(message => message.id === original && message.type === "user");
    messages.push(...(first === -1 ? page.data : page.data.slice(0, first)));
    if (first !== -1) {
      originalMessage = page.data[first];
      break;
    }
    const next = page.cursor?.next;
    if (!next || cursors.has(next) || !page.data.length) return null;
    if (!cursor && !await readOpenCodeV2Message(request, route, directory, original, signal)) return null;
    cursors.add(next);
    cursor = next;
  }
  const steps = [];
  const steers = new Map();
  const stepSteerCounts = new Map();
  let terminal;
  for (const message of messages.reverse()) {
    if (message.type === "user") {
      if (message.metadata?.agentHubTurnId !== original) break;
      steers.set(message.id, message);
    }
    if (message.type === "assistant") {
      steps.push(message);
      stepSteerCounts.set(message.id, steers.size);
    }
    if (message.type === "idle") {
      terminal = message;
      break;
    }
  }
  return { original: originalMessage, terminal, steps, steers, stepSteerCounts };
}

export function openCodeV2Response(result, { status, exchange } = {}) {
  const activityGroups = [];
  const answerParts = [];
  const steps = result.steps;
  const last = steps.at(-1);
  let answerAnnotationTarget;
  for (const step of steps) {
    const parts = step.content ?? [];
    // Each V2 assistant row is one native model step. Tool requests and any
    // subsequent model step supersede the preceding draft as the final answer.
    const lastTool = parts.findLastIndex(part => part.type === "tool");
    const answerStart = step !== last || step.finish === "tool-calls" ? parts.length : lastTool + 1;
    const { annotationTarget, afterUser } = exchange?.(result.stepSteerCounts?.get(step.id) ?? 0) ?? {};
    const placement = afterUser ? { exchangeAfterUser: afterUser } : {};
    let textParts = [], textStart = 0, textPhase;
    const flush = () => {
      const text = textParts.join("\n");
      if (text.trim()) {
        if (textPhase === "answer") {
          answerParts.push(text);
          answerAnnotationTarget = annotationTarget;
        } else {
          activityGroups.push({ id: `${textPhase}:${step.id}:${textStart}`,
            sourceItemId: step.id, phase: textPhase, reasoning: text, activities: [],
            ...placement, ...(annotationTarget ? { responseAnnotationTarget: annotationTarget } : {}) });
        }
      }
      textParts = [];
    };
    for (const [index, part] of parts.entries()) {
      if (part.type === "text") {
        // Responses can label commentary within the final model step, even
        // when there is no tool call between the commentary and the answer.
        const phase = part.native?.phase === "commentary" || index < answerStart ? "commentary"
          : status && status !== "completed" ? "partial_answer" : "answer";
        if (phase !== textPhase) flush();
        if (!textParts.length) textStart = index;
        textPhase = phase;
        textParts.push(part.text);
      } else if (part.type === "tool") {
        flush();
        const nativeStatus = part.state?.status;
        activityGroups.push({ id: `tool:${step.id}:${part.id}`, sourceItemId: step.id, reasoning: "", ...placement,
          activities: [{
            id: `${step.id}:${part.id}`, sourceItemId: step.id, type: "tool", label: part.name,
            status: nativeStatus === "completed" ? "completed" : nativeStatus === "error" ? "failed" : "running",
            ...(Number.isFinite(part.time?.created) ? { time: new Date(part.time.created).toISOString() } : {}),
          }] });
      }
    }
    flush();
  }
  const projection = bindResponseAnnotationTarget(
    codexAssistantResponseProjection(answerParts.join("\n")), answerAnnotationTarget,
  );
  return {
    answer: projection.text,
    responseItemId: answerParts.length ? last.id : undefined,
    responseAnnotationReferences: projection.responseAnnotationReferences,
    activityGroups,
  };
}

export function openCodeTerminalFailureFields(error, status) {
  if (status !== "failed" || !error) return {};
  const data = error.data ?? error;
  const body = data.response?.body ?? data.responseBody;
  let apiError;
  if (typeof body === "string") {
    try { apiError = JSON.parse(body)?.error; }
    catch { /* A non-JSON body is not a diagnostic to expose. */ }
  }
  const code = typeof apiError?.code === "string" && /^[a-z][a-z0-9]*(?:_[a-z][a-z0-9]*)+$/u.test(apiError.code)
    && apiError.code.length <= 64
    ? apiError.code : null;
  const message = normalizeTerminalFailureDetail(apiError?.message, status)
    ?? normalizeTerminalFailureDetail(data.message, status);
  const type = error.type ?? error.name;
  const typeLabel = typeof type === "string" && /^[a-z][a-z0-9_.-]{0,63}$/iu.test(type) ? type : "";
  const httpStatus = data.response?.status ?? data.statusCode ?? data.status;
  const diagnosis = message || (Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599
    ? `HTTP ${httpStatus}` : typeLabel);
  return terminalFailureFields({
    terminalFailureCode: code,
    terminalFailureDetail: code === "api_key_spend_limit_exceeded" ? null
      : code ? `${code}${diagnosis ? `: ${diagnosis}` : ""}` : diagnosis,
  }, status);
}

export function openCodeV2Final(result, exchange) {
  if (!result?.terminal) return null;
  const status = { succeeded: "completed", failed: "failed", interrupted: "aborted" }[result.terminal.outcome];
  if (!status) return null;
  return {
    status,
    ...openCodeTerminalFailureFields(result.terminal.error, status),
    ...(Number.isSafeInteger(result.terminal.time?.created) && result.terminal.time.created > 0
      ? { nativeCompletedAtMs: result.terminal.time.created } : {}),
    ...openCodeV2Response(result, { status, exchange }),
  };
}
