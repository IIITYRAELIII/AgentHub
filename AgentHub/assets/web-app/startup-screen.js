import {
  createMaintenanceStartupModel,
  createVisibilityBoundAnimation,
  createStartupDisconnectedModel,
  createStartupScreenModel,
  restartWaitSettled,
  formatStartupElapsed,
  shouldShowStartupScreen,
} from "./startup-screen-model.js";

const root = document.documentElement;
const localization = () => window.AgentHubInterfaceLanguage
  ?? window.AgentHubInterfaceLocalization.forLocale(root.lang || "ru");
const t = (...args) => localization().text(...args);
const formatDate = (...args) => localization().formatDate(...args);
const agentHubMarkUrl = new URL("./agent-hub-mark.png", import.meta.url).href;
const screen = document.createElement("section");
screen.className = "hub-startup-screen";
screen.setAttribute("role", "status");
screen.setAttribute("aria-live", "polite");
screen.hidden = true;
screen.innerHTML = `
  <main class="hub-startup-shell">
    <section class="hub-startup-hero">
      <canvas class="hub-startup-flow" aria-hidden="true"></canvas>
      <div class="hub-startup-hero-content">
        <div class="hub-startup-eyebrow">${t("startup.starting")}</div>
        <h1 class="hub-startup-title">${t("startup.checkStatus")}</h1>
        <div class="hub-startup-dial" aria-hidden="true">
          <div class="hub-startup-dial-halo"></div>
          <div class="hub-startup-dial-orbit"></div>
          <div class="hub-startup-dial-ping"></div>
          <div class="hub-startup-dial-ping is-second"></div>
          <svg class="hub-startup-dial-svg" viewBox="0 0 252 252">
            <defs>
              <linearGradient id="hub-startup-arc-active" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stop-color="#96dcff"></stop>
                <stop offset="100%" stop-color="#3f9bf5"></stop>
              </linearGradient>
            </defs>
            <circle class="hub-startup-dial-track" cx="126" cy="126" r="101"></circle>
            <g class="hub-startup-dial-segments"></g>
          </svg>
          <div class="hub-startup-dial-core">
            <img src="${agentHubMarkUrl}" alt="">
          </div>
        </div>
        <div class="hub-startup-meta">
          <span class="hub-startup-timer">00:00:00</span>
          <span class="hub-startup-meta-separator"></span>
          <span class="hub-startup-stage-count">${t("startup.stageCount", { current: 0, total: 0 })}</span>
        </div>
        <p class="hub-startup-connection-status"></p>
      </div>
    </section>
    <section class="hub-startup-completed">
      <div class="hub-startup-section-label" data-i18n="startup.completed">${t("startup.completed")}</div>
      <div class="hub-startup-completed-list"></div>
    </section>
    <section class="hub-startup-queue">
      <div class="hub-startup-section-label" data-i18n="startup.next">${t("startup.next")}</div>
      <ol class="hub-startup-queue-list"></ol>
    </section>
    <section class="hub-startup-recovery">
      <div class="hub-startup-errors"></div>
      <div class="hub-startup-actions">
        <button type="button" data-startup-retry data-i18n="startup.retryFailed">${t("startup.retryFailed")}</button>
        <button type="button" data-startup-restart data-i18n="startup.restart">${t("startup.restart")}</button>
      </div>
      <p class="hub-startup-action-status" role="status"></p>
    </section>
  </main>
`;

document.body.append(screen);
const diagnostics = document.createElement("details");
diagnostics.className = "hub-startup-diagnostics";
diagnostics.hidden = true;
const diagnosticSummary = document.createElement("summary");
const diagnosticErrors = document.createElement("div");
const diagnosticRetry = document.createElement("button");
diagnosticRetry.type = "button";
diagnosticRetry.textContent = t("startup.retryFailed");
diagnosticRetry.dataset.i18n = "startup.retryFailed";
const diagnosticStatus = document.createElement("p");
diagnosticStatus.setAttribute("role", "status");
diagnostics.append(diagnosticSummary, diagnosticErrors, diagnosticRetry, diagnosticStatus);
document.body.append(diagnostics);

