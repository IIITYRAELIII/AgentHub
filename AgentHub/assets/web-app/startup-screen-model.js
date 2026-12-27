const text = (key, fallback, parameters) => {
  const view = globalThis.window;
  const localization = view?.AgentHubInterfaceLanguage
    ?? view?.AgentHubInterfaceLocalization?.forLocale(view.document?.documentElement?.lang || "ru");
  return localization?.text(key, parameters) ?? fallback;
};

const OPERATION_STATES = new Set(["pending", "running", "completed", "failed", "skipped"]);
const SETTLED_STATES = new Set(["completed", "failed", "skipped"]);

function operationLabel(operation, index) {
  const key = "startup.operation." + operation?.id;
  const label = text(key, "");
  return label && label !== key ? label : String(operation?.label ?? "").trim()
    || text("startup.operationNumber", `Этап ${index + 1}`, { number: index + 1 });
}

function normalizedOperation(operation, index) {
  const state = String(operation?.state ?? "pending").trim().toLowerCase();
  return {
    id: String(operation?.id ?? `operation-${index + 1}`),
    label: operationLabel(operation, index),
    state: OPERATION_STATES.has(state) ? state : "pending",
    // Authoritative server flag for work that runs outside the startup barrier.
    // It is never inferred from the operation id: only the owner knows whether
    // an operation still gates readiness.
    background: operation?.background === true,
    error: state === "failed" ? String(operation?.error ?? "") : "",
  };
}

export function formatStartupElapsed(startedAtMs, nowMs = Date.now()) {
  const elapsedSeconds = Math.max(0, Math.floor((Number(nowMs) - Number(startedAtMs)) / 1_000));
  const hours = String(Math.floor(elapsedSeconds / 3_600)).padStart(2, "0");
  const minutes = String(Math.floor((elapsedSeconds % 3_600) / 60)).padStart(2, "0");
  const seconds = String(elapsedSeconds % 60).padStart(2, "0");
  return `${hours}:${minutes}:${seconds}`;
}

export function createStartupScreenModel(snapshot, nowMs = Date.now()) {
  const operations = Array.isArray(snapshot?.startup?.operations)
    ? snapshot.startup.operations.map(normalizedOperation)
    : [];
  const capabilityFailures = (Array.isArray(snapshot?.capabilities) ? snapshot.capabilities : [])
    .filter(capability => capability?.critical === true && capability.state === "failed")
    .map(capability => ({ id: `capability:${capability.name}`,
      label: capability.name === "provider"
        ? text("startup.providerStatus", "Провайдер — текущее состояние") : String(capability.name),
      state: "failed", background: false, error: String(capability.error ?? "") }));
  for (const operation of operations) {
    const failure = capabilityFailures.find(capability => capability.id === `capability:${operation.id}`);
    if (operation.state === "failed" && !operation.error && failure) operation.error = failure.error;
  }
  const currentFailures = capabilityFailures.filter(capability => !operations.some(operation =>
    capability.id === `capability:${operation.id}` && operation.state === "failed" && operation.error === capability.error));
  if (!operations.length) {
    if (snapshot?.ready !== false) return { available: false, ready: Boolean(snapshot?.ready) };
    return {
      ...createStartupDisconnectedModel(null),
      connectionLost: false,
      startedAtMs: Number(snapshot?.startup?.startedAtMs) || 0,
      status: "starting",
      eyebrow: text("startup.starting", "Agent Hub запускается"),
      title: text("startup.waitingStages", "Ожидание этапов запуска"),
      stageLabel: text("startup.readinessUnconfirmed", "Готовность ещё не подтверждена"),
    };
  }

  // Optional background work never returns an already usable interface to the
  // blocking startup screen: it gates neither progress nor failure. Its own
  // state stays in the stage list as diagnostics.
  const runningIndex = operations.findIndex((operation) => (
    operation.state === "running" && !operation.background
  ));
  const pendingIndex = operations.findIndex((operation) => (
    operation.state === "pending" && !operation.background
  ));
  const currentIndex = runningIndex >= 0 ? runningIndex : pendingIndex;
  const failed = currentFailures.length > 0 || operations.some((operation) => operation.state === "failed" && !operation.background);
  const ready = Boolean(snapshot?.ready);
  const finished = currentIndex < 0;
  const activeOperation = currentIndex >= 0 ? operations[currentIndex] : null;
  const completedOperations = operations.filter((operation) => SETTLED_STATES.has(operation.state));
  const queueOperations = operations.filter((operation) => !SETTLED_STATES.has(operation.state));

  return {
    available: true,
    confirmedAtMs: nowMs,
    ready,
    failed,
    finished,
    status: String(snapshot?.status ?? "starting"),
    currentIndex,
    eyebrow: finished
      ? (failed ? text("startup.attention", "Требуется внимание") : text("startup.finished", "Запуск завершён"))
      : text("startup.starting", "Agent Hub запускается"),
    title: activeOperation?.label
      ?? (failed ? text("startup.failed", "Запуск завершён с ошибкой") : text("startup.ready", "Agent Hub готов")),
    elapsed: formatStartupElapsed(snapshot.startup.startedAtMs, snapshot.startup.completedAtMs || nowMs),
    startedAtMs: Number(snapshot.startup.startedAtMs) || Number(nowMs),
    operationId: snapshot.startup.operationId,
    stageNumber: currentIndex >= 0 ? currentIndex + 1 : operations.length,
    stageTotal: operations.length,
    operations,
    completedOperations,
    failedOperations: [...operations.filter((operation) => (
      operation.state === "failed" && !operation.background
    )), ...currentFailures],
    backgroundFailedOperations: operations.filter((operation) => (
      operation.state === "failed" && operation.background
    )),
    queueOperations,
  };
}

