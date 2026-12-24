import { createHash, randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import {
  codexTerminalTraceInput,
  measureCodexTerminalPhase,
  measureCodexTerminalQueue,
} from "./codex-terminal-trace.mjs";
import { emptyTokenUsage, isGpt62UsageModel } from "../../domain/token-usage.mjs";
import { providerReceiptTraceInput } from "../../domain/command-trace-span.mjs";
import { providerRetryReason, setProviderConnection } from "../../domain/provider-turn-connection.mjs";
import { codexNativeExchangeUser } from "../../application/task-history.mjs";
import {
  appendCodexAgentMessageDelta,
  completeCodexAgentMessage,
  hydrateCodexAgentMessages,
  codexAgentMessageSourceText,
  retainCodexTerminalItemPhases,
  startCodexAgentMessage,
} from "./codex-agent-message-reducer.mjs";
import { codexAgentMessagePhase, isCodexAsyncReply } from "../../domain/codex-agent-message-phase.mjs";
import {
  CODEX_ACCEPTED_WAITING,
  CODEX_WAITING_FOR_UPDATE,
  markProviderFirstEvent,
  markProviderTurnAccepted,
  markProviderTurnCompleted,
  markProviderTurnCompaction,
  markProviderTurnContent,
  markProviderTurnEvent,
} from "../../domain/task-runs.mjs";

const MAX_EXCHANGE_OCCURRENCES = 5000;
const TRACE_TEXT_PHASES = new Set(["analysis", "commentary", "reasoning", "partial_answer"]);

function projectAgentTraceItem(dependencies, run, item, sourceItemId, exchangePosition) {
  const phase = String(item?.phase ?? "");
  if (!TRACE_TEXT_PHASES.has(phase)) return;
  const block = {
    id: item.id,
    sourceItemId,
    kind: "commentary",
    phase,
    text: codexAgentMessageSourceText(item),
    ...exchangePosition,
  };
  if (item.responseAnnotationTarget) block.responseAnnotationTarget = item.responseAnnotationTarget;
  dependencies.upsertReasoningBlock(run, block);
}

function startsProviderResponse(method) {
  return String(method ?? "").startsWith("item/")
    || method === "turn/diff/updated"
    || method === "turn/completed";
}

function codexConnectionUpdate(method, params, previous) {
  if (method === "account/chatgptAuthTokens/refresh" && params.reason === "unauthorized") {
    return { state: "authorizing", reason: "auth" };
  }
  const error = params.error;
  const message = typeof error?.message === "string" ? error.message : "";
  const info = error?.codexErrorInfo ?? error?.codex_error_info;
  const [code, detail] = typeof info === "string" ? [info] : Object.entries(info ?? {})[0] ?? [];
  const reason = providerRetryReason({ status: detail?.httpStatusCode, code,
    message: error?.additionalDetails ?? message });
  // A thread-only warning, including the 0.179.0 fallback warning, cannot
  // reach this reducer. The caller requires both native addresses.
  const warning = method === "warning" ? params.message : message;
  if ((method === "warning" || (method === "error" && params.willRetry === true))
    && typeof warning === "string"
    && /^Falling back from WebSockets to HTTPS transport\.(?: |$)/u.test(warning)) {
    return { state: "switching-http", transport: "HTTP", reason: reason ?? previous?.reason };
  }
  if (method !== "error" || typeof params.willRetry !== "boolean") return null;
  if (!params.willRetry) return { state: "lost", reason: reason ?? previous?.reason };
  const count = /^Reconnecting\.\.\. ([1-9]\d{0,5})\/([1-9]\d{0,5})$/u.exec(message);
  const diagnostic = typeof error?.additionalDetails === "string" ? error.additionalDetails.slice(0, 1000) : "";
  const scheme = count && code === "responseStreamDisconnected"
    ? /, url: (wss?|https?):\/\/[^\s]+\/responses(?:[?#][^\s]*)?$/u.exec(diagnostic)?.[1] : null;
  const transport = scheme ? (scheme.startsWith("ws") ? "WebSocket" : "HTTP")
    : /^WebSocket (?:connection|stream)\b/iu.test(diagnostic) ? "WebSocket" : previous?.transport;
  const switched = transport === "HTTP"
    && (previous?.transport === "WebSocket" || previous?.state === "switching-http");
  return {
    state: switched ? "switching-http" : "retrying",
    reason: reason ?? previous?.reason,
    attempt: count ? Number(count[1]) : null,
    limit: count ? Number(count[2]) : null,
    transport,
  };
}

function resumesCodexResponse(method, params) {
  return method === "turn/diff/updated"
    || (["item/started", "item/completed"].includes(method)
      && Boolean(params.item?.type) && params.item.type !== "userMessage")
    || (/^item\/.+(?:Delta|\/delta)$/u.test(method) && Boolean(params.delta));
}

function itemTelemetryPhase(item, compaction = false) {
  if (compaction) return "compaction";
  const type = String(item?.type ?? "").toLowerCase();
  const phase = String(item?.phase ?? "").toLowerCase();
  if (["analysis", "commentary", "reasoning"].includes(phase)) return "reasoning";
  if (type === "usermessage") return "";
  if (type === "agentmessage") return String(item.text ?? "").trim() ? "answering" : "";
  if (/(command|tool|mcp|file|search|browser)/u.test(type)) return "tool";
  return "working";
}

function eventTelemetryPhase(method, params, isCompactionItem) {
  if (method === "turn/diff/updated") return "tool";
  if (method === "item/reasoning/summaryTextDelta" || method === "item/plan/delta") return "reasoning";
  if (method === "item/started") return itemTelemetryPhase(params.item, isCompactionItem(params.item));
  if (/requestApproval|requestUserInput|elicitation\/request/u.test(String(method ?? ""))) return "waiting-user";
  return "";
}

function requiredFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`${name} is required`);
  return value;
}

function saveStateBestEffort(dependencies) {
  try {
    void Promise.resolve(dependencies.saveState()).catch((error) => {
      dependencies.logError?.("Cannot persist Codex event state:", error.message);
    });
  } catch (error) {
    dependencies.logError?.("Cannot persist Codex event state:", error.message);
  }
}

function traceProviderReceipt(dependencies, run, turnId, stage, receivedAt) {
  if (!dependencies.commandTrace?.recordBestEffort) return;
  const input = providerReceiptTraceInput(run, turnId, stage, receivedAt, "hub-received");
  if (input) dependencies.commandTrace.recordBestEffort(input);
}

function observeProviderText(dependencies, run, turnId, receivedAt, text, phase, replay) {
  if (replay || run.status !== "running" || !String(text ?? "").trim()) return;
  const traceText = TRACE_TEXT_PHASES.has(phase);
  const beforeContent = run.providerStart?.firstContentAtMs;
  const beforeAnswer = run.providerStart?.firstVisibleAtMs;
  markProviderTurnContent(run, { turnId, occurredAt: receivedAt,
    kind: traceText ? "reasoning" : "answer", visible: !traceText, observedAtHub: true });
  const firstContent = beforeContent !== run.providerStart?.firstContentAtMs;
  const firstAnswer = beforeAnswer !== run.providerStart?.firstVisibleAtMs;
  if (firstContent) traceProviderReceipt(dependencies, run, turnId, "first-content", receivedAt);
  if (firstAnswer) traceProviderReceipt(dependencies, run, turnId, "first-visible", receivedAt);
  if (firstContent && [CODEX_ACCEPTED_WAITING, CODEX_WAITING_FOR_UPDATE].includes(run.progressStage)) {
    dependencies.setStage(run, "Codex прислал обновление.");
  }
  if (firstContent || firstAnswer) saveStateBestEffort(dependencies);
}

function rememberBounded(map, key, value, limit) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
}