const eyebrow = screen.querySelector(".hub-startup-eyebrow");
const title = screen.querySelector(".hub-startup-title");
const timer = screen.querySelector(".hub-startup-timer");
const stageCount = screen.querySelector(".hub-startup-stage-count");
const connectionStatus = screen.querySelector(".hub-startup-connection-status");
const completedSection = screen.querySelector(".hub-startup-completed");
const completedList = screen.querySelector(".hub-startup-completed-list");
const queueSection = screen.querySelector(".hub-startup-queue");
const queueList = screen.querySelector(".hub-startup-queue-list");
const segmentGroup = screen.querySelector(".hub-startup-dial-segments");
const canvas = screen.querySelector(".hub-startup-flow");
const context = canvas.getContext("2d");
const errorsList = screen.querySelector(".hub-startup-errors");
const retryButton = screen.querySelector("[data-startup-retry]");
const restartButton = screen.querySelector("[data-startup-restart]");
const actionStatus = screen.querySelector(".hub-startup-action-status");
let recoveryPending = false;

function requestRecovery(action) {
  if (recoveryPending) return;
  recoveryPending = true;
  retryButton.disabled = true;
  restartButton.disabled = true;
  diagnosticRetry.disabled = true;
  actionStatus.textContent = t("startup.sending");
  diagnosticStatus.textContent = actionStatus.textContent;
  document.dispatchEvent(new CustomEvent("agenthub:startup-recovery", {
    detail: { action, startedAtMs: currentModel?.startedAtMs },
  }));
}

retryButton.addEventListener("click", () => requestRecovery("retry-startup"));
diagnosticRetry.addEventListener("click", () => requestRecovery("retry-startup"));
restartButton.addEventListener("click", () => requestRecovery("restart-server"));
document.addEventListener("agenthub:startup-recovery-result", (event) => {
  recoveryPending = false;
  actionStatus.textContent = String(event.detail?.message ?? "");
  diagnosticStatus.textContent = actionStatus.textContent;
  diagnosticRetry.disabled = false;
  scheduleRefresh(0);
});
const radius = 101;
const circumference = 2 * Math.PI * radius;

/* Просвет между дугами задаётся долей самой дуги: при 17 операциях
   фиксированные 9 единиц съедали четверть сегмента и кольцо читалось
   как пунктир. */
function segmentGap(span) {
  return Math.min(9, Math.max(4.5, span * 0.16));
}

let segments = [];
let renderedCompleted = [];
let renderedQueue = "";
let currentModel = null;
let confirmedModel = null;
let currentOperationId = "";
let modelGeneration = 0;
let hadStartup = false;
let hideTimer = 0;
let pollTimer = 0;
let connectionTimer = 0;
let stopped = false;
let lastStartupStartedAtMs = 0;
let restartExpected = false;
let maintenanceModel = null;
let waitingSinceMs = 0;
let healthEpoch = 0;
let activeHealth = null;
let protectedStartup = null;
let refreshPending = false;
let workingObservation = null;
let workingPaintStarted = 0;

const ACTIVE_POLL_MS = 500;
const READY_POLL_MS = 1_500;
const RETRY_POLL_MS = 800;
const CONNECTION_STALE_MS = ACTIVE_POLL_MS * 3;

function ensureSegments(count) {
  if (segments.length === count) return;
  segmentGroup.replaceChildren();
  segments = Array.from({ length: count }, (_, index) => {
    const span = circumference / count;
    const gap = segmentGap(span);
    const segment = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    segment.setAttribute("class", "hub-startup-dial-segment");
    segment.setAttribute("cx", "126");
    segment.setAttribute("cy", "126");
    segment.setAttribute("r", String(radius));
    segment.setAttribute("transform", "rotate(-90 126 126)");
    segment.setAttribute("stroke-dasharray", `${span - gap} ${circumference - span + gap}`);
    segment.setAttribute("stroke-dashoffset", String(-(index * span) - gap / 2));
    segmentGroup.append(segment);
    return segment;
  });
}