export function createMaintenanceStartupModel(restart, nowMs = Date.now()) {
  const startedAtMs = Number(restart?.startedAtMs);
  if (restart?.status !== "running" || !restart.operationId
    || !["retiring", "backup"].includes(restart.phase)
    || !Number.isFinite(startedAtMs) || startedAtMs <= 0) return null;
  const backup = restart.backup;
  const copying = restart.phase === "backup";
  const label = copying ? text("startup.backup", "Резервное копирование")
    : text("startup.retiring", "Остановка текущего процесса");
  const model = createStartupScreenModel({ ready: false, startup: {
    startedAtMs, operationId: restart.operationId,
    operations: [{ id: restart.phase, label, state: "running" }],
  } }, nowMs);
  model.maintenanceActive = true;
  model.eyebrow = text("startup.restarting", "Agent Hub перезапускается");
  if (copying) {
    const details = [];
    if (Number.isSafeInteger(backup?.filesTotal) && Number.isSafeInteger(backup.filesCompleted)) {
      details.push(text("startup.backupFiles", `Файлов: ${backup.filesCompleted} из ${backup.filesTotal}`,
        { completed: backup.filesCompleted, total: backup.filesTotal }));
    }
    if (Number.isSafeInteger(backup?.totalPages) && Number.isSafeInteger(backup.remainingPages)) {
      const completed = backup.totalPages - backup.remainingPages;
      details.push(text("startup.backupPages", `Страниц SQLite: ${completed} из ${backup.totalPages}`,
        { completed, total: backup.totalPages }));
    }
    model.stageLabel = details.join(" · ") || text("startup.backupPreparing", "Подготовка резервной копии");
    if (backup?.state === "verifying") model.title = text("startup.backupVerifying", "Проверка резервной копии");
    if (backup?.state === "completed") model.title = text("startup.backupCompleted", "Копирование завершено");
    if (backup?.state === "failed") model.title = text("startup.backupFailed", "Сбой резервного копирования");
  }
  return model;
}

export function createStartupDisconnectedModel(model, {
  restarting = false,
  responding = false,
  sinceMs = null,
  nowMs = Date.now(),
} = {}) {
  if (!restarting && model?.operations?.length) {
    return {
      ...model,
      ready: false,
      status: "unknown",
      connectionLost: true,
      stale: true,
      connectionStatus: text("startup.staleStages", "Связь не подтверждена. Показаны последние подтверждённые этапы."),
      lastConfirmedAtMs: model.confirmedAtMs,
    };
  }
  // A disconnected health sample cannot describe the replacement's progress.
  // Keep only known error details and the generation used by recovery actions.
  const failedOperations = restarting ? [] : (model?.failedOperations ?? []);
  // The waiting time is measured from the first confirmed wait; without it the
  // screen shows no invented duration.
  const waitingSinceMs = Number(sinceMs) > 0 ? Number(sinceMs) : null;
  return {
    available: true,
    ready: false,
    failed: failedOperations.length > 0,
    finished: false,
    status: restarting ? "restarting" : "unknown",
    currentIndex: -1,
    startedAtMs: model?.startedAtMs ?? Date.now(),
    stageNumber: 0,
    stageTotal: 0,
    operations: [],
    completedOperations: [],
    failedOperations,
    queueOperations: [],
    connectionLost: true,
    eyebrow: restarting ? text("startup.restarting", "Agent Hub перезапускается")
      : text("connection.offline", "Нет связи с Agent Hub"),
    title: restarting ? text("startup.waitingReplacement", "Ожидание нового процесса") : text("startup.waitingConnection", "Ожидание соединения"),
    waitingSinceMs,
    elapsed: waitingSinceMs ? formatStartupElapsed(waitingSinceMs, nowMs) : "—",
    // Only a successful health response proves the previous process still answers.
    stageLabel: responding
      ? text("startup.oldProcess", "Прежний процесс ещё отвечает — ожидаю замену")
      : text("startup.connectionTemporary", "Соединение временно недоступно"),
  };
}

export function shouldShowStartupScreen(model, {
  visible = false,
  lastStartedAtMs = 0,
} = {}) {
  return Boolean(model?.available && !model.ready);
}

export function createVisibilityBoundAnimation({
  requestFrame,
  cancelFrame,
  isVisible,
  draw,
}) {
  if (typeof requestFrame !== "function") throw new TypeError("requestFrame is required");
  if (typeof cancelFrame !== "function") throw new TypeError("cancelFrame is required");
  if (typeof isVisible !== "function") throw new TypeError("isVisible is required");
  if (typeof draw !== "function") throw new TypeError("draw is required");

  let frameId = 0;
  let destroyed = false;

  const schedule = () => {
    if (destroyed || frameId || !isVisible()) return;
    frameId = requestFrame((now) => {
      frameId = 0;
      if (destroyed || !isVisible()) return;
      draw(now);
      schedule();
    });
  };
  const stop = () => {
    if (frameId) cancelFrame(frameId);
    frameId = 0;
  };
  const destroy = () => {
    destroyed = true;
    stop();
  };

  return Object.freeze({ start: schedule, stop, destroy });
}

// A responding restored process can terminate the wait without claiming cutover.
export function restartWaitFailed(snapshot, waitingSinceMs) {
  const operation = snapshot?.diagnostics?.restart;
  return operation?.status === "failed"
    && Date.parse(operation.completedAt ?? "") >= Number(waitingSinceMs);
}

export function restartWaitSettled(snapshot, waitingSinceMs) {
  const operation = snapshot?.diagnostics?.restart;
  return restartWaitFailed(snapshot, waitingSinceMs)
    || snapshot?.ready === true && operation?.status === "succeeded"
      && Date.parse(operation.completedAt ?? "") >= Number(waitingSinceMs);
}
