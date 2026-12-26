import path from "node:path";
import { normalizedCodexResponseAnnotationReferences } from "./codex-response-annotation.mjs";
import { normalizeTaskExecutionOwner, TASK_EXECUTION_OWNERS } from "./task-execution-owner.mjs";
import { normalizeProviderRunTerminalStatus } from "./provider-run-terminal.mjs";
import { AGENT_PROVIDER_IDS } from "./workspace-stream-identity.mjs";

function normalizedProjectRoot(projectRoot) {
  const resolved = path.resolve(String(projectRoot ?? ""));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function taskRunKey({ streamId, provider, projectRoot, threadId }) {
  const normalizedStreamId = String(streamId ?? "").trim();
  const normalizedProvider = String(provider ?? "").trim().toLowerCase();
  const normalizedThreadId = String(threadId ?? "").trim();
  if (normalizedStreamId && normalizedProvider && normalizedThreadId) {
    return `stream\0${normalizedStreamId}\0${normalizedProvider}\0${normalizedThreadId}`;
  }
  if (normalizedStreamId) return `stream\0${normalizedStreamId}`;
  return `${normalizedProvider}\0${normalizedProjectRoot(projectRoot)}\0${normalizedThreadId}`;
}

export function legacyTaskRunKeys({ streamId, provider, projectRoot, threadId }) {
  const normalizedStreamId = String(streamId ?? "").trim();
  const normalizedProvider = String(provider ?? "").trim().toLowerCase();
  const normalizedThreadId = String(threadId ?? "").trim();
  return [
    normalizedStreamId ? `stream\0${normalizedStreamId}` : "",
    normalizedProvider && normalizedThreadId
      ? `${normalizedProvider}\0${normalizedProjectRoot(projectRoot)}\0${normalizedThreadId}`
      : "",
  ].filter(Boolean);
}

function progressState({ stage, reasoning = "", displayRequested }) {
  const now = new Date().toISOString();
  return {
    responseText: "",
    responseItems: [],
    status: "running",
    startedAt: now,
    progressMessageIds: [],
    progressStage: stage,
    progressReasoning: reasoning,
    activities: [],
    lastMeaningfulProgressAt: now,
    lastProgressText: "",
    progressStartTimer: null,
    progressTimer: null,
    progressUpdateInFlight: false,
    progressUpdatePending: false,
    displayRequested,
    latestDiff: "",
    gitBaseline: null,
    process: null,
  };
}

export function createManagedTaskRun(value) {
  const telegramDeliveryRequested = value.telegramDeliveryRequested !== false;
  return {
    id: crypto.randomUUID(),
    turnId: null,
    sessionId: value.provider === "claude" ? value.threadId : null,
    ...value,
    ...progressState({
      stage: "Поток принят.",
      displayRequested: telegramDeliveryRequested,
    }),
    telegramDeliveryRequested,
    observer: false,
  };
}

function providerLabel(provider) {
  const id = String(provider ?? "").trim().toLowerCase();
  return id === "opencode" ? "OpenCode" : id === "claude" ? "Claude" : "Codex";
}

function eventTimestamp(value = Date.now()) {
  const timestamp = value instanceof Date
    ? value.getTime()
    : typeof value === "string"
      ? Date.parse(value)
      : Number(value);
  return new Date(Number.isFinite(timestamp) ? timestamp : Date.now()).toISOString();
}

export function taskOccupancyIdentity(value) {
  const streamId = String(value?.streamId ?? "").trim();
  const provider = String(value?.provider ?? "").trim().toLowerCase();
  const threadId = String(value?.threadId ?? "").trim();
  if (streamId && provider && threadId) {
    return { key: taskRunKey({ ...value, streamId, provider, threadId }), binding: "exact" };
  }
  if (streamId) {
    return { key: taskRunKey({ streamId }), binding: "provisional" };
  }
  if (provider && threadId) {
    return { key: taskRunKey({ ...value, streamId: null, provider, threadId }), binding: "exact" };
  }
  return null;
}

const PROVIDER_TELEMETRY_SAMPLE_INTERVAL_MS = 250;
const PROVIDER_TELEMETRY_TIMELINE_LIMIT = 32;
export const CODEX_WAITING_FOR_UPDATE = "Ожидаем обновления от Codex…";
export const CODEX_ACCEPTED_WAITING = "Codex принял ход. Ожидаем обновления…";

function eventTimeMs(value = Date.now()) {
  const timestamp = value instanceof Date
    ? value.getTime()
    : typeof value === "string"
      ? Date.parse(value)
      : Number(value);
  return Number.isFinite(timestamp) ? timestamp : Date.now();
}

function providerStartForTurn(run, turnId) {
  const providerStart = run?.providerStart;
  const exactTurnId = String(turnId ?? "").trim();
  if (!providerStart || !exactTurnId || String(providerStart.turnId ?? "") !== exactTurnId) return null;
  return providerStart;
}

function baselineTimeMs(providerStart) {
  const numeric = optionalTimeMs(providerStart?.turnStartedAtMs);
  if (Number.isFinite(numeric)) return numeric;
  const timestamp = Date.parse(String(providerStart?.acceptedAt ?? providerStart?.requestedAt ?? ""));
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}

function recordMaximumGap(providerStart, key, previousAtMs, occurredAtMs) {
  if (!Number.isFinite(previousAtMs) || occurredAtMs < previousAtMs) return;
  providerStart[key] = Math.max(Number(providerStart[key]) || 0, occurredAtMs - previousAtMs);
}

function appendProviderTelemetryMilestone(providerStart, milestone) {
  if (!providerStart) return;
  const value = {
    atMs: eventTimeMs(milestone.atMs),
    type: String(milestone.type ?? "event").trim() || "event",
    phase: String(milestone.phase ?? "").trim() || null,
    method: String(milestone.method ?? "").trim() || null,
  };
  const timeline = Array.isArray(providerStart.timeline) ? providerStart.timeline : [];
  const previous = timeline.at(-1);
  if (
    previous
    && previous.type === value.type
    && previous.phase === value.phase
    && previous.method === value.method
  ) return;
  timeline.push(value);
  if (timeline.length > PROVIDER_TELEMETRY_TIMELINE_LIMIT) {
    timeline.splice(0, timeline.length - PROVIDER_TELEMETRY_TIMELINE_LIMIT);
  }
  providerStart.timeline = timeline;
}

function optionalTimeMs(value) {
  if (value == null || value === "") return null;
  const timestamp = value instanceof Date
    ? value.getTime()
    : typeof value === "string"
      ? Date.parse(value)
      : Number(value);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}

export function markProviderTurnEvent(run, {
  turnId,
  method,
  occurredAt = Date.now(),
  phase = "",
} = {}) {
  const providerStart = providerStartForTurn(run, turnId);
  if (!providerStart) return false;
  const occurredAtMs = eventTimeMs(occurredAt);
  if (method === "turn/started" && optionalTimeMs(providerStart.turnStartedAtMs) == null) {
    providerStart.turnStartedAtMs = occurredAtMs;
  }
  const previousAtMs = optionalTimeMs(providerStart.lastEventAtMs);
  const baselineAtMs = Number.isFinite(previousAtMs) ? previousAtMs : baselineTimeMs(providerStart);
  recordMaximumGap(providerStart, "maxEventGapMs", baselineAtMs, occurredAtMs);
  const exactPhase = String(phase ?? "").trim();
  const phaseChanged = exactPhase && exactPhase !== providerStart.phase;
  if (phaseChanged || method === "turn/started" || method === "turn/completed") {
    appendProviderTelemetryMilestone(providerStart, {
      atMs: occurredAtMs,
      type: method === "turn/completed" ? "completed" : "phase",
      phase: exactPhase,
      method,
    });
  }
  if (
    Number.isFinite(previousAtMs)
    && occurredAtMs >= previousAtMs
    && occurredAtMs - previousAtMs < PROVIDER_TELEMETRY_SAMPLE_INTERVAL_MS
    && !phaseChanged
  ) return false;
  if (!Number.isFinite(previousAtMs) || occurredAtMs >= previousAtMs) {
    providerStart.lastEventAtMs = occurredAtMs;
    providerStart.lastEventMethod = String(method ?? "").trim() || null;
  }
  if (exactPhase) providerStart.phase = exactPhase;
  return true;
}

export function markProviderTurnContent(run, {
  turnId,
  occurredAt = Date.now(),
  kind = "reasoning",
  visible = false,
  observedAtHub = false,
} = {}) {
  const providerStart = providerStartForTurn(run, turnId);
  if (!providerStart) return false;
  const occurredAtMs = eventTimeMs(occurredAt);
  const previousContentAtMs = optionalTimeMs(providerStart.lastContentAtMs);
  const contentBaselineAtMs = Number.isFinite(previousContentAtMs)
    ? previousContentAtMs
    : baselineTimeMs(providerStart);
  recordMaximumGap(providerStart, "maxContentGapMs", contentBaselineAtMs, occurredAtMs);
  const firstContent = optionalTimeMs(providerStart.firstContentAtMs) == null;
  if (firstContent) {
    providerStart.firstContentAtMs = occurredAtMs;
    if (observedAtHub) providerStart.firstContentBoundary = "hub-received";
    appendProviderTelemetryMilestone(providerStart, {
      atMs: occurredAtMs,
      type: "first-content",
      phase: kind,
    });
  }
  if (
    !Number.isFinite(previousContentAtMs)
    || occurredAtMs - previousContentAtMs >= PROVIDER_TELEMETRY_SAMPLE_INTERVAL_MS
  ) providerStart.lastContentAtMs = occurredAtMs;
  const exactKind = String(kind ?? "").trim() || "reasoning";
  providerStart.phase = exactKind === "answer" ? "answering" : exactKind;
  if (visible) {
    const previousVisibleAtMs = optionalTimeMs(providerStart.lastVisibleAtMs);
    const visibleBaselineAtMs = Number.isFinite(previousVisibleAtMs)
      ? previousVisibleAtMs
      : baselineTimeMs(providerStart);
    recordMaximumGap(providerStart, "maxVisibleGapMs", visibleBaselineAtMs, occurredAtMs);
    const firstVisible = optionalTimeMs(providerStart.firstVisibleAtMs) == null;
    if (firstVisible) {
      providerStart.firstVisibleAtMs = occurredAtMs;
      if (observedAtHub) providerStart.firstVisibleBoundary = "hub-received";
      appendProviderTelemetryMilestone(providerStart, {
        atMs: occurredAtMs,
        type: "first-visible",
        phase: "answering",
      });
    }
    if (
      !Number.isFinite(previousVisibleAtMs)
      || occurredAtMs - previousVisibleAtMs >= PROVIDER_TELEMETRY_SAMPLE_INTERVAL_MS
    ) providerStart.lastVisibleAtMs = occurredAtMs;
  }
  return true;
}

export function markProviderTurnCompaction(run, {
  turnId,
  stage,
  occurredAt = Date.now(),
} = {}) {
  const providerStart = providerStartForTurn(run, turnId);
  if (!providerStart) return false;
  const occurredAtMs = eventTimeMs(occurredAt);
  const exactStage = String(stage ?? "").trim().toLowerCase();
  if (exactStage === "started") {
    providerStart.compactionStartedAtMs = occurredAtMs;
    providerStart.compactionCount = Math.max(0, Number(providerStart.compactionCount) || 0) + 1;
    appendProviderTelemetryMilestone(providerStart, {
      atMs: occurredAtMs,
      type: "compaction-started",
      phase: "compaction",
    });
    return true;
  }
  if (exactStage === "completed") {
    const startedAtMs = optionalTimeMs(providerStart.compactionStartedAtMs);
    const durationMs = startedAtMs == null ? null : Math.max(0, occurredAtMs - startedAtMs);
    providerStart.compactionCompletedAtMs = occurredAtMs;
    if (durationMs != null) {
      providerStart.compactionTotalMs = Math.max(0, Number(providerStart.compactionTotalMs) || 0) + durationMs;
      providerStart.compactionMaxMs = Math.max(Number(providerStart.compactionMaxMs) || 0, durationMs);
    }
    appendProviderTelemetryMilestone(providerStart, {
      atMs: occurredAtMs,
      type: "compaction-completed",
      phase: "compaction",
    });
    return true;
  }
  return false;
}

export function providerTurnTelemetrySnapshot(run, {
  turnId = run?.turnId,
  status = run?.status,
  completedAtMs = run?.providerStart?.completedAtMs,
} = {}) {
  const providerStart = providerStartForTurn(run, turnId);
  if (!providerStart) return null;
  const startedAtMs = optionalTimeMs(run?.startedAt)
    ?? optionalTimeMs(providerStart.requestedAt)
    ?? optionalTimeMs(providerStart.acceptedAt);
  const terminalAtMs = optionalTimeMs(providerStart.completedAtMs) ?? optionalTimeMs(completedAtMs);
  return {
    provider: String(run?.provider ?? "").trim().toLowerCase(),
    threadId: String(run?.threadId ?? "").trim(),
    turnId: String(turnId ?? "").trim(),
    workspaceId: String(run?.workspaceId ?? "").trim() || null,
    streamId: String(run?.streamId ?? "").trim() || null,
    taskThreadId: String(run?.taskThreadId ?? run?.threadId ?? "").trim(),
    runId: String(run?.id ?? "").trim() || null,
    model: String(run?.modelId ?? run?.model ?? "").trim() || null,
    serviceTier: String(run?.serviceTier ?? "").trim() || null,
    status: String(status ?? "").trim() || null,
    finalPhase: String(providerStart.phase ?? "").trim() || null,
    firstEventMethod: String(providerStart.firstEventMethod ?? "").trim() || null,
    lastEventMethod: String(providerStart.lastEventMethod ?? "").trim() || null,
    startedAtMs,
    requestedAtMs: optionalTimeMs(providerStart.requestedAt),
    acceptedAtMs: optionalTimeMs(providerStart.acceptedAt),
    turnStartedAtMs: optionalTimeMs(providerStart.turnStartedAtMs),
    firstEventAtMs: optionalTimeMs(providerStart.firstEventAt),
    firstContentAtMs: optionalTimeMs(providerStart.firstContentAtMs),
    firstVisibleAtMs: optionalTimeMs(providerStart.firstVisibleAtMs),
    ...(providerStart.firstEventBoundary ? { firstEventBoundary: providerStart.firstEventBoundary } : {}),
    ...(providerStart.firstContentBoundary ? { firstContentBoundary: providerStart.firstContentBoundary } : {}),
    ...(providerStart.firstVisibleBoundary ? { firstVisibleBoundary: providerStart.firstVisibleBoundary } : {}),
    lastEventAtMs: optionalTimeMs(providerStart.lastEventAtMs),
    lastContentAtMs: optionalTimeMs(providerStart.lastContentAtMs),
    lastVisibleAtMs: optionalTimeMs(providerStart.lastVisibleAtMs),
    completedAtMs: terminalAtMs,
    maxEventGapMs: Math.max(0, Number(providerStart.maxEventGapMs) || 0),
    maxContentGapMs: Math.max(0, Number(providerStart.maxContentGapMs) || 0),
    maxVisibleGapMs: Math.max(0, Number(providerStart.maxVisibleGapMs) || 0),
    compaction: {
      count: Math.max(0, Number(providerStart.compactionCount) || 0),
      totalMs: Math.max(0, Number(providerStart.compactionTotalMs) || 0),
      maxMs: Math.max(0, Number(providerStart.compactionMaxMs) || 0),
      startedAtMs: optionalTimeMs(providerStart.compactionStartedAtMs),
      completedAtMs: optionalTimeMs(providerStart.compactionCompletedAtMs),
    },
    timeline: Array.isArray(providerStart.timeline)
      ? providerStart.timeline.map((item) => ({ ...item }))
      : [],
  };
}

export function markProviderTurnCompleted(run, {
  turnId,
  completedAt = Date.now(),
} = {}) {
  const providerStart = providerStartForTurn(run, turnId);
  if (!providerStart) return false;
  const completedAtMs = eventTimeMs(completedAt);
  markProviderTurnEvent(run, {
    turnId,
    method: "turn/completed",
    occurredAt: completedAtMs,
    phase: "completed",
  });
  providerStart.completedAtMs = completedAtMs;
  providerStart.phase = "completed";
  return true;
}

export function markProviderTurnRequested(run, {
  clientUserMessageId = run?.clientUserMessageId,
  requestedAt = Date.now(),
  provider = run?.provider,
} = {}) {
  if (!run) return null;
  const requestedAtIso = eventTimestamp(requestedAt);
  run.providerStart = {
    state: "requesting",
    clientUserMessageId: String(clientUserMessageId ?? "").trim() || null,
    requestedAt: requestedAtIso,
    turnId: null,
    acceptedAt: null,
    firstEventAt: null,
    firstEventMethod: null,
  };
  run.progressStage = `Отправляю запрос ${providerLabel(provider)}…`;
  run.lastMeaningfulProgressAt = requestedAtIso;
  return run.providerStart;
}

export function providerTurnAcceptance(run) {
  const start = run?.providerStart;
  const turnId = String(run?.turnId ?? "").trim();
  const accepted = Boolean(turnId) && turnId === String(start?.turnId ?? "").trim()
    && ["accepted-awaiting-first-event", "observed"].includes(start?.state);
  const acceptedAt = accepted && Number.isFinite(Date.parse(start?.acceptedAt ?? ""))
    ? String(start.acceptedAt) : null;
  return { accepted, acceptedAt };
}

export function markProviderTurnAccepted(run, {
  turnId,
  acceptedAt = Date.now(),
  provider = run?.provider,
} = {}) {
  if (!run) return null;
  const exactTurnId = String(turnId ?? "").trim();
  if (!exactTurnId) return null;
  const previous = run.providerStart;
  const sameTurn = String(previous?.turnId ?? "") === exactTurnId;
  if (sameTurn && ["accepted-awaiting-first-event", "observed"].includes(previous?.state)) return previous;
  const acceptedAtIso = sameTurn && previous?.acceptedAt
    ? String(previous.acceptedAt)
    : eventTimestamp(acceptedAt);
  run.providerStart = {
    state: "accepted-awaiting-first-event",
    clientUserMessageId: String(
      previous?.clientUserMessageId ?? run.clientUserMessageId ?? "",
    ).trim() || null,
    requestedAt: previous?.requestedAt ?? null,
    turnId: exactTurnId,
    acceptedAt: acceptedAtIso,
    firstEventAt: null,
    firstEventMethod: null,
    ...((sameTurn || previous?.turnId == null) && previous?.connectionRevision
      ? { connectionRevision: previous.connectionRevision } : {}),
  };
  run.progressStage = provider === "codex"
    ? CODEX_ACCEPTED_WAITING : `${providerLabel(provider)} принял ход. Ожидается первый ответ…`;
  run.lastMeaningfulProgressAt = acceptedAtIso;
  return run.providerStart;
}

export function markProviderFirstEvent(run, {
  turnId,
  method,
  occurredAt = Date.now(),
  provider = run?.provider,
  observedAtHub = false,
} = {}) {
  const providerStart = run?.providerStart;
  const exactTurnId = String(turnId ?? "").trim();
  if (
    !providerStart
    || providerStart.state !== "accepted-awaiting-first-event"
    || !exactTurnId
    || String(providerStart.turnId ?? "") !== exactTurnId
  ) return false;
  const firstEventAt = eventTimestamp(occurredAt);
  run.providerStart = {
    ...providerStart,
    state: "observed",
    firstEventAt,
    firstEventMethod: String(method ?? "").trim() || null,
    ...(observedAtHub ? { firstEventBoundary: "hub-received" } : {}),
  };
  if (provider !== "codex") run.progressStage = `${providerLabel(provider)} начал отвечать…`;
  run.lastMeaningfulProgressAt = firstEventAt;
  return true;
}

export function createObservedTaskRun(value, snapshot = {}) {
  const run = {
    id: crypto.randomUUID(),
    turnId: value.turnId ?? null,
    sessionId: value.provider === "claude" ? value.threadId : null,
    ...value,
    ...progressState({
      stage: snapshot.stage ?? "Подключение к выполняющемуся потоку…",
      reasoning: snapshot.reasoning ?? "",
      displayRequested: false,
    }),
    responseText: snapshot.answer ?? "",
    ...(snapshot.responseItem?.id ? {
      responseItemId: snapshot.responseItem.id,
      responseItems: [structuredClone(snapshot.responseItem)],
    } : {}),
    observedInitialResponseText: String(snapshot.answer ?? ""),
    observedResponseChanged: false,
    observerTimer: null,
    observer: true,
  };
  applyObservedResponseAnnotationReferences(run, snapshot);
  const snapshotStartedAt = Date.parse(String(snapshot.startedAt ?? ""));
  if (Number.isFinite(snapshotStartedAt)) {
    run.startedAt = new Date(snapshotStartedAt).toISOString();
  }
  return run;
}

export function taskRunIsActive(run) {
  if (!run || typeof run !== "object") return false;
  if (run.localAdmissionReleased === true) return false;
  const status = String(run?.status ?? "running").trim().toLowerCase();
  return status === "running" || status === "finishing";
}

// This identity is captured only from the canonical persisted runtime snapshot.
// Submission time, PID, Thread activity and caller-supplied proof are not provenance.
export function localExecutionIdentity(run) {
  if (run?.provider !== "codex" || run.observer === true
    || normalizeTaskExecutionOwner(run.executionOwner) !== TASK_EXECUTION_OWNERS.HUB
    || !["running", "finishing"].includes(run.status)
    || normalizeProviderRunTerminalStatus(run.providerTerminalStatus)
    || !providerTurnAcceptance(run).accepted) return null;
  const fields = ["id", "threadId", "turnId", "clientUserMessageId", "startedAt"];
  if (fields.some(key => typeof run[key] !== "string" || !run[key].trim()
    || run[key].length > 512)) return null;
  const start = run.providerStart;
  if (start.clientUserMessageId !== run.clientUserMessageId) return null;
  const times = [run.startedAt, start.requestedAt, start.acceptedAt].map(Date.parse);
  if (times.some(time => !Number.isFinite(time))
    || times[0] > times[1] || times[1] > times[2]) return null;
  return {
    runId: run.id, provider: run.provider, threadId: run.threadId, turnId: run.turnId,
    commandId: run.clientUserMessageId, streamId: run.streamId ?? null,
    startedAt: run.startedAt, requestedAt: start.requestedAt, acceptedAt: start.acceptedAt,
  };
}

export function validLocalExecutionRetirement(record) {
  const key = record?.identity;
  const proof = record?.proof;
  if (proof?.kind === "previous-hub-local-execution") {
    return Boolean(AGENT_PROVIDER_IDS.includes(key?.provider)
      && typeof key.runId === "string" && key.runId.length > 0
      && key.runId.length <= 512
      && ["threadId", "turnId", "commandId", "streamId"].every(name => (
        key[name] === null || (typeof key[name] === "string" && key[name].length <= 512)
      ))
      && proof.source === "canonical-runtime-snapshot"
      && Number.isFinite(Date.parse(proof.restoredAt)));
  }
  const boot = Date.parse(proof?.bootTime);
  const restored = Date.parse(proof?.restoredAt);
  return Boolean(key?.provider === "codex"
    && ["runId", "threadId", "turnId", "commandId"].every(name => (
      typeof key[name] === "string" && key[name].length > 0 && key[name].length <= 512
    ))
    && proof?.kind === "system-restart-after-local-execution"
    && proof.source === "Win32_OperatingSystem.LastBootUpTime"
    && Number.isFinite(boot) && Number.isFinite(restored) && boot <= restored
    && [key.startedAt, key.requestedAt, key.acceptedAt].every(time => (
      Number.isFinite(Date.parse(time)) && Date.parse(time) < boot
    ))
    && Date.parse(key.startedAt) <= Date.parse(key.requestedAt)
    && Date.parse(key.requestedAt) <= Date.parse(key.acceptedAt));
}

// Local runtime-snapshot custody is independent of provider execution. A saved
// observer, an unacknowledged launch and a legacy Hub run are all records of a
// previous process, never a current in-memory admission owner.
export function persistedLocalExecutionIdentity(run) {
  if (!run || !AGENT_PROVIDER_IDS.includes(run.provider)
    || !["running", "finishing"].includes(run.status)
    || typeof run.id !== "string" || !run.id || run.id.length > 512) return null;
  const retirement = run.localExecutionRetirement;
  if (retirement?.proof?.kind === "previous-hub-local-execution") {
    // Late provider telemetry may refine start and acceptance times. It cannot
    // redefine the previous process's already committed local custody.
    const original = retirement.identity;
    const binding = { runId: run.id, provider: run.provider,
      threadId: run.threadId ?? null, turnId: run.turnId ?? null,
      commandId: run.clientUserMessageId ?? null, streamId: run.streamId ?? null };
    if (!validLocalExecutionRetirement(retirement)
      || Object.keys(binding).some(key => binding[key] !== original?.[key])) {
      throw new Error("local execution retirement identity changed");
    }
    // This snapshot hint still requires exact full-key lifecycle-store
    // readback; neither runId alone nor the serialized proof grants release.
    return structuredClone(original);
  }
  return localExecutionIdentity(run) ?? {
    runId: run.id, provider: run.provider,
    threadId: run.threadId ?? null, turnId: run.turnId ?? null,
    commandId: run.clientUserMessageId ?? null, streamId: run.streamId ?? null,
    startedAt: run.startedAt ?? null,
    requestedAt: run.providerStart?.requestedAt ?? null,
    acceptedAt: run.providerStart?.acceptedAt ?? null,
  };
}

export class TaskRunRegistry {
  #byId = new Map();
  #byTask = new Map();
  #byTurn = new Map();
  #revision = 0;
  #restoredLocalExecutions = new WeakMap();

  constructor(runs = []) {
    for (const run of runs) this.add(run);
  }

  add(run) {
    if (!run?.id) throw new Error("run id is required");
    if (this.#byId.get(run.id) === run) return run;
    if (run.localAdmissionReleased === true || this.#byId.has(run.id)) {
      throw new Error("cannot reacquire a retained local execution identity");
    }
    run.localAdmissionReleased = false;
    const key = taskRunKey(run);
    const existing = this.#byTask.get(key);
    if (existing && existing !== run && taskRunIsActive(existing)) {
      throw new Error("this task is already running");
    }
    this.#byId.set(run.id, run);
    this.#byTask.set(key, run);
    if (run.turnId) this.#byTurn.set(run.turnId, run);
    this.#revision += 1;
    return run;
  }

  addRestored(run, savedRun) {
    const retired = run.localAdmissionReleased === true;
    if (retired) {
      // Only the restoration owner may set this after exact lifecycle-store readback.
      if (this.#byId.has(run.id)) throw new Error("duplicate restored run identity");
      this.#byId.set(run.id, run);
      if (run.turnId) {
        if (this.#byTurn.has(run.turnId)) throw new Error("duplicate restored turn identity");
        this.#byTurn.set(run.turnId, run);
      }
      this.#revision += 1;
    } else this.add(run);
    const identity = persistedLocalExecutionIdentity(savedRun);
    if (identity) this.#restoredLocalExecutions.set(run, {
      identity, restoredAt: new Date().toISOString(),
    });
    return run;
  }

  restoredLocalExecution(run) {
    if (this.#byId.get(run?.id) !== run) return null;
    const provenance = this.#restoredLocalExecutions.get(run);
    return provenance ? structuredClone(provenance) : null;
  }

  releaseLocalAdmission(run, disposition) {
    if (disposition?.proof?.kind === "previous-hub-local-execution"
      && JSON.stringify(this.#restoredLocalExecutions.get(run)?.identity)
        !== JSON.stringify(disposition?.identity)) return false;
    if (this.#byId.get(run?.id) !== run
      || !validLocalExecutionRetirement(disposition)
      || JSON.stringify(disposition?.proof?.kind === "previous-hub-local-execution"
        ? persistedLocalExecutionIdentity(run) : localExecutionIdentity(run)) !== JSON.stringify(disposition?.identity)) {
      return false;
    }
    if (run.localAdmissionReleased === true) return true;
    if (this.forTask(run) !== run) return false;
    run.localExecutionRetirement = structuredClone(disposition);
    run.localAdmissionReleased = true;
    for (const [key, indexed] of this.#byTask) {
      if (indexed === run) this.#byTask.delete(key);
    }
    // Keep exact run/turn lookup for late provider events and retained UNKNOWN.
    this.#revision += 1;
    return true;
  }

  reindex(run) {
    if (!run?.id || this.#byId.get(run.id) !== run) {
      throw new Error("cannot reindex an inactive task run");
    }
    const newKey = taskRunKey(run);
    const taskCollision = this.#byTask.get(newKey);
    if (run.localAdmissionReleased !== true
      && taskCollision && taskCollision !== run && taskRunIsActive(taskCollision)) {
      throw new Error("this task is already running");
    }
    if (run.turnId) {
      const turnCollision = this.#byTurn.get(run.turnId);
      if (turnCollision && turnCollision !== run) throw new Error("this turn is already running");
    }
    for (const [key, indexedRun] of this.#byTask) {
      if (indexedRun === run) this.#byTask.delete(key);
    }
    for (const [turnId, indexedRun] of this.#byTurn) {
      if (indexedRun === run) this.#byTurn.delete(turnId);
    }
    if (run.localAdmissionReleased !== true) this.#byTask.set(newKey, run);
    if (run.turnId) this.#byTurn.set(run.turnId, run);
    this.#revision += 1;
    return run;
  }

  touch(run) {
    if (!run?.id || this.#byId.get(run.id) !== run) return false;
    this.#revision += 1;
    return true;
  }

  bindStream({ provider, threadId, streamId }) {
    const normalizedStreamId = String(streamId ?? "").trim();
    const normalizedProvider = String(provider ?? "").trim().toLowerCase();
    const normalizedThreadId = String(threadId ?? "").trim();
    if (!normalizedStreamId || !normalizedProvider || !normalizedThreadId) return null;
    const matches = this.values().filter((run) => (
      taskRunIsActive(run)
      &&
      String(run.provider ?? "").trim().toLowerCase() === normalizedProvider
      && String(run.threadId ?? "").trim() === normalizedThreadId
    ));
    if (matches.length !== 1) return null;
    const [run] = matches;
    if (String(run.streamId ?? "").trim() === normalizedStreamId) return run;
    const nextKey = taskRunKey({ ...run, streamId: normalizedStreamId });
    const taskCollision = this.#byTask.get(nextKey);
    if (taskCollision && taskCollision !== run) throw new Error("this task is already running");
    run.streamId = normalizedStreamId;
    return this.reindex(run);
  }

  remove(runOrId) {
    const run = typeof runOrId === "string" ? this.#byId.get(runOrId) : runOrId;
    if (!run) return null;
    this.#byId.delete(run.id);
    // A run can acquire its final thread/project binding after registration.
    // Removal must therefore use object identity as the source of truth instead
    // of trusting that the current fields still reproduce every indexed key.
    for (const [key, indexedRun] of this.#byTask) {
      if (indexedRun === run) this.#byTask.delete(key);
    }
    for (const [turnId, indexedRun] of this.#byTurn) {
      if (indexedRun === run) this.#byTurn.delete(turnId);
    }
    this.#revision += 1;
    return run;
  }

  ownsAdmission(run) {
    return this.#byId.get(run?.id) === run && taskRunIsActive(run);
  }

  forTask(task) {
    const exact = this.#byTask.get(taskRunKey(task)) ?? null;
    if (taskRunIsActive(exact)) return exact;

    const normalizedStreamId = String(task?.streamId ?? "").trim();
    if (normalizedStreamId && !String(task?.threadId ?? "").trim()) {
      const matches = this.values().filter((run) => (
        taskRunIsActive(run) && String(run.streamId ?? "").trim() === normalizedStreamId
      ));
      return matches.length === 1 ? matches[0] : null;
    }

    const normalizedProvider = String(task?.provider ?? "").trim().toLowerCase();
    const normalizedThreadId = String(task?.threadId ?? "").trim();
    if (!normalizedProvider || !normalizedThreadId) return null;
    const matches = this.values().filter((run) => (
      taskRunIsActive(run)
      &&
      String(run.provider ?? "").trim().toLowerCase() === normalizedProvider
      && String(run.threadId ?? "").trim() === normalizedThreadId
    ));
    if (matches.length !== 1) return null;
    return String(task?.streamId ?? "").trim() ? this.bindStream(task) : matches[0];
  }

  forEvent({ turnId, threadId, provider = "codex", allowThreadFallback = false }) {
    if (turnId && this.#byTurn.has(turnId)) return this.#byTurn.get(turnId);
    if (!allowThreadFallback) return null;
    const normalizedThreadId = String(threadId ?? "").trim();
    if (!normalizedThreadId) return null;
    const matches = this.values().filter((run) => (
      run.provider === provider && String(run.threadId ?? "").trim() === normalizedThreadId
      && (!turnId || !run.turnId)
    ));
    return matches.length === 1 ? matches[0] : null;
  }

  inProject(projectRoot, { excludeTask = null } = {}) {
    const root = normalizedProjectRoot(projectRoot);
    const excludedKey = excludeTask ? taskRunKey(excludeTask) : null;
    return this.values().filter((run) => (
      normalizedProjectRoot(run.projectRoot) === root
      && (!excludedKey || taskRunKey(run) !== excludedKey)
    ));
  }

  values() {
    return this.retainedValues().filter(run => run.localAdmissionReleased !== true);
  }

  retainedValues() {
    return [...this.#byId.values()];
  }

  retiredRun(runId) {
    const run = this.#byId.get(runId);
    return run?.localAdmissionReleased === true ? run : null;
  }

  get size() {
    return this.values().length;
  }

  get revision() {
    return this.#revision;
  }
}

export class TaskDismissalRegistry {
  #keys = new Set();

  constructor(keys = []) {
    this.restore(keys);
  }

  restore(keys) {
    for (const key of keys) {
      if (typeof key === "string" && key) this.#keys.add(key);
    }
  }

  has(task) {
    return this.#keys.has(taskRunKey(task));
  }

  add(task) {
    this.#keys.add(taskRunKey(task));
  }

  delete(task) {
    return this.#keys.delete(taskRunKey(task));
  }

  values() {
    return [...this.#keys];
  }
}

export function applyObservedResponseAnnotationReferences(run, snapshot) {
  if (snapshot?.active && snapshot.responseItem?.id
    && snapshot.turnId === run?.turnId) return;
  const snapshotTurnId = String(snapshot?.turnId ?? "").trim();
  if (snapshotTurnId && snapshotTurnId !== String(run?.turnId ?? "").trim()) {
    run.responseAnnotationReferences = [];
    return;
  }
  // A metadata-only observation does not replace the retained answer. A new
  // answer (including an explicit empty one) replaces its reference mapping.
  if (typeof snapshot?.answer !== "string") return;
  run.responseAnnotationReferences = snapshot.answer.trim()
    ? normalizedCodexResponseAnnotationReferences(snapshot.responseAnnotationReferences)
    : [];
}

export function updateObservedResponse(run, answer) {
  const previous = String(run?.responseText ?? "");
  if (typeof run.observedInitialResponseText !== "string") {
    run.observedInitialResponseText = previous;
  }
  const next = String(answer ?? previous);
  if (next !== run.observedInitialResponseText) run.observedResponseChanged = true;
  run.responseText = next;
  return run.observedResponseChanged === true;
}

export function isRecentDuplicateTaskAnswer(previousMessage, answer, {
  now = Date.now(),
  windowMs = 30 * 60_000,
} = {}) {
  const value = String(answer ?? "").trim();
  const previous = String(previousMessage?.text ?? "").trim();
  if (!value || value !== previous) return false;
  const updatedAtMs = Date.parse(previousMessage?.updatedAt ?? "");
  return Number.isFinite(updatedAtMs)
    && now >= updatedAtMs
    && now - updatedAtMs <= windowMs;
}

export function shouldDeliverObservedCompletion(run, answer, previousMessage, options = {}) {
  // A visible progress card is an explicit delivery request. Its terminal
  // answer must replace that card even if another observer recorded the same
  // answer in the task journal while completion was being finalized.
  if (run?.displayRequested === true && run?.progressMessageIds?.length > 0) return true;
  if (isRecentDuplicateTaskAnswer(previousMessage, answer, options)) return false;
  return run?.displayRequested === true;
}

export function updateTaskRunTitle(run, title) {
  const value = String(title ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!run || !value || run.taskTitle === value) return false;
  run.taskTitle = value;
  return true;
}

export function serializableTaskRun(run) {
  const {
    localAdmissionReleased: _localAdmissionReleased,
    completionPreparing: _completionPreparing,
    admissionReleasing: _admissionReleasing,
    process: _process,
    progressMessageId: _progressMessageId,
    progressStartTimer: _progressStartTimer,
    progressTimer: _progressTimer,
    progressUpdateInFlight: _progressUpdateInFlight,
    progressUpdatePending: _progressUpdatePending,
    observerTimer: _observerTimer,
    // Handles чтения текущего процесса не входят в сохранённую историю.
    claudeReader: _claudeReader,
    claudeDrainTimer: _claudeDrainTimer,
    claudeDrainInFlight: _claudeDrainInFlight,
    claudeDrainPending: _claudeDrainPending,
    claudeStopAttempt: _claudeStopAttempt,
    latestDiff: _latestDiff,
    liveItems: _liveItems,
    responseItems: _responseItems,
    activities: _activities,
    activityGroups: _activityGroups,
    currentActivityGroupId: _currentActivityGroupId,
    ...value
  } = run;
  return value;
}