function doneMark(failed) {
  const mark = document.createElement("span");
  mark.className = "hub-startup-done-mark";
  mark.innerHTML = failed
    ? '<svg viewBox="0 0 12 12"><path d="M3 3 9 9M9 3 3 9"></path></svg>'
    : '<svg viewBox="0 0 12 12"><path d="M2.6 6.3 4.9 8.6 9.4 3.6"></path></svg>';
  return mark;
}

function completedItem(model, operation, delayMs) {
  const item = document.createElement("div");
  const failed = operation.state === "failed";
  item.className = `hub-startup-completed-item${failed ? " is-failed" : ""}`;
  item.style.animationDelay = `${delayMs}ms`;
  const number = document.createElement("span");
  number.className = "hub-startup-done-number";
  number.textContent = String(model.operations.indexOf(operation) + 1);
  const label = document.createElement("span");
  label.className = "hub-startup-done-label";
  label.textContent = operation.label;
  item.append(doneMark(failed), number, label);
  return item;
}

/* Опрос /health идёт каждые 500 мс. Пересборка списков на каждом ответе
   перезапускала бы появление завершённых операций и бегущую нить активной
   строки, поэтому DOM меняется только при фактической смене состава. */
function renderCompleted(model) {
  /* Пока ничего не завершено, пустая рамка с заголовком читалась бы как дыра. */
  completedSection.hidden = model.completedOperations.length === 0;
  const keys = model.completedOperations.map((operation) => `${operation.id}:${operation.state}`);
  if (keys.length === renderedCompleted.length
    && keys.every((key, index) => key === renderedCompleted[index])) return;

  const appendOnly = keys.length > renderedCompleted.length
    && renderedCompleted.every((key, index) => key === keys[index]);
  if (appendOnly) {
    const added = model.completedOperations.slice(renderedCompleted.length);
    completedList.append(...added.map((operation, index) => (
      completedItem(model, operation, Math.min(index * 45, 260))
    )));
  } else {
    completedList.replaceChildren(...model.completedOperations.map((operation, index) => (
      completedItem(model, operation, Math.min(index * 45, 260))
    )));
  }
  renderedCompleted = keys;
}

function renderQueue(model) {
  queueSection.hidden = model.queueOperations.length === 0;
  const signature = `${model.currentIndex}|${model.queueOperations.map((operation) => operation.id).join(",")}`;
  if (signature === renderedQueue) return;
  renderedQueue = signature;
  queueList.replaceChildren(...model.queueOperations.map((operation, index) => {
    const item = document.createElement("li");
    item.className = `hub-startup-queue-item${index === 0 ? " is-running" : ""}`;
    const marker = document.createElement("span");
    marker.className = "hub-startup-queue-marker";
    const number = document.createElement("span");
    number.className = "hub-startup-queue-number";
    number.textContent = String(model.operations.indexOf(operation) + 1);
    const label = document.createElement("span");
    label.className = "hub-startup-queue-label";
    label.textContent = operation.label;
    item.append(marker, number, label);
    return item;
  }));
}

function updateQueueOverflow() {
  queueSection.classList.toggle(
    "is-scrollable",
    queueSection.scrollHeight - queueSection.clientHeight > 1,
  );
}

function renderSegments(model) {
  ensureSegments(model.operations.length);
  segments.forEach((segment, index) => {
    const operation = model.operations[index];
    let state = operation.state;
    if (index === model.currentIndex && state === "pending") state = "running";
    segment.setAttribute("class", `hub-startup-dial-segment is-${state}`);
  });
}