function isCompactionOnlyContextMeasurement(params, compaction) {
  const turnId = String(params?.turnId ?? "").trim();
  const compactionTurnId = String(compaction?.turnId ?? "").trim();
  if (!turnId || !compactionTurnId || turnId !== compactionTurnId) return false;
  const last = params?.tokenUsage?.last ?? {};
  const billableTokens = [
    last.inputTokens,
    last.cachedInputTokens,
    last.outputTokens,
    last.reasoningOutputTokens,
  ].reduce((sum, value) => sum + Math.max(0, Number(value) || 0), 0);
  return typeof last.totalTokens === "number"
    && Number.isFinite(last.totalTokens) && last.totalTokens >= 0
    && billableTokens === 0;
}

function contextUsagePercent(context) {
  const usedTokens = Math.max(0, Number(context?.usedTokens) || 0);
  const windowTokens = Math.max(0, Number(context?.modelContextWindow) || 0);
  return windowTokens ? (usedTokens / windowTokens) * 100 : null;
}

export class CodexEventService {
  #d;
  #exchangeOrder = new WeakMap();
  #connectionSignals = new WeakMap();

  #newConnectionSignal(run, message, turnId) {
    const { method, id, params } = message;
    const { error, reason, willRetry } = params;
    const info = error?.codexErrorInfo ?? error?.codex_error_info;
    const [code, detail] = typeof info === "string" ? [info, null] : Object.entries(info ?? {})[0] ?? [];
    const boundedText = value => typeof value === "string" ? value.slice(0, 1000) : null;
    // Keep evidence for the owning turn after the visible state is cleared.
    // Hash only the native signal, independent of receipt time and UI state.
    const key = createHash("sha256").update(JSON.stringify([
      method, id, willRetry, boundedText(reason), boundedText(params.message),
      boundedText(error?.message), boundedText(error?.additionalDetails),
      boundedText(code), detail?.httpStatusCode,
    ])).digest("hex");
    let seen = this.#connectionSignals.get(run);
    if (seen?.turnId !== turnId || seen.threadId !== run.threadId) {
      seen = { threadId: run.threadId, turnId, keys: new Set() };
      this.#connectionSignals.set(run, seen);
    }
    if (seen.keys.has(key)) return false;
    seen.keys.add(key);
    return true;
  }

  #observeExchangeOrder(run, message, turnId) {
    const { method, params = {} } = message;
    if (!turnId || run.turnId !== turnId || !params.threadId || run.threadId !== params.threadId) return undefined;
    let order = this.#exchangeOrder.get(run);
    const sameOrder = order?.turnId === turnId && order.threadId === params.threadId;
    if (message.agentHubHydratedNotification && sameOrder) {
      // Replay can bridge unobserved users. Keep established item bindings,
      // but require new wire evidence for the next first occurrence.
      order.latestUser = null;
      order.sequence = null;
    }
    const itemEvent = method === "item/started" || method === "item/completed";
    const user = itemEvent && params.item?.type === "userMessage";
    const itemDelta = ["item/agentMessage/delta", "item/reasoning/summaryTextDelta", "item/plan/delta"].includes(method);
    if (!itemEvent && !itemDelta) return undefined;
    const id = String(itemEvent ? params.item?.id ?? "" : params.itemId ?? "").trim();
    if (!id) return undefined;
    if (message.agentHubHydratedNotification) {
      return sameOrder && !user ? order.items.get(id) : undefined;
    }
    if (params.agentHubHydrationReplay === true && !message.agentHubLiveDelta) return undefined;
    if (!sameOrder) {
      order = { turnId, threadId: params.threadId, users: new Map(), items: new Map(),
        latestUser: null, sequence: null };
      this.#exchangeOrder.set(run, order);
    }
    if (user) {
      const target = codexNativeExchangeUser(params.item);
      if (target === null) return undefined;
      if (!order.users.has(id)) {
        if (order.users.size >= MAX_EXCHANGE_OCCURRENCES) {
          order.latestUser = null;
          return undefined;
        }
        order.users.set(id, { target });
        order.latestUser = order.users.get(id);
      } else if (target) {
        order.users.get(id).target = target;
      }
      return undefined;
    }
    // A late phase belongs to the first native occurrence, including an
    // occurrence whose predecessor was unavailable at the time.
    if (!order.items.has(id) && order.items.size < MAX_EXCHANGE_OCCURRENCES) {
      const earlierItem = run.responseItems?.some(item => item.id === id && item.turnId === turnId)
        || run.activities?.some(item => item.id === `item:${id}`)
        || run.activityGroups?.some(group => group.sourceItemId === id);
      // App Server emits async replies as a complete item at delivery. An
      // ordinary completion can arrive long after the item began.
      const delivery = params.item?.type === "agentMessage" && isCodexAsyncReply(params.item);
      const firstOccurrence = method !== "item/completed" || delivery;
      const predecessor = firstOccurrence && !earlierItem ? order.latestUser?.target : undefined;
      if (predecessor) {
        order.sequence ??= randomUUID();
        order.items.set(id, {
          exchangeAfterUser: predecessor,
          nativeOrder: { sequence: order.sequence, index: order.items.size },
        });
      } else {
        order.items.set(id, undefined);
      }
    }
    return order.items.get(id);
  }

  constructor(dependencies = {}) {
    for (const name of [
      "invalidateThreadRead", "forEvent", "reindexRun", "applyThreadSettings", "saveState",
      "trackTokenUsage", "mutateCompaction", "taskKey", "isSelectedRun", "setSelectedDiff", "appendActivity",
      "noteActivity", "scheduleProgress", "appendReasoning", "isCompactionItem",
      "upsertReasoningBlock", "replaceActivityGroups", "turnActivityGroups",
      "contextUsage", "beginCompaction", "getCompaction", "settleCompactionTurn",
      "rememberRawCompactionItem",
      "beginCompactionCleanup", "setStage", "describeItem",
      "itemActivity", "requestApproval", "formatCommandApproval", "formatFileApproval",
      "formatPermissionsApproval", "requestMcpElicitation", "discardContextCompaction",
      "requestUserInput", "reduceLiveItemEvent", "startLiveItem", "completeLiveItem",
      "consumeTracker", "finishObserved", "turnSnapshot", "completeManaged",
      "observeMcpProgress",
      "observeHubMcpBridge",
    ]) requiredFunction(dependencies[name], name);
    this.#d = dependencies;
  }

  async handle(message) {
    const d = this.#d;
    const receivedAt = Date.now();
    const { method, params = {}, id } = message;
    const replay = params.agentHubHydrationReplay === true || message.agentHubHydratedNotification === true;
    if (params.threadId && !message.agentHubOccurrenceOnly) d.invalidateThreadRead(params.threadId);
    if (method === "rawResponseItem/completed") {
      d.rememberRawCompactionItem(params.threadId, {
        turnId: params.turnId,
        item: params.item,
      });
    }
    if (id !== undefined && method) d.logError?.(`Codex server request received: ${method}`);
    const eventTurnId = params.turn?.id ?? params.turnId ?? null;
    let run = d.forEvent({
      turnId: eventTurnId,
      threadId: params.threadId,
      provider: "codex",
      allowThreadFallback: false,
    });
    if (!run && method === "turn/started" && eventTurnId) {
      const commandId = String(params.clientUserMessageId ?? params.turn?.clientUserMessageId ?? "").trim();
      if (commandId) {
        const pending = d.forEvent({ turnId: eventTurnId, threadId: params.threadId,
          provider: "codex", allowThreadFallback: true });
        if (pending?.status === "running" && !pending.turnId
          && pending.providerStart?.state === "requesting"
          && pending.clientUserMessageId === commandId) run = pending;
      }
      // A late task_started from a stopped turn cannot adopt a new unbound
      // input by Thread alone. The new RPC receipt/exact command readback can.
    }
    const exchangePosition = run ? this.#observeExchangeOrder(run, message, eventTurnId) : undefined;
    if (message.agentHubOccurrenceOnly) return;
    const eventTurn = method === "turn/completed"
      ? retainCodexTerminalItemPhases(run, params.turn) : params.turn;
    const terminalTrace = method === "turn/completed" && d.commandTrace && run?.status === "running"
      ? codexTerminalTraceInput(run, eventTurnId, "codex-terminal-event-received")
      : null;
    if (terminalTrace) d.commandTrace.recordBestEffort({
      ...terminalTrace, outcome: "succeeded", observedAtMs: receivedAt,
    });
    if (!replay && run?.status === "running" && params.threadId === run.threadId
      && eventTurnId && eventTurnId === run.turnId) {
      if (run.observer === true && !run.providerStart && method === "error" && typeof params.willRetry === "boolean") {
        run.providerStart = { turnId: eventTurnId };
      }
      const previous = run.providerStart?.connection;
      const update = codexConnectionUpdate(method, params, previous);
      if (run.providerStart?.turnId === eventTurnId
        && (update ? this.#newConnectionSignal(run, message, eventTurnId)
          : method === "turn/completed" || resumesCodexResponse(method, params))
        && setProviderConnection(run, update, { at: receivedAt })) {
        d.reindexRun(run, { turnId: run.turnId });
        saveStateBestEffort(d);
      }
    }
    if (run) {
      // The terminal snapshot can recover an item whose individual notification was lost.
      const completedItems = method === "item/completed" ? [params.item]
        : method === "turn/completed" ? eventTurn?.items ?? [] : [];
      let generatedImages = false;
      for (const item of completedItems) {
        if (method === "turn/completed" && item?.type === "agentMessage") {
          observeProviderText(d, run, eventTurnId, receivedAt, item.text, codexAgentMessagePhase(item), replay);
        }
        if (item?.type === "imageGeneration" && run.status === "running") {
          generatedImages = true;
          d.observeGeneratedImage?.(run, params.threadId, eventTurnId, item, params.completedAtMs);
        }
        if (item?.type !== "agentMessage" || !item.questions?.length) continue;
        await measureCodexTerminalPhase(
          terminalTrace ? d.commandTrace : null, run, eventTurnId, "codex-terminal-question",
          () => d.requestUserInput(item.id, {
            asyncItem: item, threadId: params.threadId, turnId: eventTurnId,
          }, run),
        );
      }
      if (generatedImages && method === "turn/completed" && params.turn?.itemsView === "full") {
        d.confirmGeneratedImages?.(run, params.threadId, eventTurn);
      }
    }
    if (method !== "mcpServer/elicitation/request" && [
      "item/started",
      "item/completed",
      "turn/diff/updated",
      "turn/completed",
    ].includes(method)) {
      d.observeMcpProgress({
        threadId: params.threadId,
        turnId: eventTurnId,
        method,
      });
    }
    if (run && !replay && startsProviderResponse(method)) {
      const firstEvent = markProviderFirstEvent(run, {
        turnId: eventTurnId,
        method,
        occurredAt: receivedAt,
        provider: "codex",
        observedAtHub: true,
      });
      if (firstEvent) {
        traceProviderReceipt(d, run, eventTurnId, "first-event", receivedAt);
        saveStateBestEffort(d);
      }
    }
    if (method === "thread/settings/updated") {
      d.applyThreadSettings(params.threadId, params.threadSettings);
      saveStateBestEffort(d);
    }
    if (method === "thread/status/changed" && run) {
      run.threadStatus = params.status ?? null;
      const flags = Array.isArray(params.status?.activeFlags) ? params.status.activeFlags : [];
      if (flags.includes("waitingOnApproval")) d.setStage(run, "Ожидается ответ пользователя…");
      saveStateBestEffort(d);
    }
    if (method === "turn/started") {
      const pendingCompaction = d.getCompaction(params.threadId);
      if (
        !run
        && eventTurnId
        && pendingCompaction?.status === "running"
        && !String(pendingCompaction.turnId ?? "").trim()
      ) {
        await d.beginCompaction(params.threadId, {
          origin: pendingCompaction.origin,
          turnId: eventTurnId,
          startedAt: params.startedAtMs,
          beforePercent: pendingCompaction.beforePercent,
        });
      }
      if (run && eventTurnId) {
        const previous = { turnId: run.turnId, threadId: run.threadId };
        run.turnId = eventTurnId;
        run.threadId = params.threadId ?? run.threadId;
        markProviderTurnAccepted(run, {
          turnId: eventTurnId,
          acceptedAt: params.startedAtMs ?? Date.now(),
          provider: "codex",
        });
        markProviderTurnEvent(run, {
          turnId: eventTurnId,
          method,
          occurredAt: params.startedAtMs ?? Date.now(),
          phase: "starting",
        });
        d.reindexRun(run, previous);
      }
      if (eventTurnId && !d.turnTokenUsage.has(eventTurnId)) {
        rememberBounded(d.turnTokenUsage, eventTurnId, { usage: emptyTokenUsage(), reported: false }, 200);
      }
      if (run && eventTurnId) saveStateBestEffort(d);
    }
    if (
      run
      && eventTurnId
      && method !== "turn/started"
      && method !== "turn/completed"
      && !replay
    ) {
      markProviderTurnEvent(run, {
        turnId: eventTurnId,
        method,
        occurredAt: receivedAt,
        phase: eventTelemetryPhase(method, params, d.isCompactionItem),
      });
    }
    if (method === "thread/tokenUsage/updated") {
      await d.mutateCompaction(params.threadId, () => {
        const compaction = d.getCompaction(params.threadId);
        const provisionalContext = isCompactionOnlyContextMeasurement(params, compaction);
        d.trackTokenUsage(params, {
          // A standalone compaction reports an intermediate token count with no
          // billable input/output. It still belongs in turn accounting, but it
          // is a preliminary size estimate rather than exact model usage.
          // The compaction owner retains it separately from later user usage.
          provisionalContext,
          ...(isGpt62UsageModel(run?.modelId) ? { model: run.modelId } : {}),
        });
        if (provisionalContext && compaction?.id) d.recordContextEstimate?.({
          operationId: compaction.id, threadId: params.threadId, turnId: eventTurnId,
          accepted: d.getCompaction(params.threadId)?.measurementKind === "estimated",
        });
      });
      saveStateBestEffort(d);
    }
    if (method === "turn/diff/updated" && run) {
      run.latestDiff = params.diff ?? run.latestDiff;
      d.taskDiffs.remember(d.taskKey(run), run.latestDiff);
      if (d.isSelectedRun(run)) d.setSelectedDiff(run.latestDiff);
      d.appendActivity(run, {
        id: `diff:${eventTurnId ?? run.turnId ?? run.id}`,
        type: "file",
        label: "Diff обновлён",
        detail: String(params.diff ?? "").split(/\r?\n/u).filter(Boolean).slice(0, 3).join(" · ").slice(0, 500),
        status: "completed",
      });
    }
    if (method === "item/agentMessage/delta" && run) {
      const delta = params.delta ?? "";
      const item = appendCodexAgentMessageDelta(run, {
        turnId: eventTurnId,
        itemId: params.itemId,
        delta,
        hydrationReplay: replay,
      });
      projectAgentTraceItem(d, run, item, params.itemId ?? "", exchangePosition);
      observeProviderText(d, run, eventTurnId, receivedAt, delta, item?.phase, replay);
      if (delta) d.noteActivity(run);
      d.scheduleProgress(run);
    }
    if ((method === "item/reasoning/summaryTextDelta" || method === "item/plan/delta") && run) {
      d.appendReasoning(run, params.delta);
      d.upsertReasoningBlock(run, { id: params.itemId, delta: params.delta, ...exchangePosition });
      observeProviderText(d, run, eventTurnId, receivedAt, params.delta, "reasoning", replay);
    }
    if (run) {
      const liveActivity = d.reduceLiveItemEvent(run, method, params);
      if (liveActivity) {
        d.appendActivity(run, liveActivity);
        d.noteActivity(run);
        d.scheduleProgress(run);
      }
    }
    if (method === "item/started") {
      if (d.isCompactionItem(params.item)) {
        if (run) markProviderTurnCompaction(run, {
          turnId: eventTurnId,
          stage: "started",
          occurredAt: params.startedAtMs ?? Date.now(),
        });
        await d.beginCompaction(params.threadId, {
          origin: "automatic",
          turnId: eventTurnId,
          itemId: params.item?.id,
          startedAt: params.startedAtMs,
          beforePercent: contextUsagePercent(d.contextUsage(params.threadId)),
        });
      }
      if (run) {
        const item = startCodexAgentMessage(run, { turnId: eventTurnId, item: params.item });
        if (params.item?.type === "agentMessage") {
          observeProviderText(d, run, eventTurnId, receivedAt, params.item.text, item?.phase, replay);
        }
        projectAgentTraceItem(d, run, item, params.item?.id ?? "", exchangePosition);
        d.startLiveItem(run, params.item);
        if (params.item?.type !== "userMessage") d.setStage(run, d.describeItem(params.item, false));
        const activity = d.itemActivity(params.item, false);
        if (activity) d.appendActivity(run, { ...activity, ...exchangePosition });
      }
    }
    if (method === "item/completed") {
      if (d.isCompactionItem(params.item)) {
        if (run) markProviderTurnCompaction(run, {
          turnId: eventTurnId,
          stage: "completed",
          occurredAt: params.completedAtMs ?? Date.now(),
        });
        await d.beginCompactionCleanup(params.threadId, {
          turnId: eventTurnId, itemId: params.item?.id, compactedAt: params.completedAtMs ?? receivedAt,
        });
      }
      if (run) {
        const item = completeCodexAgentMessage(run, { turnId: eventTurnId, item: params.item });
        if (params.item?.type === "agentMessage") {
          observeProviderText(d, run, eventTurnId, receivedAt, params.item.text, item?.phase, replay);
        }
        projectAgentTraceItem(d, run, item, params.item?.id ?? "", exchangePosition);
        d.completeLiveItem(run, params.item);
        if (params.item?.type !== "userMessage") d.setStage(run, d.describeItem(params.item, true));
        const activity = d.itemActivity(params.item, true);
        if (activity) d.appendActivity(run, { ...activity, ...exchangePosition });
        if (params.item?.type === "mcpToolCall") {
          const call = {
            id: String(params.item.id ?? "").trim(),
            server: String(params.item.server ?? "").trim(),
            tool: String(params.item.tool ?? "").trim(),
            status: params.item.error ? "failed" : "completed",
          };
          const calls = new Map((run.mcpCalls ?? []).map((item) => [item.id, item]));
          if (call.id) calls.set(call.id, call);
          run.mcpCalls = [...calls.values()];
          run.toolMetricsKnown = true;
        }
      }
      await d.observeHubMcpBridge({ method, item: params.item, run });
    }
    if (method === "thread/compacted") {
      const threadId = String(params.threadId ?? run?.threadId ?? "").trim();
      const modernItemAlreadyHandled = Boolean(d.getCompaction(threadId)?.itemId);
      await d.beginCompactionCleanup(threadId, { turnId: eventTurnId });
      if (run && !modernItemAlreadyHandled) d.appendActivity(run, {
        id: `compaction:${eventTurnId ?? run.turnId ?? run.id}`,
        type: "compaction", label: "Контекст свёрнут", status: "completed",
      });
    }

    if (method === "item/commandExecution/requestApproval") {
      d.appendActivity(run, {
        id: `approval:${id}`, type: "approval", label: "Ожидается разрешение на команду",
        detail: String(params.command ?? "").replace(/\s+/g, " ").slice(0, 500), status: "waiting",
      });
      await d.requestApproval(id, "command", params, d.formatCommandApproval(params, run), run);
    } else if (method === "item/fileChange/requestApproval") {
      d.appendActivity(run, {
        id: `approval:${id}`, type: "approval", label: "Ожидается разрешение на изменение файлов", status: "waiting",
      });
      await d.requestApproval(id, "file", params, d.formatFileApproval(params), run);
    } else if (method === "item/permissions/requestApproval") {
      d.appendActivity(run, {
        id: `approval:${id}`, type: "approval", label: "Ожидается разрешение",
        detail: String(params.reason ?? "").slice(0, 500), status: "waiting",
      });
      await d.requestApproval(id, "permissions", params, d.formatPermissionsApproval(params), run);
    } else if (method === "mcpServer/elicitation/request") {
      await d.requestMcpElicitation(id, params, run);
    } else if (method === "item/tool/requestUserInput") {
      d.appendActivity(run, {
        id: `input:${id}`,
        type: "approval",
        label: "Codex ожидает ответ пользователя",
        status: "waiting",
      });
      await d.requestUserInput(id, params, run);
    } else if (method === "turn/completed") {
      if (run) {
        markProviderTurnCompleted(run, {
          turnId: eventTurnId,
          completedAt: params.completedAtMs ?? Date.now(),
        });
      }
      const completedCompaction = eventTurn?.items?.findLast?.((item) => d.isCompactionItem(item));
      if (completedCompaction) {
        await measureCodexTerminalQueue(
          d.commandTrace, terminalTrace, "codex-terminal-compaction-cleanup",
          (...timing) => d.beginCompactionCleanup(params.threadId, {
            turnId: eventTurnId, itemId: completedCompaction.id, compactedAt: params.completedAtMs ?? receivedAt,
          }, ...timing),
        );
      }
      await measureCodexTerminalQueue(
        d.commandTrace, terminalTrace, "codex-terminal-compaction-settle",
        (...timing) => d.settleCompactionTurn(params.threadId, {
          turnId: eventTurnId, status: eventTurn?.status,
        }, ...timing),
      );
      if (run) {
        const hydrateTrace = terminalTrace && d.commandTrace.startBestEffortSpan({
          ...terminalTrace, stage: "codex-terminal-event-hydrate",
        });
        let hydrated = false;
        try {
          hydrateCodexAgentMessages(run, eventTurn?.items, { turnId: eventTurnId });
          d.replaceActivityGroups(run, d.turnActivityGroups(eventTurn));
          hydrated = true;
        } finally {
          hydrateTrace?.finish({ outcome: hydrated ? "succeeded" : "failed" });
        }
      }
      if (!run) {
        d.turnTokenUsage.delete(eventTurnId);
        d.speechButtons.delete(eventTurnId);
        const temporaryFiles = d.temporaryFiles.get(eventTurnId) ?? [];
        d.temporaryFiles.delete(eventTurnId);
        await Promise.all(temporaryFiles.map((file) => (d.removeFile ?? ((value) => unlink(value).catch(() => {})))(file)));
        d.logWarn?.(`Completed Codex turn ${eventTurnId ?? "unknown"} has no registered task run`);
        if (!replay && eventTurn?.status === "completed") {
          void Promise.resolve(d.completeUnregisteredTurn?.({
            threadId: params.threadId, turnId: eventTurnId,
          })).catch((error) => d.logWarn?.(`Post-turn context maintenance failed: ${error.message}`));
        }
        return;
      }
      if (run.status !== "running") return;
      const completedTurnId = eventTurnId ?? run.turnId;
      if (await measureCodexTerminalPhase(
        terminalTrace ? d.commandTrace : null, run, completedTurnId, "codex-terminal-check-internal",
        () => d.discardContextCompaction(run, completedTurnId),
      )) return;
      if (run.observer === true) {
        const tracker = d.consumeTracker(completedTurnId);
        d.speechButtons.delete(completedTurnId);
        const temporaryFiles = d.temporaryFiles.get(completedTurnId) ?? [];
        d.temporaryFiles.delete(completedTurnId);
        await Promise.all(temporaryFiles.map((file) => (d.removeFile ?? ((value) => unlink(value).catch(() => {})))(file)));
        await d.finishObserved(run, {
          ...d.turnSnapshot(eventTurn), turnId: completedTurnId,
          executionOwner: run.executionOwner, tokenTracker: tracker,
        });
        return;
      }
      await d.completeManaged(run, { eventTurn, completedTurnId });
    }
  }
}