function applyModel(model) {
  currentModel = model;
  screen.classList.toggle("is-disconnected", Boolean(model.connectionLost));
  eyebrow.textContent = model.eyebrow;
  title.textContent = model.title;
  timer.textContent = model.elapsed;
  stageCount.textContent = model.stageLabel
    ?? t("startup.stageCount", { current: model.stageNumber, total: model.stageTotal });
  connectionStatus.textContent = model.connectionStatus ?? "";
  if (model.stale && Number(model.lastConfirmedAtMs) > 0) {
    connectionStatus.textContent += " " + t("startup.lastResponse", { time: formatDate(model.lastConfirmedAtMs, { timeStyle: "medium" }) });
  }
  errorsList.replaceChildren(...(model.failedOperations ?? []).map((operation) => {
    const detail = document.createElement("p");
    detail.textContent = `${operation.label}: ${operation.error || t("startup.stageIncomplete")}`;
    return detail;
  }));
  retryButton.disabled = recoveryPending || !model.finished || !model.failed || model.connectionLost;
  restartButton.disabled = recoveryPending || model.connectionLost || model.maintenanceActive;
  retryButton.title = !model.finished ? t("startup.waitBeforeRetry") : "";
  renderCompleted(model);
  renderQueue(model);
  renderSegments(model);
  updateQueueOverflow();
  root.dataset.hubStartupScreen = model.failed ? "failed" : "visible";
  screen.hidden = false;
  horizonAnimation.start();
  recordProjectedPaint(model);
}

function recordProjectedPaint(model) {
  const observation = model.healthObservation;
  if (!observation || !(model.operationId || observation.id) || model.connectionLost) return;
  try {
    const paintedGeneration = modelGeneration;
    const hidden = screen.hidden;
    window.AgentHubCommandTrace?.afterPaint("ui-render", "startup-health-paint", observation.started,
      model.operationId || observation.id,
      { httpRequestId: observation.id, clientAssetRevision: "startup-unified.v1" },
      () => ({ outcome: paintedGeneration === modelGeneration && !stopped && screen.hidden === hidden ? "succeeded" : "cancelled",
        metadata: { render: paintedGeneration === modelGeneration ? "current" : "superseded" } }));
  } catch { /* Diagnostics are not startup authority. */ }
}

function recordFirstWorkingPaint() {
  const observation = workingObservation;
  const trace = window.AgentHubCommandTrace;
  if (!observation || observation.pending || !trace || stopped || !screen.hidden
    || root.dataset.connection !== "online" || document.hidden) return;
  const epoch = healthEpoch;
  observation.pending = trace.afterPaint("ui-render", "startup-first-working-paint", observation.navigationStarted,
    observation.operationId || observation.id, { httpRequestId: observation.id, clientAssetRevision: "startup-unified.v1" },
    null, () => !stopped && epoch === healthEpoch && workingObservation === observation
      && screen.hidden && root.dataset.connection === "online",
    outcome => {
      observation.pending = false;
      if (outcome === "succeeded" && workingObservation === observation) workingObservation = null;
    });
}

function revealCurrentOperation() {
  requestAnimationFrame(() => {
    queueList.firstElementChild?.scrollIntoView({ block: "nearest" });
  });
}

function showModel(model) {
  const generation = ++modelGeneration;
  const nextOperationId = model.operations[model.currentIndex]?.id ?? "complete";
  const operationChanged = currentOperationId !== nextOperationId;
  if (currentOperationId && operationChanged) {
    screen.classList.add("is-transitioning");
    window.setTimeout(() => {
      if (generation !== modelGeneration) return;
      applyModel(model);
      revealCurrentOperation();
      screen.classList.remove("is-transitioning");
      screen.classList.add("is-arrived");
      window.setTimeout(() => screen.classList.remove("is-arrived"), 1_150);
    }, 270);
  } else {
    screen.classList.remove("is-transitioning");
    applyModel(model);
    if (operationChanged) revealCurrentOperation();
  }
  currentOperationId = nextOperationId;
}

function hideScreen() {
  modelGeneration += 1;
  screen.classList.remove("is-transitioning", "is-arrived");
  horizonAnimation.stop();
  screen.hidden = true;
  delete root.dataset.hubStartupScreen;
}

function scheduleRefresh(delayMs) {
  window.clearTimeout(pollTimer);
  if (stopped) return;
  if (activeHealth) { refreshPending = true; return; }
  pollTimer = window.setTimeout(refresh, delayMs);
}

function invalidateHealth() {
  healthEpoch += 1;
  clearProtectedStartup();
  workingObservation = null;
  activeHealth?.controller.abort();
  activeHealth = null;
  refreshPending = false;
  window.clearTimeout(pollTimer);
  clearConnectionTimer();
}

function clearConnectionTimer() {
  window.clearTimeout(connectionTimer);
  connectionTimer = 0;
}

function recordHealth(action, started, request, outcome = "succeeded", metadata = {}) {
  if (!request.id || !request.trace && outcome === "succeeded") return;
  try {
    window.AgentHubCommandTrace?.record("ui-control", action, performance.now() - started, request.id,
      { httpRequestId: request.id, clientAssetRevision: "startup-stale.v2", ...metadata }, Date.now(), outcome);
  } catch { /* A diagnostic failure cannot alter health or UI ownership. */ }
}

function showDisconnectedState({ force = false, responding = false } = {}) {
  // A delayed/failed health read does not revoke a previously proven ready
  // runtime. The ordinary connection banner owns connection diagnostics.
  if (confirmedModel?.ready && !restartExpected) return;
  if (restartExpected && maintenanceModel) {
    showModel(createStartupDisconnectedModel(maintenanceModel));
    return;
  }
  waitingSinceMs ||= Date.now();
  const disconnectedModel = createStartupDisconnectedModel(confirmedModel, {
    restarting: restartExpected,
    responding,
    sinceMs: waitingSinceMs,
  });
  if (disconnectedModel && (force || !screen.hidden)) showModel(disconnectedModel);
}

function clearProtectedStartup() {
  protectedStartup?.controller.abort();
  protectedStartup = null;
}

function renderStartupDiagnostics(model) {
  const failures = model.ready ? (model.operations ?? []).filter((operation) => operation.state === "failed") : [];
  diagnostics.hidden = failures.length === 0;
  diagnosticSummary.textContent = failures.length
    ? t("startup.integrationsUnavailable", { names: failures.map((operation) => operation.label).join(", ") }) : "";
  diagnosticErrors.replaceChildren(...failures.map((operation) => {
    const detail = document.createElement("p");
    detail.textContent = `${operation.label}: ${operation.error || t("common.unavailable")}`;
    return detail;
  }));
  diagnosticRetry.disabled = recoveryPending;
}

function protectedStartupIdentity(health) {
  const { startup, capabilities } = health;
  if (!(startup?.startedAtMs > 0)) return null;
  const failedStages = startup.operations?.filter(stage => stage.state === "failed")
    .map(stage => [stage.id, stage.startedAtMs, stage.completedAtMs]) ?? [];
  const failedCapabilities = capabilities?.filter(capability => capability.critical && capability.state === "failed")
    .map(capability => capability.name) ?? [];
  return failedStages.length || failedCapabilities.length
    ? JSON.stringify([startup.startedAtMs, startup.operationId, failedStages, failedCapabilities]) : null;
}

function mergeProtectedStartupErrors(health, model, details) {
  const merge = (entries, result, key) => (entries ?? []).map(entry => {
    if (entry.state !== "failed") return entry;
    const match = result?.find(item => item[key] === entry[key] && item.state === "failed");
    return match?.error ? { ...entry, error: match.error } : entry;
  });
  const enriched = createStartupScreenModel({
    ...health,
    capabilities: merge(health.capabilities, details.capabilities, "name"),
    ...(health.startup ? { startup: { ...health.startup,
      operations: merge(health.startup.operations, details.startup?.operations, "id") } } : {}),
  }, model.confirmedAtMs);
  Object.assign(model, { ...enriched, elapsed: model.elapsed, operationId: model.operationId });
}

function updateProtectedStartup(health, model, readAuthenticated, request) {
  const key = readAuthenticated?.preferPublic && model.available && protectedStartupIdentity(health);
  if (!key) {
    clearProtectedStartup();
    return;
  }
  if (protectedStartup?.key === key) {
    Object.assign(protectedStartup, { health, model });
    if (protectedStartup.details) mergeProtectedStartupErrors(health, model, protectedStartup.details);
    return;
  }
  clearProtectedStartup();
  const controller = new AbortController();
  const observation = { key, controller, health, model, epoch: healthEpoch };
  protectedStartup = observation;
  const timer = window.setTimeout(() => controller.abort(), CONNECTION_STALE_MS);
  controller.signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
  const started = performance.now();
  void Promise.resolve().then(() => readAuthenticated(request.id, controller.signal)).then(details => {
    if (protectedStartup !== observation || observation.epoch !== healthEpoch
      || controller.signal.aborted || confirmedModel !== observation.model || currentModel !== observation.model
      || typeof details?.ready !== "boolean" || protectedStartupIdentity(details) !== observation.key) return;
    observation.details = details;
    recordHealth("startup-health-authenticated", started, request);
    mergeProtectedStartupErrors(observation.health, observation.model, details);
    renderStartupDiagnostics(observation.model);
    if (!observation.model.ready && !screen.hidden) showModel(observation.model);
  }).catch(() => {
    if (!controller.signal.aborted && protectedStartup === observation)
      recordHealth("startup-health-authenticated", started, request, "failed");
  }).finally(() => window.clearTimeout(timer));
}

async function refresh() {
  if (stopped) return;
  if (activeHealth) { refreshPending = true; return; }
  const request = { epoch: healthEpoch, controller: new AbortController(), id: window.AgentHubCommandTrace?.newId() ?? null,
    trace: !confirmedModel?.ready || restartExpected };
  const started = performance.now();
  let outcome = "failed";
  activeHealth = request;
  refreshPending = false;
  const isCurrent = () => !stopped && activeHealth === request && request.epoch === healthEpoch;
  let delay = ACTIVE_POLL_MS;
  clearConnectionTimer();
  connectionTimer = window.setTimeout(() => {
    if (!isCurrent()) return;
    clearProtectedStartup();
    showDisconnectedState();
  }, CONNECTION_STALE_MS);
  try {
    let health;
    const readAuthenticated = window.__agentHubStartupRuntimeHealth;
    const readPrivate = async () => {
      const authStarted = performance.now();
      try {
        const sample = await readAuthenticated(request.id, request.controller.signal);
        const valid = typeof sample?.ready === "boolean";
        recordHealth("startup-health-authenticated", authStarted, request, valid ? "succeeded" : "failed");
        return valid ? sample : null;
      } catch {
        recordHealth("startup-health-authenticated", authStarted, request, "failed");
        return null;
      }
    };
    if (typeof readAuthenticated === "function" && !readAuthenticated.preferPublic) {
      health = await readPrivate();
      if (!isCurrent()) return;
    }
    if (!health) {
      const headersStarted = performance.now();
      const url = request.id ? `/health?clientTraceId=${encodeURIComponent(request.id)}` : "/health";
      const response = await fetch(url, { cache: "no-store", signal: request.controller.signal });
      recordHealth("startup-health-headers", headersStarted, request, response.ok ? "succeeded" : "failed", { statusCode: response.status });
      if (!isCurrent()) return;
      if (!response.ok) throw new Error(`health ${response.status}`);
      const bodyStarted = performance.now();
      try {
        health = await response.json();
        recordHealth("startup-health-body", bodyStarted, request);
      } catch (error) {
        recordHealth("startup-health-body", bodyStarted, request, "failed",
          { failureKind: error?.name === "AbortError" ? "aborted" : "error" });
        throw error;
      }
      if (!isCurrent()) return;
    }
    if (!isCurrent()) return;
    clearConnectionTimer();
    if (typeof health?.ready !== "boolean") throw new Error("Missing readiness");
    const observedGeneration = Number(health?.startup?.startedAtMs) || 0;
    const handoff = createMaintenanceStartupModel(health.diagnostics?.restart);
    const bootingForHandoff = handoff && health.startup?.operationId === handoff.operationId
      && observedGeneration > handoff.startedAtMs;
    if (handoff && !bootingForHandoff && handoff.startedAtMs >= lastStartupStartedAtMs
      && (!maintenanceModel || handoff.startedAtMs >= maintenanceModel.startedAtMs)) {
      clearProtectedStartup();
      if (!restartExpected) workingPaintStarted = performance.now();
      restartExpected = true;
      hadStartup = true;
      waitingSinceMs = handoff.startedAtMs;
      maintenanceModel = handoff;
      request.trace = true;
      handoff.healthObservation = { id: request.id, started };
      showModel(handoff);
      outcome = "succeeded";
      return;
    }
    const hasStages = Boolean(health?.startup?.operations?.length);
    const olderGeneration = observedGeneration > 0 && observedGeneration < lastStartupStartedAtMs;
    const incompleteProgress = !health.ready && !hasStages && confirmedModel?.operations?.length && !confirmedModel.ready
      && (!observedGeneration || observedGeneration <= lastStartupStartedAtMs);
    if (olderGeneration || incompleteProgress) {
      outcome = "cancelled";
      clearProtectedStartup();
      showDisconnectedState();
      return;
    }
    outcome = "succeeded";
    const matchingTerminal = !maintenanceModel || health.diagnostics?.restart?.operationId === maintenanceModel.operationId;
    const oldGeneration = observedGeneration <= Math.max(lastStartupStartedAtMs, waitingSinceMs);
    const rollback = health.diagnostics?.restart?.status === "failed";
    if (restartExpected && matchingTerminal && (!maintenanceModel || rollback || !oldGeneration)
      && restartWaitSettled(health, waitingSinceMs)) {
      restartExpected = false;
      waitingSinceMs = 0;
    }
    const model = createStartupScreenModel(health);
    const matchesMaintenance = maintenanceModel && (!model.operationId || model.operationId === maintenanceModel.operationId);
    if (matchesMaintenance) {
      model.operationId ||= maintenanceModel.operationId;
      model.displayStartedAtMs = maintenanceModel.startedAtMs;
      model.elapsed = formatStartupElapsed(model.displayStartedAtMs, health.startup?.completedAtMs || Date.now());
    }
    request.trace ||= !model.ready;
    model.healthObservation = request.trace ? { id: request.id, started } : null;
    const replacementStartup = restartExpected
      && (!maintenanceModel || matchesMaintenance)
      && observedGeneration > (maintenanceModel
        ? Math.max(lastStartupStartedAtMs, waitingSinceMs) : lastStartupStartedAtMs || waitingSinceMs);
    if (replacementStartup) restartExpected = false;
    if (!restartExpected) {
      waitingSinceMs = 0;
      updateProtectedStartup(health, model, readAuthenticated, request);
      renderStartupDiagnostics(model);
    }
    if (restartExpected) {
      clearProtectedStartup();
      showDisconnectedState({ force: true, responding: true });
    } else if (model.ready) {
      const newGeneration = lastStartupStartedAtMs > 0 && observedGeneration > lastStartupStartedAtMs;
      if (newGeneration) workingObservation = null;
      if (request.id && (!confirmedModel?.ready || request.trace || newGeneration) && !workingObservation) {
        workingObservation = { id: request.id, operationId: model.operationId, navigationStarted: workingPaintStarted };
      }
      maintenanceModel = null;
      confirmedModel = model;
      currentModel = model;
      lastStartupStartedAtMs = observedGeneration || lastStartupStartedAtMs;
      hadStartup = false;
      window.clearTimeout(hideTimer);
      hideTimer = 0;
      hideScreen();
      recordProjectedPaint(model);
      recordFirstWorkingPaint();
      delay = READY_POLL_MS;
    } else if (!model.available) {
      hideScreen();
      hadStartup = false;
      delay = READY_POLL_MS;
    } else if (!shouldShowStartupScreen(model, {
      visible: hadStartup,
      lastStartedAtMs: lastStartupStartedAtMs,
    })) {
      hideScreen();
      delay = READY_POLL_MS;
    } else {
      if (confirmedModel?.ready) workingObservation = null;
      hadStartup = true;
      lastStartupStartedAtMs = observedGeneration || lastStartupStartedAtMs;
      confirmedModel = model;
      showModel(model);
      window.clearTimeout(hideTimer);
      hideTimer = 0;
    }
  } catch {
    if (!isCurrent()) return;
    clearConnectionTimer();
    clearProtectedStartup();
    showDisconnectedState();
    delay = RETRY_POLL_MS;
  } finally {
    recordHealth("startup-health-read", started, request, isCurrent() ? outcome : "cancelled");
    if (isCurrent()) {
      clearConnectionTimer();
      activeHealth = null;
      scheduleRefresh(refreshPending ? 0 : delay);
    }
  }
}

window.addEventListener("agenthub:connection-state", (event) => {
  const status = String(event.detail?.status ?? "");
  if (status === "restarting") {
    if (!restartExpected) {
      invalidateHealth();
      workingPaintStarted = performance.now();
      waitingSinceMs = Date.now();
    }
    restartExpected = true;
    hadStartup = true;
    window.clearTimeout(hideTimer);
    hideTimer = 0;
    showDisconnectedState({ force: true });
    scheduleRefresh(0);
    return;
  }
  if (status === "online") {
    queueMicrotask(recordFirstWorkingPaint);
    if (restartExpected) scheduleRefresh(0);
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) recordFirstWorkingPaint();
});

function updateTimer() {
  if (!currentModel || screen.hidden) return;
  if (currentModel.connectionLost) {
    if (!currentModel.stale && currentModel.waitingSinceMs) timer.textContent = formatStartupElapsed(currentModel.waitingSinceMs);
    return;
  }
  if (!currentModel.finished && currentModel.startedAtMs > 0) timer.textContent = formatStartupElapsed(currentModel.displayStartedAtMs || currentModel.startedAtMs);
}

function resizeCanvas() {
  const ratio = Math.min(devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.round(rect.width * ratio);
  canvas.height = Math.round(rect.height * ratio);
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
}

function drawHorizon(now) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  context.clearRect(0, 0, width, height);
  const time = now * 0.00013;
  const baseY = height * 0.9;
  for (let lane = 0; lane < 9; lane += 1) {
    const alpha = 0.058 - lane * 0.004;
    context.beginPath();
    for (let x = -20; x <= width + 20; x += 14) {
      const normalized = x / Math.max(width, 1);
      const wave = Math.sin(normalized * 6.2 + time * (1 + lane * 0.06) + lane * 0.55);
      const swell = Math.sin(normalized * 2.4 - time * 0.8 + lane * 0.2);
      const y = baseY + wave * (11 + lane * 2.6) + swell * 9 + lane * 8;
      if (x === -20) context.moveTo(x, y);
      else context.lineTo(x, y);
    }
    context.strokeStyle = `rgba(70, 152, 226, ${Math.max(alpha, 0.012)})`;
    context.lineWidth = 1;
    context.stroke();
  }
}

const horizonAnimation = createVisibilityBoundAnimation({
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (frameId) => cancelAnimationFrame(frameId),
  isVisible: () => !screen.hidden,
  draw: drawHorizon,
});

const timerInterval = window.setInterval(updateTimer, 1_000);
new ResizeObserver(resizeCanvas).observe(canvas);
new ResizeObserver(updateQueueOverflow).observe(queueSection);
const initialHealth = document.querySelector('meta[name="agent-hub-startup"]')?.content;
if (initialHealth) {
  try {
    const initial = JSON.parse(decodeURIComponent(initialHealth));
    hadStartup = true;
    lastStartupStartedAtMs = Number(initial.startup.startedAtMs) || 0;
    confirmedModel = createStartupScreenModel(initial);
    confirmedModel.healthObservation = { id: null, started: 0 };
    showModel(confirmedModel);
  } catch { /* An old or malformed HTML response falls back to fresh health. */ }
}
void refresh();

window.addEventListener("pagehide", () => {
  stopped = true;
  invalidateHealth();
  horizonAnimation.destroy();
  window.clearTimeout(hideTimer);
  window.clearTimeout(pollTimer);
  clearConnectionTimer();
  window.clearInterval(timerInterval);
}, { once: true });
