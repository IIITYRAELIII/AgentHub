"use strict";

(() => {

const agentHub = window.AgentHub;
const clientCopy = (key, fallback, parameters) =>
  window.AgentHubInterfaceLanguage?.text(key, parameters) ?? fallback;
const providerLabels = { codex: "Codex", claude: "Claude", opencode: "OpenCode" };
const commandTrace = window.AgentHubCommandTrace;
const repositoryGitLocks = document.querySelector("[data-repository-git-locks]");
const boardMoveTrace = { trigger: "board-task-move" };
const traceIdentifierPattern = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u;
// This marker identifies the executing client code path, not a file hash or
// the release currently served by the Hub.
const clientAssetRevision = "hub823.chat-latency.1";
const documentInstanceId = commandTrace.newId();
commandTrace.bindDocument(documentInstanceId, clientAssetRevision);
let previousDocumentInstanceId = "";
try {
  previousDocumentInstanceId = String(sessionStorage.getItem("agent-hub-client-document-id") ?? "");
  sessionStorage.setItem("agent-hub-client-document-id", documentInstanceId);
} catch {
  // A blocked storage surface still emits this document's independent identity.
}
commandTrace.record("ui-snapshot", "client-document", 0, documentInstanceId, {
  render: "created", documentInstanceId,
  previousDocumentInstanceId: boundedTraceIdentifier(previousDocumentInstanceId),
  clientAssetRevision,
});
window.addEventListener("pagehide", () => {
  commandTrace.record("ui-snapshot", "client-document", 0, documentInstanceId, {
    render: "closing", documentInstanceId, clientAssetRevision,
  });
  void commandTrace.flush();
});
const telegramInitData = String(window.Telegram?.WebApp?.initData ?? "");
const localSessionReady = window.AgentHubLocalSessionReady ?? Promise.resolve();
const vscode = window.__agentHubVscode ?? (typeof window.acquireVsCodeApi === "function"
  ? window.acquireVsCodeApi()
  : null);
const pendingBridgeCalls = new Map();
let openCodeModels = null;
const localWorkspaceFilesAvailable = window.AgentHubResourceInteractions.localWorkspaceFilesAvailable({
  vscode: Boolean(vscode),
  protocol: window.location.protocol,
  hostname: window.location.hostname,
});
function remoteWorkspaceFileBridgeAvailable() {
  return !vscode
    && window.AgentHubBrowserDevice?.isPaired?.() === true;
}

async function hasLocalWorkspaceFileAccess() {
  await localSessionReady;
  if (vscode) return true;
  if (!localWorkspaceFilesAvailable) return false;
  // Loopback is a location, not proof of the browser's authorization. The
  // existing session owner checks the protected cookie, including after reload.
  // Its expected 401 is not expiry of the separate trusted-device session.
  const response = await hubFetch("/api/local-session", { method: "HEAD", cache: "no-store" }, false);
  if (response.status === 204) return true;
  if ([401, 403, 404].includes(response.status)) return false;
  throw new Error(`Не удалось проверить локальный доступ: HTTP ${response.status}`);
}

async function requestWorkspaceFileTransfer(localPath) {
  const response = await hubFetch("/api/workspace-file/transfer-ticket", {
    method: "POST",
    headers: { ...authorizationHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ path: localPath }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) {
    throw new Error(String(payload.error ?? `Не удалось подготовить файл: HTTP ${response.status}`));
  }
  return payload;
}

function startBrowserDownload(downloadPath, name) {
  const link = document.createElement("a");
  link.href = new URL(String(downloadPath ?? ""), window.location.origin).href;
  link.download = String(name ?? "file.bin");
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}

async function saveAndroidWorkspaceFile(ticket, name) {
  // MainActivity's existing saveDataUrl bridge accepts at most 20 MiB.
  if (!Number.isSafeInteger(ticket.bytes) || ticket.bytes <= 0 || ticket.bytes > 20 * 1024 * 1024) {
    throw new Error("Android сохраняет файлы размером до 20 МиБ");
  }
  const downloadPath = String(ticket.downloadPath ?? "");
  if (!/^\/api\/workspace-file\/transfer\/[A-Za-z0-9_-]+$/u.test(downloadPath)) {
    throw new Error(clientCopy("files.client.invalidDownload", "Некорректный билет скачивания файла"));
  }
  const response = await hubFetch(downloadPath, {
    cache: "no-store",
    mode: "same-origin",
    redirect: "error",
  }, false);
  if (!response.ok) throw new Error(`Не удалось скачать файл: HTTP ${response.status}`);
  const blob = await response.blob();
  if (blob.size !== ticket.bytes) throw new Error(clientCopy("files.client.incompleteFile", "Получен неполный файл"));
  await saveBlob(blob, name);
}

async function launchWorkspaceFileBridge(action, localPath) {
  const payload = await requestWorkspaceFileTransfer(localPath);
  const source = new URL(String(payload.downloadPath ?? ""), window.location.origin);
  const launch = new URL(`agenthub-file://${action}`);
  launch.searchParams.set("source", source.href);
  launch.searchParams.set("name", String(payload.name ?? "file.bin"));
  const link = document.createElement("a");
  link.href = launch.href;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  agentHub.toast(clientCopy("files.client.bridgeInvoked",
    "Windows File Bridge вызван. Если он не установлен, скачай /api/workspace-file/bridge-installer.ps1",
    { path: "/api/workspace-file/bridge-installer.ps1" }));
}
const selectedTaskKey = "agent-hub:selected-task:v1";
const serverIdentityKey = "agent-hub:server-identity:v1";
const maintenanceEventStorageKey = "agent-hub:maintenance-events:v1";

function createLatestIntentController() {
  let generation = 0;
  return Object.freeze({
    begin: () => ++generation,
    capture: () => generation,
    current: (candidate) => candidate === generation,
  });
}

const navigationIntents = createLatestIntentController();
let bridgeSequence = 0;
let lastSnapshot = null;
let appliedSnapshotGeneration = 0;
const responseSnapshotBaselines = new WeakMap();
let observedServerIdentity = readStoredServerIdentity();
let selectedTaskId = readSelectedTaskId();
let selectedFinalPaint = null;
let refreshTimer = null;
let rateLimitRefreshTimer = null;
let rateLimitRefreshInFlight = false;
let refreshFlight = null;
let refreshRequested = false;
const pendingQueueReadbackTraces = new Set();
let connectionFailureCount = 0;
let connectionFailureSince = 0;
let connectionOfflineTimer = null;
const restartFailureStorageKey = "agentHub.announcedRestartFailure";
let announcedRestartFailureId = (() => {
  try {
    return sessionStorage.getItem(restartFailureStorageKey) ?? "";
  } catch {
    return "";
  }
})();
let connectionOfflineBreadcrumbRecorded = false;
let connectionLatencyMs = null;
let connectionLatencyProbe = null;
let connectionLatencyProbedAt = 0;
let snapshotTransportPrepared = false;
let pendingSelectionId = "";
let chatSelectionAttempt = null;
let coldSelectionRead = null;
let resumeAddressedPaint = null;
let resumeAddressedContext = null;
let selectionTail = Promise.resolve();
let initialRouteOpening = true;
const historyRefreshAtByTask = new Map();
let visibleStreamTaskIds = new Set();
let retainedHistoryTaskIds = null;
let boardTaskViewsSource = null;
let boardTaskViewsCache = [];
const EXTERNAL_HISTORY_REFRESH_MS = 2_500;
const HISTORY_ATTACHMENT_REFRESH_MS = 10_000;
const HISTORY_ATTACHMENT_SETTLE_TIMEOUT_MS = 120_000;
const REMOTE_WAIT_MS = 0;
const REMOTE_RESULT_FALLBACK_POLL_MS = 600;
const DEFAULT_CONTROL_TIMEOUT_MS = 45_000;
const LONG_CONTROL_TIMEOUT_MS = 180_000;
const BOARD_MOVE_401_TRACE_TIMEOUT_MS = 250;
const BOARD_MOVE_401_TRACE_MAX_BYTES = 16 * 1024;
// Model discovery may use its separate 60s provider budget plus snapshot/persistence.
const LONG_CONTROL_ACTIONS = new Set([
  "rotate-stream", "submit-bug-report", "browse-directory", "refresh-model-catalog",
  "voice-dictation-finish", "voice-dictation-window", "voice-dictation-package",
  "connect-github-account", "github-browser-session",
]);
const VSCODE_MESSAGE_CONTROL_TIMEOUT_MS = LONG_CONTROL_TIMEOUT_MS;
const VSCODE_MESSAGE_RETRY_DELAYS_MS = Object.freeze([150, 600]);
const VSCODE_DIRECT_SEND_HEDGE_DELAY_MS = 250;
const HTTP_CONTROL_RETRY_DELAYS_MS = Object.freeze([150, 600, 1_500]);
// These commands have no durable result to reconcile if the gateway loses the reply.
const HTTP_CONTROL_NO_GATEWAY_RETRY = new Set([
  "opencode-credentials", "start-provider-login", "cancel-provider-login", "submit-provider-login-code", "provider-cli-update",
  "save-provider-model-default",
]);
const confirmedProviderModelDefaults = new Map();
const pendingProviderModelDefaults = new Map();
const unresolvedProviderModelDefaults = new Map();
let providerModelDefaultsSupported = false;
const backgroundHttpScheduler = window.AgentHubBackgroundHttpScheduler.create({ maxConcurrent: 2 });
const HISTORY_CATCH_UP_TIMEOUT_MS = 120_000;
const CONNECTION_OFFLINE_FAILURES = 3;
const CONNECTION_OFFLINE_GRACE_MS = 6_000;
const CONNECTION_LATENCY_PROBE_INTERVAL_MS = 5_000;
const MESSAGE_START_OBSERVATION_MS = 2_500;
const MESSAGE_START_REFRESH_MS = 350;
const OPENCODE_STEER_REFRESH_MS = 350;
const historyByTask = new Map();
const historyWindowByTask = new Map();
const historyPageByTask = new Map();
// Reuse the existing four-column working-set size, without copying windows or
// making it a limit on conversations. Explicit close still evicts its page.
const RECENT_HISTORY_PAGE_COUNT = 4;
const focusedHistoryWindowByTask = new Map();
const historyCatchUpDeadlines = new Map();
const historyCatchUpTurnIds = new Map();
const historyAttachmentSettleDeadlines = new Map();
const visibleHistoryLoads = new Set();
const historyLoadStates = new Map();
const historyRecoveryWaits = new Map();
const historyRequestGenerationByTask = new Map();
const outgoingByTask = new Map();
window.AgentHubRetainedUploadAttachments = () => [...outgoingByTask.values()]
  .flatMap((messages) => [...messages.values()])
  .filter((message) => message.projectionAuthority === "optimistic"
    && !["accepted", "rejected"].includes(message.deliveryState))
  .flatMap((message) => message.attachments ?? []);
const liveProbeByTask = new Map();
const liveUserMessagesByTask = new Map();
const liveCardsByTask = new Map();
const completionOverlaysByTask = new Map();
const completionBoundariesByTask = new Map();
const preparedConversationInputs = new WeakMap();
const queueActionsInFlight = new Set();
const acknowledgedQueueRemovals = new Set();
const answeredAsyncQuestions = new Set();
const answeringAsyncQuestions = new Set();
// A submitted form has no optimistic composer message. Track only its readback,
// never infer acceptance or remove its queue entry from the submission ACK.
let answerStartObservation = null;
const optimisticQueueSteerIds = new Set();
const optimisticDeferredClientUserMessageIds = new Set();
const requestedContextCompactions = new Set();
const observedContextCompactions = new Map();
const pendingStreamRotations = new Map();
const activeMaintenanceByTask = new Map();
const batchedMessageRenders = new Map();
let deferredClientUserMessageIds = new Set();
let hiddenRunQueueKeys = new Set();
const inboxSteerPaints = new Set();
let previousCanonicalCompletionKeys = new Set();
let observedCancellationReceipts = new Set();
let composerRecoveryReady = false;
const composerRecoveryBarrier = agentHub.whenComposerRecoveryReady().then(() => {
  composerRecoveryReady = true;
  // A snapshot may have arrived through an alternate application path while
  // recovery was opening. Reconcile it only after restored retry identities
  // are visible, without letting the completion-key dedupe consume it early.
  if (lastSnapshot) canonicalAcceptedEvidence(lastSnapshot);
});
const sendTaskGenerationById = new Map();
let messageRenderBatchDepth = 0;
const MAX_OUTGOING_MESSAGES_PER_TASK = 100;
const acknowledgedFinalByTask = new Map();
const explicitReadRequests = new Map();
const confirmedReadCursorByThread = new Map();
const readMarker = window.AgentHubReadMarker;
const answerNoticesEnabled = !telegramInitData && !window.AgentHubAndroid;
const permissionRow = document.querySelector("[data-answer-notification-setting]");
const permissionButton = permissionRow?.querySelector("[data-answer-notification-permission]");
const permissionBlocked = permissionRow?.querySelector("[data-answer-notification-blocked]");
const notifications = window.Notification;
if (permissionButton && permissionBlocked && answerNoticesEnabled && !vscode
  && typeof notifications?.requestPermission === "function") {
  const syncAnswerPermission = () => {
    const denied = notifications.permission === "denied";
    permissionRow.hidden = notifications.permission === "granted";
    permissionButton.hidden = denied;
    permissionBlocked.hidden = !denied;
  };
  syncAnswerPermission();
  window.addEventListener("focus", syncAnswerPermission);
  document.addEventListener("visibilitychange", syncAnswerPermission);
  permissionButton.addEventListener("click", async () => {
    if (notifications.permission !== "default") return syncAnswerPermission();
    permissionButton.disabled = true;
    try { await notifications.requestPermission(); }
    catch { agentHub.toast(clientCopy("client.notice.notificationDenied", "Браузер не разрешил уведомления")); }
    finally {
      permissionButton.disabled = false;
      syncAnswerPermission();
    }
  });
}
const noticePreferences = window.AgentHubAnswerNotifications.preferences();
const noticeSection = document.querySelector("[data-notice-section]");
const noticeFields = noticeSection.querySelector("[data-notice-preferences]");
const volumeInput = noticeSection.querySelector("[data-notice-volume]");
const volumeLevel = noticeSection.querySelector("[data-notice-level]");
function renderNoticeVolume(volume) {
  volumeInput.value = String(volume);
  volumeLevel.value = volume + "%";
  volumeInput.setAttribute("aria-valuetext", volumeLevel.value);
  for (const sound of noticeSection.querySelectorAll("[data-answer-notification-sound]")) {
    sound.volume = volume / 100;
  }
}
function renderNoticeSettings() {
  const settings = noticePreferences.get();
  noticeSection.hidden = !answerNoticesEnabled;
  noticeFields.disabled = !settings.enabled;
  for (const toggle of noticeSection.querySelectorAll("[data-notice-switch]")) {
    toggle.checked = settings[toggle.dataset.noticeSwitch];
  }
  renderNoticeVolume(settings.volume);
}
renderNoticeSettings();
noticeSection.addEventListener("change", ({ target }) => {
  if (!target.dataset.noticeSwitch) return;
  noticePreferences.update(target.dataset.noticeSwitch, target.checked);
  renderNoticeSettings();
});
volumeInput.addEventListener("input", () => {
  noticePreferences.update("volume", volumeInput.valueAsNumber);
  renderNoticeVolume(volumeInput.valueAsNumber);
});
window.addEventListener("storage", event => {
  if (event.key === window.AgentHubAnswerNotifications.storageKey || event.key === null) {
    noticePreferences.reload();
    renderNoticeSettings();
  }
});
const chimeAttempts = new WeakMap();
async function playAnswerSound(kind, settings) {
  if (!settings.volume) return false;
  const sound = noticeSection.querySelector(`[data-answer-notification-sound="ocean-${kind}"]`);
  if (!sound) return false;
  let deadline;
  try {
    sound.currentTime = 0;
    const playing = sound.play().then(() => true);
    chimeAttempts.set(sound, playing);
    // A background browser can defer playback until the tab becomes visible.
    // Deliver the notification even if its media promise stays pending.
    const deferred = new Promise(resolve => {
      deadline = setTimeout(() => {
        if (chimeAttempts.get(sound) === playing) sound.pause();
        resolve(false);
      }, 1000);
    });
    return await Promise.race([playing, deferred]);
  } catch {
    return false;
  } finally {
    clearTimeout(deadline);
  }
}
const observeReadyAnswers = window.AgentHubAnswerNotifications.create({
  finalIdentity: readMarker.finalIdentity,
  questionsForTask: projectedTaskApprovals,
  loadPage: (task, after, since) => loadReadyAnswersPage(task, after, since),
  async notify(kind, task, key, { failed = false } = {}) {
    const settings = noticePreferences.get();
    if (!settings.enabled || !settings[kind]) return;
    const stream = [task.workspaceName, task.streamName].filter(Boolean).join(" - ") || taskDisplayTitle(task);
    const titles = { reply: "notice.ready", question: "notice.question", interstream: "notice.interstream" };
    const title = window.AgentHubInterfaceLanguage.text(failed ? "notice.failed" : titles[kind]);
    const label = `${title} · ${stream}`;
    const playing = playAnswerSound(kind, settings);
    if (!settings.system) return;
    if (vscode) vscode.postMessage({ type: "agenthub:answer-ready", stream, kind, ...(failed ? { failed: true } : {}) });
    else if (notifications?.permission === "granted") {
      const started = await playing;
      const current = noticePreferences.get();
      if (!current.enabled || !current[kind] || !current.system) return;
      try { new notifications(label, { silent: started || current.volume === 0, tag: key }); }
      catch { agentHub.toast(label); }
    } else agentHub.toast(label);
  },
});
const READ_MARKER_CODE = "hub500.read-marker.1";
function retainReadMarker(map, key, value) {
  const replaced = map.get(key);
  if (replaced !== value && replaced?.phase === "paint") cancelReadPaint(key, replaced, "superseded");
  map.delete(key);
  map.set(key, value);
}
const { isUserRunningProjection, projectCanonicalMessages, prependOlderHistory, retainCompleteHistoryFinals,
  submissionAliases, projectionState: canonicalProjectionState } = window.AgentHubMessageProjection;
const {
  activeRunSubmissionTiming,
  activeRunMessageReceipts,
  authoritativeRunMessageReceipts,
  activeStageLabel,
  activeTaskRun,
  chronologicalMessages,
  completionCatchUpTurnId,
  completedLiveAgentMessage,
  completedLiveTurnIdentity,
  conversationTaskId,
  completedConversationTurnVisible,
  confirmedOutgoingMessageIds,
  conversationMessageAuthor,
  deduplicateConversationMessages,
  deferredInputConversationProjection,
  displayedFinalAcknowledgement,
  focusedTurnAlreadyVisible,
  focusedTurnTaskThreadId,
  historyContainsLatestAnswer,
  historyRefreshSourceRequired,
  historyMatchesIdentity,
  identityKey,
  historicalMessagesForDisplay,
  hubErrorMessage,
  httpControlError,
  isConnectionFailure,
  liveCompletionTransition,
  latestAnswerTransition,
  nextHistoryCatchUpDeadline,
  looksLikeConnectionFailure,
  markCommandRejected,
  markConnectionFailure,
  messageSendDefinitelyRejected,
  messageAwaitsProviderAcceptance,
  queueHistoryReceiptProjection,
  mergeDeferredQueueEntries,
  queuedCommandClientUserMessageIds,
  queuedCommandDeliveryState,
  queuedCommandUsesQueue,
  providerAcceptedHistoryClientUserMessageIds,
  optimisticSubmissionUsesQueue,
  runHasAuthoritativeProviderAcceptance,
  mergeLiveMaintenance,
  mergeReconciledUserMessage,
  mergeLiveUserMessages,
  mergeTurnMaintenanceMessages,
  latestMaintenanceMessages,
  normalizedResponseAnnotations,
  normalizedUserMessage,
  outgoingTaskId,
  responseAnnotationSubmission,
  reconcile: reconcileMessageLifecycle,
  rememberBounded: rememberBoundedMessage,
  retryConnectionFailure,
  reusableAttachmentPaths,
  settleOptionalRead,
  snapshotCompletionCandidate,
  snapshotCompletionReplacement,
  visibleConversationMessages,
} = window.AgentHubMessageLifecycle;
const maintenanceEventsByTask = readMaintenanceEvents();

const runtimeShortLabels = Object.freeze({
  hub: "HUB",
  telegram: "HUB",
  vscode: "VSC",
  desktop: "APP",
  cli: "CLI",
  external: "EXT",
});

function taskId(provider, threadId, streamId = "") {
  return conversationTaskId({ provider, threadId, streamId }, lastSnapshot?.tasks ?? []);
}

function exactSnapshotTaskId({ provider, threadId, streamId } = {}, tasks = lastSnapshot?.tasks ?? []) {
  const exactProvider = String(provider ?? "").trim();
  const exactThreadId = String(threadId ?? "").trim();
  const exactStreamId = String(streamId ?? "").trim();
  if (!exactProvider || !exactThreadId) return "";
  const matches = (Array.isArray(tasks) ? tasks : []).filter((task) => (
    String(task?.provider ?? "").trim() === exactProvider
    && String(task?.threadId ?? "").trim() === exactThreadId
    && (!exactStreamId || String(task?.streamId ?? "").trim() === exactStreamId)
  ));
  return matches.length === 1
    ? conversationTaskId(matches[0], tasks)
    : "";
}

function snapshotTaskIdentityMap(tasks) {
  const values = Array.isArray(tasks) ? tasks : [];
  return new Map(values.map((task) => [
    conversationTaskId(task, values),
    JSON.stringify([
      String(task?.provider ?? "").trim(),
      String(task?.threadId ?? "").trim(),
      String(task?.streamId ?? "").trim(),
      String(task?.workspaceId ?? "").trim(),
    ]),
  ]).filter(([id]) => id));
}

function updateSendTaskGenerations(previousTasks, nextTasks) {
  const previous = snapshotTaskIdentityMap(previousTasks);
  const next = snapshotTaskIdentityMap(nextTasks);
  for (const id of new Set([...previous.keys(), ...next.keys()])) {
    if (previous.get(id) === next.get(id)) continue;
    sendTaskGenerationById.set(id, (sendTaskGenerationById.get(id) ?? 0) + 1);
  }
}

function captureSendTaskOperation(taskIdValue, identity = taskIdentity(taskIdValue)) {
  const id = String(taskIdValue ?? "").trim();
  const exactIdentity = stableIdentity(identity);
  if (!id || !exactIdentity.provider || !exactIdentity.threadId || !exactIdentity.streamId) return null;
  return {
    taskId: id,
    identity: exactIdentity,
    generation: sendTaskGenerationById.get(id) ?? 0,
  };
}

function currentSendTaskOperation(operation) {
  return Boolean(operation)
    && (sendTaskGenerationById.get(operation.taskId) ?? 0) === operation.generation
    && sameIdentity(taskIdentity(operation.taskId), operation.identity);
}

function assertCurrentSendTaskOperation(operation) {
  if (currentSendTaskOperation(operation)) return;
  const error = new Error("Диалог изменился во время подготовки сообщения. Отправка отменена.");
  error.agentHubMessagePreparationCancelled = true;
  throw error;
}

function readStoredServerIdentity() {
  try {
    const stored = JSON.parse(sessionStorage.getItem(serverIdentityKey) || "null");
    return stored?.instanceId && stored?.releaseId ? stored : null;
  } catch {
    return null;
  }
}

function serverIdentity(snapshot) {
  const process = snapshot?.server?.process;
  const instanceId = String(process?.instanceId ?? "").trim();
  const releaseId = String(process?.releaseId ?? "").trim();
  return instanceId && releaseId ? { instanceId, releaseId } : null;
}

function snapshotServerKey(identity) {
  return identity ? `${identity.instanceId}\0${identity.releaseId}` : "";
}

function currentSnapshotBaseline() {
  return `${appliedSnapshotGeneration}\0${snapshotServerKey(observedServerIdentity)}`;
}

function bindSnapshotBaseline(result, baseline) {
  if (result && typeof result === "object") {
    responseSnapshotBaselines.set(result, baseline);
    if (result.snapshot && typeof result.snapshot === "object") {
      responseSnapshotBaselines.set(result.snapshot, baseline);
    }
  }
  return result;
}

function snapshotResponseIsStale(result) {
  const baseline = result && typeof result === "object"
    ? responseSnapshotBaselines.get(result)
    : undefined;
  if (baseline !== undefined && baseline !== currentSnapshotBaseline()) return true;
  const serverKey = snapshotServerKey(serverIdentity(result));
  return Boolean(result?.catalogRevision && serverKey && serverKey === snapshotServerKey(serverIdentity(lastSnapshot))
    && !catalogRevisionCovers(result.catalogRevision, lastSnapshot?.catalogRevision));
}

function catalogRevisionCovers(actual, expected) {
  const pattern = /^(\d+):(\d+)$/u;
  const minimum = pattern.exec(expected ?? "");
  if (!minimum) return true;
  const seen = pattern.exec(actual ?? "");
  return Boolean(seen && Number(seen[1]) >= Number(minimum[1]) && Number(seen[2]) >= Number(minimum[2]));
}

function rememberServerIdentity(identity) {
  observedServerIdentity = identity;
  try {
    sessionStorage.setItem(serverIdentityKey, JSON.stringify(identity));
  } catch {
    // Идентификатор всё равно остаётся в памяти текущего клиента.
  }
}

function notifyAndroidAboutRelease(identity) {
  try {
    window.AgentHubAndroid?.onHubRestarted?.(identity.releaseId);
  } catch {
    // Native bridge существует только в Android App.
  }
}

const runtimeReload = new window.AgentHubRuntimeReload.RuntimeReloadController({
  canAttempt: () => !document.documentElement.dataset.hubStartupScreen,
  prepare: () => agentHub.prepareForRuntimeReload?.() !== false,
  apply: () => {
    if (vscode) vscode.postMessage({ type: "agenthub:runtime-changed" });
    else window.location.reload();
  },
  onDeferred: () => agentHub.toast(
    "Обновление интерфейса отложено до завершения ввода или закрытия окна",
  ),
});

function reloadForPublishedRuntime() {
  return runtimeReload.request();
}

function observeServerIdentity(snapshot) {
  const identity = serverIdentity(snapshot);
  if (!identity) return false;
  if (!observedServerIdentity) {
    rememberServerIdentity(identity);
    return false;
  }
  const transition = window.AgentHubRuntimeReload.runtimeIdentityTransition(
    observedServerIdentity,
    identity,
  );
  let reloadStarted = false;
  if (transition.reloadRequired) {
    commandTrace.record("ui-snapshot", "runtime-reload", 0, documentInstanceId, {
      render: "requested", documentInstanceId, clientAssetRevision,
      serverReleaseId: identity.releaseId,
    });
    rememberServerIdentity(identity);
    if (transition.instanceChanged) notifyAndroidAboutRelease(identity);
    reloadStarted = reloadForPublishedRuntime();
  }
  return reloadStarted;
}

function readSelectedTaskId() {
  try {
    return String(localStorage.getItem(selectedTaskKey) ?? "").trim();
  } catch {
    return "";
  }
}

function rememberSelectedTaskId(id) {
  const nextId = String(id ?? "").trim();
  if (selectedTaskId !== nextId) {
    clearSelectedFinalPaint();
    answerStartObservation = null;
  }
  selectedTaskId = nextId;
  const page = historyPageByTask.get(selectedTaskId);
  if (page && sameIdentity(page.identity, taskIdentity(selectedTaskId))) {
    page.reusable = true;
    historyPageByTask.delete(selectedTaskId);
    historyPageByTask.set(selectedTaskId, page);
  }
  releaseClosedTaskHistories();
  try {
    if (selectedTaskId) localStorage.setItem(selectedTaskKey, selectedTaskId);
    else localStorage.removeItem(selectedTaskKey);
  } catch {
    // Приватный WebView может запрещать localStorage.
  }
  return selectedTaskId;
}

function latestMaintenanceOperationMessages(events) {
  const latest = latestMaintenanceMessages(events);
  const [boundary] = latest;
  if (!boundary?.operationId) return latest;
  const sameOperation = message => message.operationId === boundary.operationId
    && message.provider === boundary.provider && message.threadId === boundary.threadId;
  const compaction = events.find(message => sameOperation(message)
    && message.maintenanceType === "compaction" && message.maintenanceStatus === "completed");
  const rotation = events.find(message => sameOperation(message)
    && message.maintenanceType === "rotation" && ["failed", "unknown"].includes(message.maintenanceStatus));
  return compaction && rotation && (boundary === compaction || boundary === rotation)
    ? [compaction, rotation] : latest;
}

function readMaintenanceEvents() {
  const values = new Map();
  try {
    const stored = JSON.parse(localStorage.getItem(maintenanceEventStorageKey) || "[]");
    for (const entry of Array.isArray(stored) ? stored : []) {
      const task = String(entry?.taskId ?? "").trim();
      const id = String(entry?.message?.id ?? "").trim();
      if (!task || !id) continue;
      const legacyRotation = id.startsWith("maintenance:rotation:") && (
        entry.message?.maintenanceType !== "rotation"
        || entry.message?.placement !== "after-source-turn"
        || !String(entry.message?.sourceThreadId ?? "").trim()
      );
      if (legacyRotation) continue;
      const events = values.get(task) ?? [];
      const match = /(\?|\d+)%>(\?|\d+)%/u.exec(String(entry.message?.text ?? ""));
      const explicitAfter = entry.message?.afterPercent;
      const invalidZeroAfter = id.startsWith("maintenance:compaction:") && (
        (explicitAfter !== null && explicitAfter !== undefined && explicitAfter !== ""
          && Number(explicitAfter) === 0)
        || ((explicitAfter === null || explicitAfter === undefined || explicitAfter === "")
          && match?.[2] === "0")
      );
      events.push(invalidZeroAfter ? {
        ...entry.message,
        afterPercent: null,
        text: String(entry.message?.text ?? "").replace(/>0%$/u, ">?%"),
      } : entry.message);
      values.set(task, latestMaintenanceOperationMessages(events));
    }
    const normalized = [...values].flatMap(([taskIdValue, messages]) => (
      messages.map((message) => ({ taskId: taskIdValue, message }))
    ));
    localStorage.setItem(maintenanceEventStorageKey, JSON.stringify(normalized));
  } catch {
    // Недоступный localStorage не мешает событиям оставаться в текущей сессии.
  }
  return values;
}

function persistMaintenanceEvents() {
  try {
    const stored = [...maintenanceEventsByTask].flatMap(([taskIdValue, messages]) => (
      messages.map((message) => ({ taskId: taskIdValue, message }))
    )).sort((left, right) => Date.parse(left.message.time ?? "") - Date.parse(right.message.time ?? ""))
      .slice(-200);
    localStorage.setItem(maintenanceEventStorageKey, JSON.stringify(stored));
  } catch {
    // События всё равно остаются в памяти текущего клиента.
  }
}

function rememberMaintenanceEvent(taskIdValue, message) {
  const stableTaskId = String(taskIdValue ?? "").trim();
  const eventId = String(message?.id ?? "").trim();
  if (!stableTaskId || !eventId) return false;
  const events = [...(maintenanceEventsByTask.get(stableTaskId) ?? [])];
  const previous = JSON.stringify(events);
  const index = events.findIndex((entry) => entry.id === eventId);
  const value = {
    ...message,
    role: "system",
    kind: "maintenance",
    operationKind: String(message?.operationKind ?? "maintenance"),
  };
  if (index >= 0) events[index] = value;
  else events.push(value);
  const normalized = latestMaintenanceOperationMessages(events);
  if (previous === JSON.stringify(normalized)) return false;
  maintenanceEventsByTask.set(stableTaskId, normalized);
  persistMaintenanceEvents();
  return true;
}

function taskIdentity(id) {
  const stableId = String(id ?? "").trim();
  const task = representativeSnapshotTasks(lastSnapshot?.tasks).find((candidate) => (
    taskId(candidate.provider, candidate.threadId, candidate.streamId) === stableId
  ));
  if (task) return {
    streamId: task.streamId ?? null,
    provider: task.provider,
    threadId: task.threadId,
  };
  const separator = String(id ?? "").indexOf(":");
  if (separator < 1) return null;
  return {
    provider: id.slice(0, separator),
    threadId: id.slice(separator + 1),
  };
}

function verifiedTaskHistory(history, identity) {
  if (!historyMatchesIdentity(history, identity)) {
    throw new Error("Agent Hub вернул историю другого Stream. Обновление отклонено.");
  }
  return history;
}

function stableIdentity(identity) {
  return {
    streamId: String(identity?.streamId ?? "").trim(),
    provider: String(identity?.provider ?? "").trim(),
    threadId: String(identity?.threadId ?? "").trim(),
  };
}

function taskOpenParams(identity, params = {}) {
  return window.AgentHubSnapshotTransport.openTaskRequestParams(lastSnapshot, identity, params);
}

function sameIdentity(left, right) {
  const a = stableIdentity(left);
  const b = stableIdentity(right);
  return a.streamId === b.streamId && a.provider === b.provider && a.threadId === b.threadId;
}

function beginHistoryRequest(id, identity) {
  const generation = (historyRequestGenerationByTask.get(id) ?? 0) + 1;
  historyRequestGenerationByTask.set(id, generation);
  return { id, identity: stableIdentity(identity), generation };
}

function historyRequestIdentity(id) {
  return id === selectedTaskId && directChatRoute()
    ? historyPageByTask.get(id)?.identity ?? taskIdentity(id)
    : taskIdentity(id);
}

function currentHistoryRequest(request) {
  return historyRequestGenerationByTask.get(request.id) === request.generation
    && sameIdentity(historyRequestIdentity(request.id), request.identity);
}

function invalidateHistoryRequests(id) {
  historyRequestGenerationByTask.set(id, (historyRequestGenerationByTask.get(id) ?? 0) + 1);
}

function beginNavigation(identity = null) {
  agentHub.cancelPendingAttachmentViewer();
  const generation = navigationIntents.begin();
  resumeAddressedPaint = null;
  resumeAddressedContext = null;
  if (coldSelectionRead) {
    const { id, controller } = coldSelectionRead;
    coldSelectionRead = null;
    controller.abort();
    syncHistoryPagination(id);
  }
  for (const state of historyLoadStates.values()) {
    if (state.selectionRead && (state.selectionRead.addressedNavigation
      || !sameIdentity(state.selectionRead.identity, identity))) {
      state.selectionRead.controller.abort();
    }
    if (state.pending?.onlyWhenSelected && !sameIdentity(state.pending.identity, identity)) {
      state.pending = null;
    }
  }
  for (const wait of historyRecoveryWaits.values()) {
    if (!sameIdentity(wait.identity, identity)) wait.controller.abort();
  }
  return {
    generation,
    identity: identity ? stableIdentity(identity) : null,
  };
}

function currentNavigation(intent) {
  return navigationIntents.current(intent.generation);
}

async function runNavigation(identity, load, commit) {
  const intent = beginNavigation(identity);
  try {
    const result = await load();
    if (!currentNavigation(intent)) return null;
    if (result?.history && intent.identity?.streamId) {
      verifiedTaskHistory(result.history, intent.identity);
      const currentIdentity = taskIdentity(intent.identity.streamId);
      if (currentIdentity && !sameIdentity(currentIdentity, result.history)) return null;
    }
    commit(result);
    return result;
  } catch (error) {
    if (!currentNavigation(intent)) return null;
    if (isConnectionFailure(error)) recordTransientConnectionFailure();
    agentHub.toast(hubErrorMessage(error));
    return null;
  }
}

// These owners update entries in place as well as replacing them. Their
// revision lets navigation check readiness without copying any message bodies.
class ConversationInputMap extends Map {
  revision = 0;

  set(key, value) {
    this.revision++;
    return super.set(key, value);
  }

  delete(key) {
    if (!super.delete(key)) return false;
    this.revision++;
    return true;
  }

  touch() {
    this.revision++;
  }
}

function outgoingMessages(taskIdValue) {
  if (!outgoingByTask.has(taskIdValue)) outgoingByTask.set(taskIdValue, new ConversationInputMap());
  return outgoingByTask.get(taskIdValue);
}

function rememberOutgoing(taskIdValue, message) {
  rememberBoundedMessage(
    outgoingMessages(taskIdValue),
    message,
    MAX_OUTGOING_MESSAGES_PER_TASK,
  );
}

function rejectedCardStorageKey(message) {
  if (message?.role !== "user" || message.intakeRejected !== true || message.projectionState !== "failed"
    || message.providerAccepted || message.turnId) return "";
  const identity = [message.provider, message.threadId, message.streamId, message.clientUserMessageId];
  return identity.every(Boolean) ? `agent-hub:dismissed-intake:v1:${JSON.stringify(identity)}` : "";
}

function rejectedCardDismissed(storageKey) {
  try {
    return localStorage.getItem(storageKey) === "1";
  } catch {
    return false;
  }
}

function deliveryPatch(stateName, projection = null) {
  if (projection?.delivery) return {
    deliveryState: stateName,
    delivery: projection.delivery,
    deliveryKey: null,
    failed: projection.failed === true,
    terminalRevision: projection.terminalRevision ?? null,
    completedAt: projection.completedAt ?? null,
  };
  const states = {
    preparing: { deliveryState: "preparing", delivery: "Подготовка…", failed: false },
    sending: { deliveryState: "sending", delivery: "Отправляется…", failed: false },
    steering: { deliveryState: "steering", delivery: "В текущем ходе", failed: false },
    accepted: { deliveryState: "accepted", delivery: "Сохранено в Hub", failed: false },
    running: { deliveryState: "running", delivery: "Ход выполняется", failed: false },
    retrying: { deliveryState: "retrying", delivery: "Переподключение", failed: false },
    "connection-lost": { deliveryState: "connection-lost", delivery: "Связь потеряна; исход уточняется", failed: false },
    failed: { deliveryState: "failed", delivery: "Ход завершился ошибкой; проверь соединение и ответ", failed: true },
    completed: { deliveryState: "completed", delivery: "Ход завершён", failed: false },
    cancelled: { deliveryState: "cancelled", delivery: "Ход остановлен", failed: false },
    deferred: { deliveryState: "deferred", delivery: "Отложено", failed: false },
    queued: { deliveryState: "queued", delivery: "В очереди", failed: false },
    relaying: { deliveryState: "relaying", delivery: "Доставляется в Hub…", failed: false },
    delivered: { deliveryState: "delivered", delivery: "", failed: false },
    unconfirmed: { deliveryState: "unconfirmed", delivery: "Приём не подтверждён", failed: false },
    rejected: { deliveryState: "rejected", delivery: "Не принято", failed: true },
  };
  const state = states[stateName] ?? states.unconfirmed;
  const deliveryKey = !state.delivery ? null : state.deliveryState === "running"
    ? "chat.status.running" : `chat.delivery.${state.deliveryState}`;
  return { ...state, deliveryKey };
}

const attachmentThumbnailUrls = new Map();
const attachmentThumbnailLoads = new Map();
const unavailableAttachmentThumbnailIds = new Set();
const MAX_CACHED_ATTACHMENT_THUMBNAILS = 96;
const queuedAttachmentThumbnails = new Map();

function rememberUnavailableAttachmentThumbnail(id) {
  unavailableAttachmentThumbnailIds.delete(id);
  unavailableAttachmentThumbnailIds.add(id);
  while (unavailableAttachmentThumbnailIds.size > MAX_CACHED_ATTACHMENT_THUMBNAILS) {
    unavailableAttachmentThumbnailIds.delete(unavailableAttachmentThumbnailIds.values().next().value);
  }
}

function cacheAttachmentThumbnail(id, url) {
  const previous = attachmentThumbnailUrls.get(id);
  if (previous && previous !== url) URL.revokeObjectURL(previous);
  attachmentThumbnailUrls.delete(id);
  attachmentThumbnailUrls.set(id, url);
  boardTaskViewsSource = null;
  while (attachmentThumbnailUrls.size > MAX_CACHED_ATTACHMENT_THUMBNAILS) {
    const oldestId = attachmentThumbnailUrls.keys().next().value;
    const oldestUrl = attachmentThumbnailUrls.get(oldestId);
    attachmentThumbnailUrls.delete(oldestId);
    if (oldestUrl) URL.revokeObjectURL(oldestUrl);
  }
}

function attachmentView(attachment) {
  const value = { ...attachment };
  const id = String(value.id ?? "").trim();
  const image = value.isImage || String(value.type ?? "").toLowerCase().startsWith("image/");
  const localSurface = !vscode
    && !telegramInitData
    && !window.AgentHubAndroid
    && !window.AgentHubBrowserDevice;
  if (localSurface && id && !value.missing && !String(value.url ?? "").trim()) {
    value.url = `/api/message-attachment/${encodeURIComponent(id)}`;
  }
  if (localSurface && image && id && !value.missing && !String(value.thumbnailUrl ?? "").trim()) {
    value.thumbnailUrl = `/api/message-attachment/${encodeURIComponent(id)}?preview=1`;
  } else if (image && id && attachmentThumbnailUrls.has(id)) {
    value.thumbnailUrl = attachmentThumbnailUrls.get(id);
  }
  return value;
}

function attachmentViews(values) {
  return (Array.isArray(values) ? values : []).map(attachmentView);
}

function boardTaskViews(values) {
  const source = Array.isArray(values) ? values : [];
  if (source === boardTaskViewsSource) return boardTaskViewsCache;
  boardTaskViewsSource = source;
  boardTaskViewsCache = source.map((task) => ({
    ...task,
    attachments: attachmentViews(task.attachments),
  }));
  return boardTaskViewsCache;
}

function nonEmptyAttachmentPatch(values) {
  const attachments = attachmentViews(values);
  return attachments.length ? { attachments } : {};
}

function retireAcceptedOutgoingQueue(message) {
  if (message?.providerAccepted !== true || !String(message.turnId ?? "").trim()) return;
  const clientId = String(message.clientUserMessageId ?? "").trim();
  const optimistic = optimisticDeferredClientUserMessageIds.delete(clientId);
  const deferred = deferredClientUserMessageIds.delete(clientId);
  if (optimistic || deferred) commandTrace.record("ui-snapshot", "accepted-queue-retired", 0, clientId, {
    provider: message.provider, threadId: message.threadId, streamId: message.streamId, turnId: message.turnId,
  });
}

function updateOutgoing(taskIdValue, clientUserMessageId, patch, { reuseUnchanged = false } = {}) {
  const resolvedTaskId = outgoingTaskId(outgoingByTask, clientUserMessageId, taskIdValue);
  if (!resolvedTaskId) return "";
  const pending = outgoingMessages(resolvedTaskId);
  const message = pending.get(clientUserMessageId);
  if (!message) return "";
  const absorbingProjection = message.providerAccepted === true
    || ["completed", "failed", "cancelled"].includes(message.projectionState);
  // A pre-admission refusal has no provider turn. A later exact acceptance
  // can replace that card without weakening terminal absorption for real turns.
  const replacesRefusal = message.intakeRejected === true && patch.projectionAuthority === "canonical"
    && patch.providerAccepted === true && Boolean(patch.turnId);
  if (replacesRefusal && ((taskIdValue && resolvedTaskId !== taskIdValue)
    || ["provider", "threadId", "streamId"].some(field => patch[field] && patch[field] !== message[field]))) return "";
  const nextFields = patch.projectionState && absorbingProjection && !replacesRefusal
    ? window.AgentHubMessageProjection.reduceProjectionEntity(message, { ...message, ...patch })
    : patch;
  if (reuseUnchanged && !replacesRefusal && Object.entries(nextFields).every(([key, value]) =>
    Object.hasOwn(message, key) && sameProjectionData(message[key], value))) return "";
  Object.assign(message, nextFields);
  if (replacesRefusal) message.intakeRejected = false;
  pending.touch();
  retireAcceptedOutgoingQueue(message);
  if (patch.projectionAuthority === "canonical" || ["accepted", "rejected"].includes(patch.deliveryState)) {
    queueMicrotask(() => window.AgentHubPruneComposerFiles?.());
  }
  return resolvedTaskId;
}

function patchOutgoing(taskIdValue, clientUserMessageId, patch, options) {
  const resolvedTaskId = updateOutgoing(taskIdValue, clientUserMessageId, patch, options);
  if (!resolvedTaskId) return;
  renderTaskMessages(resolvedTaskId);
}

function renderOutgoingWithoutBlockingSend(taskIdValue, { queue = false, conversation = true, commandId } = {}) {
  commandTrace.measure("ui-render", "outgoing-message-projection", () => {
    try {
      if (queue) renderTaskQueue(taskIdValue);
      if (conversation) renderTaskMessages(taskIdValue);
    } catch (error) {
      console.error("Agent Hub outgoing message render failed", error);
    }
  }, commandId);
}

function visibleMessageAcknowledgement({ clientUserMessageId, queueItemId }) {
  const selectors = [
    `[data-chat-pane] [data-client-user-message-id="${CSS.escape(clientUserMessageId)}"]`,
    `[data-chat-pane] [data-queue-id="${CSS.escape(queueItemId || `local:${clientUserMessageId}`)}"]`,
  ];
  const visible = [...document.querySelectorAll(selectors.join(","))].some(node => {
    if (!node.getClientRects().length) return false;
    const viewport = node.closest("[data-chat-scroll]");
    return !viewport || liveContentIntersectsViewport(node, viewport);
  });
  return { outcome: visible ? "succeeded" : "cancelled" };
}

const firstResponsePaints = new Map();
const liveCitationReceipts = new Map();
const snapshotCitationReceipts = new Map();
const { isFinalResponsePhase } = window.AgentHubMessageView;

function citationPaintResult(node) {
  const textRendered = Boolean(node?.textContent?.trim() && node.getClientRects().length);
  if (!textRendered) return { outcome: "cancelled", metadata: { textRendered, citationCount: 0 } };
  let citationCount = 0;
  let citationFallbackCount = 0;
  for (const citation of node.querySelectorAll(".msg-response-citation")) {
    if (citation.classList.contains("is-fallback")) citationFallbackCount++;
    else citationCount++;
  }
  return { outcome: "succeeded", metadata: { textRendered, citationCount, citationFallbackCount } };
}

// Measure only explicit same-turn inputs. The renderer still owns resolution,
// including retained sources and sources outside the current turn.
function citationInputCounts(references, messages, final) {
  if (!Array.isArray(references)) return {};
  const counts = { citationReferenceCount: references.length };
  if (!Array.isArray(messages)) return counts;
  const requested = new Map();
  for (const reference of references) {
    const target = reference?.target;
    const index = reference?.index;
    if (!target?.explicitBatch || target.unresolved || !target.clientUserMessageId
      || !Number.isSafeInteger(index) || index < 1) continue;
    const indices = requested.get(target.clientUserMessageId) ?? [];
    indices.push(index);
    requested.set(target.clientUserMessageId, indices);
  }
  if (!requested.size) return counts;
  const matches = new Map();
  for (const user of messages) {
    if (user === final) break;
    if (user?.role !== "user" || !requested.has(user.clientUserMessageId)
      || (final && (user.provider !== final.provider || user.threadId !== final.threadId || user.turnId !== final.turnId))) continue;
    matches.set(user.clientUserMessageId, matches.has(user.clientUserMessageId) ? null : user.responseAnnotations);
  }
  let citationSameTurnSourceCount = 0;
  for (const [clientId, indices] of requested) {
    const annotations = matches.get(clientId);
    for (const index of indices) if (annotations?.[index - 1]) citationSameTurnSourceCount++;
  }
  return { ...counts, citationSameTurnSourceCount };
}

function observeTerminalCitationPaint(id, identity, commandId, started, source, body, inputCounts, isCurrent, onSettled) {
  if (!commandId || !identity.turnId || document.documentElement.dataset.view !== "chat") return;
  const showing = () => selectedTaskId === id && document.documentElement.dataset.view === "chat"
    && snapshotTask(lastSnapshot, id)?.threadId === identity.threadId;
  if (!showing()) return;
  const metadata = { provider: identity.provider, threadId: identity.threadId, turnId: identity.turnId,
    streamId: id, terminalRevision: identity.revision, citationItemId: identity.itemId, source,
    clientAssetRevision: "hub721.citation.2", documentInstanceId,
    serverReleaseId: boundedTraceIdentifier(serverIdentity(lastSnapshot)?.releaseId),
    requestTraceId: commandTrace.objectId(lastSnapshot) };
  commandTrace.record("ui-control", "terminal-citation-received", 0, commandId,
    { ...metadata, ...inputCounts });
  return commandTrace.afterPaint("ui-render", "terminal-citation-paint", started, commandId,
    metadata, () => citationPaintResult(body()), () => showing() && isCurrent(), onSettled);
}

function matchesLiveCitation(receipt, live, commandId) {
  return receipt && live && receipt.provider === live.provider && receipt.threadId === live.threadId
    && receipt.turnId === live.turnId && receipt.itemId === live.itemId && receipt.commandId === commandId;
}

function observeLiveCitationPaint(id, live, run, started) {
  const commandId = run?.clientUserMessageId;
  if (!live?.turnId || !live.itemId || !commandId || document.hidden
    || document.documentElement.dataset.view !== "chat" || selectedTaskId !== id) return;
  const retained = liveCitationReceipts.get(id);
  const previous = matchesLiveCitation(retained, live, commandId) ? retained : null;
  const final = isFinalResponsePhase(live.responsePhase);
  if (!previous && (!final || !live.responseAnnotationReferences?.length)) return;
  const counts = citationInputCounts(run.responseAnnotationReferences, run.userMessages);
  const projectedCount = live.responseAnnotationReferences?.length ?? 0;
  if (previous && previous.final === final && previous.projectedCount === projectedCount
    && previous.citationReferenceCount === counts.citationReferenceCount
    && previous.citationSameTurnSourceCount === counts.citationSameTurnSourceCount && !previous.retry) return;
  const { provider, threadId, turnId, itemId } = live;
  const receipt = { provider, threadId, turnId, itemId, commandId, ...counts, final, projectedCount };
  liveCitationReceipts.set(id, receipt);
  if (liveCitationReceipts.size > 128) liveCitationReceipts.delete(liveCitationReceipts.keys().next().value);
  const scheduled = observeTerminalCitationPaint(id, live, commandId, started, "live-final",
    () => document.querySelector("[data-chat-pane] [data-chat-live] > [data-live-body]"), counts, () => {
      const current = liveCardsByTask.get(id);
      const currentCommandId = liveUserMessagesByTask.get(id)?.clientUserMessageId;
      return matchesLiveCitation(receipt, current, currentCommandId) && liveCitationReceipts.get(id) === receipt;
    }, (outcome) => { receipt.retry = outcome !== "succeeded"; });
  if (!scheduled) receipt.retry = true;
}

function firstResponseTextInViewport(scroll, codex) {
  const card = scroll?.querySelector("[data-chat-live]");
  if (!card || card.hidden || !liveContentIntersectsViewport(card, scroll)) return false;
  const textNodes = card.querySelectorAll(codex
    ? "[data-live-body], [data-live-reasoning], [data-live-trace] .turn-trace-reasoning"
    : "[data-live-body]");
  return Array.from(textNodes).some((node) => node.textContent?.trim() && liveContentIntersectsViewport(node, scroll));
}

function observeFirstResponsePaint(taskIdValue, live, started, scrollViewport = null) {
  const owner = liveUserMessagesByTask.get(taskIdValue);
  const commandId = owner?.clientUserMessageId;
  const { provider, threadId, turnId, runId } = live ?? {};
  const codex = provider === "codex";
  if (!commandId || !turnId || owner.turnId !== turnId || owner.threadId !== threadId
    || owner.provider !== provider || live.operationKind !== "user-turn") return;
  const key = JSON.stringify([provider, threadId, turnId, runId, commandId]);
  if (firstResponsePaints.get(taskIdValue) === key) return;
  if (!live.text?.trim() && !(codex && (live.reasoning?.trim()
    || live.activityGroups.some((group) => group?.reasoning?.trim())))) return;
  const showing = () => selectedTaskId === taskIdValue && document.documentElement.dataset.view === "chat";
  if (!showing()) return;
  const current = () => {
    const active = liveCardsByTask.get(taskIdValue);
    return showing() && document.querySelector("[data-chat-pane]")?.dataset.streamChatTaskId === taskIdValue
      && active?.provider === provider && active.threadId === threadId && active.turnId === turnId
      && active.runId === runId
      && liveUserMessagesByTask.get(taskIdValue)?.clientUserMessageId === commandId;
  };
  // Scroll can fire repeatedly while the card is still below the viewport.
  if (scrollViewport && (document.hidden || !current() || !firstResponseTextInViewport(scrollViewport, codex))) return;
  firstResponsePaints.delete(taskIdValue);
  firstResponsePaints.set(taskIdValue, key);
  if (firstResponsePaints.size > 128) firstResponsePaints.delete(firstResponsePaints.keys().next().value);
  const clear = () => {
    if (firstResponsePaints.get(taskIdValue) === key) firstResponsePaints.delete(taskIdValue);
  };
  const scheduled = commandTrace.afterPaint("ui-render", "message-first-content-paint", started, commandId,
    { runId, provider, threadId, turnId, streamId: taskIdValue, clientAssetRevision, documentInstanceId }, () => {
      const scroll = document.querySelector("[data-chat-pane] [data-chat-scroll]");
      return { outcome: firstResponseTextInViewport(scroll, codex) ? "succeeded" : "failed" };
    }, current,
    outcome => { if (outcome !== "succeeded") clear(); });
  if (!scheduled) clear();
}

function clearSelectedFinalPaint() {
  selectedFinalPaint?.pause();
  selectedFinalPaint = null;
}

function resumeFirstResponsePaint(id, scrollViewport = null) {
  if (id !== selectedTaskId) return;
  const live = liveCardsByTask.get(id);
  if (live?.provider === "codex") {
    observeFirstResponsePaint(id, live, commandTrace.now(), scrollViewport);
  }
}

agentHub.on("chat:shown", ({ id }) => resumeFirstResponsePaint(id));

function liveContentIntersectsViewport(body, scroll) {
  const outer = scroll.getBoundingClientRect();
  const inner = body.getBoundingClientRect();
  return Math.min(inner.bottom, outer.bottom, window.innerHeight) > Math.max(inner.top, outer.top, 0)
    && Math.min(inner.right, outer.right, window.innerWidth) > Math.max(inner.left, outer.left, 0);
}

function observeCompletedLiveFinal(id, live, started, requestTraceId, incomingReferences) {
  const commandId = liveUserMessagesByTask.get(id)?.clientUserMessageId;
  if (!live?.finalItemCompleted || !commandId || !live.itemId) {
    clearSelectedFinalPaint();
    return;
  }
  const { provider, threadId, turnId, itemId } = live;
  const key = JSON.stringify([id, provider, threadId, turnId, itemId, commandId]);
  if (selectedFinalPaint?.key === key) {
    selectedFinalPaint.resume();
    return;
  }
  clearSelectedFinalPaint();
  let observer = null;
  const pause = () => { observer?.disconnect(); observer = null; };
  const paint = { key, pause, scheduled: false, done: false };
  const current = () => {
    const active = liveCardsByTask.get(id);
    return selectedFinalPaint === paint && selectedTaskId === id && document.documentElement.dataset.view === "chat"
      && active?.finalItemCompleted && active.provider === provider && active.threadId === threadId
      && active.turnId === turnId && active.itemId === itemId
      && liveUserMessagesByTask.get(id)?.clientUserMessageId === commandId;
  };
  const metadata = { provider, threadId, turnId, streamId: id, requestTraceId, clientAssetRevision, documentInstanceId };
  paint.resume = () => {
    if (document.hidden || !current()) { pause(); return; }
    if (paint.done || paint.scheduled || observer) return;
    const pane = document.querySelector("[data-chat-pane]");
    if (pane?.dataset.streamChatTaskId !== id) return;
    const scroll = pane.querySelector("[data-chat-scroll]");
    const body = scroll?.querySelector("[data-chat-live] [data-live-body]");
    if (!body) return;
    paint.scheduled = commandTrace.afterPaint("ui-render", "terminal-live-final-paint", started, commandId,
      metadata, () => {
        if (!body.isConnected || pane.dataset.streamChatTaskId !== id) {
          return { outcome: "cancelled" };
        }
        if (!liveContentIntersectsViewport(body, scroll)) {
          if (typeof IntersectionObserver === "function") {
            const watch = new IntersectionObserver((entries) => {
              if (observer !== watch
                || !entries.some(entry => entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0)) return;
              pause();
              paint.resume();
            }, { root: scroll });
            observer = watch;
            watch.observe(body);
          }
          return { outcome: "cancelled", metadata: { render: "offscreen" } };
        }
        return { outcome: "succeeded",
          metadata: { count: body.querySelectorAll("button[data-response-citation-target]").length } };
      }, current, (outcome) => {
        paint.scheduled = false;
        paint.done = outcome === "succeeded";
      });
  };
  selectedFinalPaint = paint;
  commandTrace.record("ui-control", "terminal-live-final-received", 0, commandId, {
    ...metadata, citationItemId: itemId, ...citationInputCounts(incomingReferences),
  });
  paint.resume();
}

function sameProjectionData(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object"
    || Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every(key => Object.hasOwn(right, key) && sameProjectionData(left[key], right[key]));
}

function canonicalTerminalCitationSlot(messages, terminal, answer, revision) {
  if (revision !== null && (!Number.isSafeInteger(revision) || revision <= 0)) return -1;
  const matches = [];
  for (const [index, message] of messages.entries()) {
    if (message.role === "agent" && message.kind !== "subagent"
      && message.provider === terminal.provider && message.threadId === terminal.threadId
      && message.turnId === terminal.turnId && Number(message.terminalRevision) > 0
      && (revision === null || Number(message.terminalRevision) === revision)
      && String(message.text ?? "").trim() === answer
      && (message.semanticSlot === "final" || isFinalResponsePhase(message.phase)
        || (!message.phase && ["completed", "failed", "cancelled"].includes(message.projectionState)))) {
      matches.push(index);
    }
  }
  return matches.length === 1 ? matches[0] : -1;
}

function overlayCitationItemMatches(final, terminal) {
  return final.itemId === terminal.itemId
    || terminal.itemId === `${terminal.turnId}:agent:final`
    || (terminal.provider === "codex" && /^msg_[a-z0-9_-]+$/iu.test(terminal.itemId)
      && [`${terminal.turnId}:rollout-agent:final`, `${terminal.turnId}:agent:final`].includes(final.itemId));
}

function applyOverlayCitationHandoff(messages, slot, overlay, final, overlays) {
  const canonical = messages[slot];
  if (!canonical || !overlayCitationItemMatches(canonical, final)) return false;
  const references = canonical.responseAnnotationReferences ?? final.responseAnnotationReferences;
  if (!references?.length) return false;
  let retained = !Array.isArray(canonical.responseAnnotationReferences);
  if (retained) messages[slot] = { ...canonical, responseAnnotationReferences: references };

  const targets = new Set(references.filter(({ target }) => target?.explicitBatch && !target.unresolved)
    .map(({ target }) => target.clientUserMessageId).filter(Boolean));
  for (const id of targets) {
    const exactUser = message => message.role === "user" && message.clientUserMessageId === id
      && message.provider === final.provider && message.threadId === final.threadId && message.turnId === final.turnId;
    const sourceIndex = overlay.messages.findIndex(exactUser);
    if (sourceIndex < 0 || overlay.messages.findLastIndex(exactUser) !== sourceIndex) continue;
    const source = overlay.messages[sourceIndex];
    const rows = messages.filter(exactUser);
    if (rows.length > 1) continue;
    const [row] = rows;
    if (Array.isArray(row?.responseAnnotations)) {
      // If another field still needs the overlay, a later missing row must
      // use this confirmed annotation array (including an explicit clear).
      const request = row.responseAnnotationRequest ?? source.responseAnnotationRequest;
      if (row.responseAnnotations !== source.responseAnnotations || request !== source.responseAnnotationRequest) {
        overlay.messages[sourceIndex] = { ...source, responseAnnotations: row.responseAnnotations,
          responseAnnotationRequest: request };
        overlays.touch();
      }
      continue;
    }
    if (!source.responseAnnotations?.length) continue;
    if (!row) {
      if (source.itemId && messages.some(message => message.role === "user" && message.itemId === source.itemId
        && message.provider === final.provider && message.threadId === final.threadId && message.turnId === final.turnId)) continue;
      messages.push(source);
      retained = true;
      continue;
    }
    messages[messages.indexOf(row)] = { ...row, responseAnnotations: source.responseAnnotations,
      responseAnnotationRequest: row.responseAnnotationRequest ?? source.responseAnnotationRequest };
    retained = true;
  }
  return retained;
}

function reconciledMessages(taskIdValue) {
  const durableMessages = projectCanonicalMessages(historyByTask.get(taskIdValue) ?? []);
  const overlays = completionOverlaysByTask.get(taskIdValue);
  const overlayMessages = [];
  for (const [turnId, overlay] of overlays ?? []) {
    const final = overlay.messages.findLast(message => message.role === "agent" && message.kind !== "subagent");
    const completed = completedConversationTurnVisible(durableMessages, {
      provider: final?.provider,
      threadId: final?.threadId,
      turnId,
      answer: overlay.answer,
      requireAgent: Boolean(overlay.answer),
      failedTerminal: final?.projectionState === "failed" ? final : null,
    });
    const slot = final?.responseAnnotationReferences?.length
      ? canonicalTerminalCitationSlot(durableMessages, final, overlay.answer, Number(final.terminalRevision)) : -1;
    // The canonical row can own the rendered final before its user rows
    // arrive. Carry metadata before the message reducer retires the overlay.
    const retainedCitation = applyOverlayCitationHandoff(durableMessages, slot, overlay, final, overlays);
    if (!completed) {
      overlayMessages.push(...overlay.messages);
      continue;
    }
    if (!retainedCitation) overlays.delete(turnId);
  }
  if (overlays && !overlays.size) completionOverlaysByTask.delete(taskIdValue);
  const maintenanceMessages = maintenanceEventsByTask.get(taskIdValue) ?? [];
  const activeMaintenance = activeMaintenanceByTask.get(taskIdValue);
  const liveUsers = liveUserMessagesByTask.get(taskIdValue);
  const serverMessages = projectCanonicalMessages(mergeLiveUserMessages(
    mergeTurnMaintenanceMessages([
      ...durableMessages,
      ...overlayMessages,
      ...maintenanceMessages,
      ...(activeMaintenance ? [activeMaintenance] : []),
    ]),
    liveUsers,
    { inboxSteers: liveUsers?.inboxSteers },
  ));
  const pending = outgoingMessages(taskIdValue);
  const outgoing = [...pending.values()];
  const { matches, matchedIds } = reconcileMessageLifecycle(serverMessages, outgoing);
  const result = matches.map(({ message, local }) => {
    if (!local) return message;
    return {
      ...mergeReconciledUserMessage(message, local),
      attachments: local.attachments?.length ? local.attachments : message.attachments,
      ...(message.deliveryState !== "awaiting-application" ? deliveryPatch("delivered") : {}),
    };
  });
  for (const message of outgoing) {
    if (matchedIds.has(message.clientUserMessageId)) continue;
    const storageKey = rejectedCardStorageKey(message);
    if (!storageKey) result.push(message);
    else if (!rejectedCardDismissed(storageKey)) result.push({ ...message, dismissRejected: true });
  }
  const confirmedMatchedIds = confirmedOutgoingMessageIds(durableMessages, outgoing);
  for (const clientUserMessageId of confirmedMatchedIds) {
    pending.delete(clientUserMessageId);
    optimisticDeferredClientUserMessageIds.delete(clientUserMessageId);
    deferredClientUserMessageIds.delete(clientUserMessageId);
  }
  const visible = visibleConversationMessages(result.map(normalizedUserMessage), {
    deferredClientUserMessageIds,
    liveProbe: liveProbeByTask.get(taskIdValue) ?? null,
  });
  // Live snapshots, durable history and the optimistic receipt can arrive in
  // either order. Re-run idempotent deduplication after all three were merged.
  const canonical = projectCanonicalMessages(visible);
  const { searchHit, searchContext, searchOrder } = focusedHistoryWindowByTask.get(taskIdValue) ?? {};
  if (searchContext?.length && !canonical.some((message) => message.provider === searchHit.provider
    && message.threadId === searchHit.threadId && message.turnId === searchHit.turnId)) {
    canonical.push(...projectCanonicalMessages(searchContext));
  }
  const boundaries = completionBoundariesByTask.get(taskIdValue);
  const hitKey = searchHit ? identityKey(searchHit) : "";
  if (!hitKey) return chronologicalMessages(canonical, boundaries);
  const hitIndex = canonical.findIndex((message) => identityKey(message) === hitKey);
  if (hitIndex >= 0) {
    const exact = searchContext?.find((message) => identityKey(message) === hitKey);
    canonical[hitIndex] = withFocusedUserAttachments(canonical[hitIndex], exact);
    return chronologicalMessages(canonical, boundaries);
  }
  // The exact hit may have been folded into the final answer. Its position in
  // the stored turn can distinguish it even when both items share a timestamp.
  const hitPosition = searchOrder.get(hitKey);
  if (hitPosition != null) {
    const ordered = chronologicalMessages(canonical, boundaries);
    const next = ordered.findIndex((message) => searchOrder.get(identityKey(message)) > hitPosition);
    const previous = next < 0
      ? ordered.findLastIndex((message) => searchOrder.get(identityKey(message)) < hitPosition)
      : -1;
    if (next >= 0 || previous >= 0) {
      ordered.splice(next >= 0 ? next : previous + 1, 0, searchHit);
      return ordered;
    }
  }
  return chronologicalMessages([...canonical, searchHit], boundaries);
}

function queueMessageIdentity({ provider, threadId, streamId, clientUserMessageId, clientMessageId }) {
  return JSON.stringify([provider, threadId, streamId, clientUserMessageId ?? clientMessageId]
    .map((value) => String(value ?? "").trim()));
}

function deferredEntriesForTask(snapshot, taskIdValue) {
  const acceptedHistoryIds = new Set(providerAcceptedHistoryClientUserMessageIds(
    historyByTask.get(taskIdValue),
  ));
  return (snapshot?.deferredInputs ?? []).filter((item) => (
    queuedCommandUsesQueue(item, snapshot?.messageReceipts)
    && !hiddenRunQueueKeys.has(queueMessageIdentity(item))
    && !acceptedHistoryIds.has(String(item?.clientUserMessageId ?? item?.clientMessageId ?? "").trim())
    && !optimisticQueueSteerIds.has(String(item.id ?? ""))
    && !acknowledgedQueueRemovals.has(String(item.id ?? ""))
    && (!item.provider || taskId(item.provider, item.threadId, item.streamId) === taskIdValue)
  ));
}

function optimisticDeferredEntries(taskIdValue, serverEntries = []) {
  const acceptedHistoryIds = new Set(providerAcceptedHistoryClientUserMessageIds(
    historyByTask.get(taskIdValue),
  ));
  const serverClientIds = new Set(serverEntries
    .map((item) => String(item.clientUserMessageId ?? item.clientMessageId ?? "").trim())
    .filter(Boolean));
  return [...outgoingMessages(taskIdValue).values()]
    .filter((message) => (
      !acceptedHistoryIds.has(String(message?.clientUserMessageId ?? "").trim())
      && !hiddenRunQueueKeys.has(queueMessageIdentity(message))
      && !acknowledgedQueueRemovals.has(String(message.queueAdmission?.id ?? message.itemId ?? "").trim())
      && !optimisticQueueSteerIds.has(String(message.queueAdmission?.id ?? ""))
      && (
        optimisticDeferredClientUserMessageIds.has(message.clientUserMessageId)
        || serverClientIds.has(message.clientUserMessageId)
        || messageAwaitsProviderAcceptance(message)
      )
    ))
    .map((message) => {
      const admission = message.projectionState === "queued" ? message.queueAdmission : null;
      const hasServerEntry = serverClientIds.has(message.clientUserMessageId);
      return {
        id: admission?.id ?? `local:${message.clientUserMessageId}`,
        state: message.deliveryState === "unconfirmed" ? "pending" : message.deliveryState === "steering"
          ? "steering"
          : message.deliveryState === "sending" ? "dispatching" : "queued",
        clientUserMessageId: message.clientUserMessageId,
        text: message.responseAnnotationRequest
          || (message.responseAnnotations?.length ? "" : message.text),
        ...(!hasServerEntry && message.kind === "interstream" ? { author: message.author } : {}),
        annotations: message.responseAnnotations ?? [],
        attachments: message.attachments ?? [],
        createdAt: admission?.createdAt ?? message.submittedAt ?? message.time,
        ...(admission?.queueOrder !== undefined ? { queueOrder: admission.queueOrder } : {}),
        delivery: message.delivery,
        deliveryKey: message.deliveryKey,
        deliveryState: message.deliveryState,
        uploadState: message.uploadState,
        admissionRetryAvailable: message.deliveryState === "unconfirmed" && Boolean(message.retryRequest),
        remoteCommandId: message.remoteCommandId,
        cancellationAvailable: message.projectionAuthority === "canonical" && message.projectionState === "queued"
          && message.providerAccepted !== true && Boolean(message.itemId),
        optimistic: !admission && !hasServerEntry,
      };
    });
}

function renderTaskQueue(taskIdValue, snapshot = lastSnapshot) {
  const serverEntries = deferredEntriesForTask(snapshot, taskIdValue)
    .map((item) => ({ ...item, attachments: attachmentViews(item.attachments) }));
  agentHub.setQueue(taskIdValue, mergeDeferredQueueEntries(
    serverEntries,
    optimisticDeferredEntries(taskIdValue, serverEntries),
  ));
}

// Confirming an origin against the message body belongs to one owner, the Hub
// projection: it parses the transport envelope and compares every origin field.
// The client would only be able to repeat part of that rule, and a partial copy
// disagrees with the authority exactly where it matters. So the card checks the
// one thing it owns independently — that the origin belongs to this message's
// alias — and trusts the already confirmed projection for the rest.
function confirmedCardOrigin(origin, clientUserMessageId) {
  if (!origin || typeof origin !== "object" || Array.isArray(origin)) return null;
  const requestId = String(origin.requestId ?? "").trim();
  if (!requestId || String(clientUserMessageId ?? "").trim() !== `mcp:${requestId}`) return null;
  return origin;
}

function restoreImmediateIntakeMessage(deferred, messageReceipts = []) {
  const projection = deferredInputConversationProjection(deferred, messageReceipts);
  if (!projection) return false;
  const stableTaskId = taskId(deferred.provider, deferred.threadId, deferred.streamId);
  const messages = outgoingMessages(stableTaskId);
  const responseAnnotations = normalizedResponseAnnotations(deferred.annotations);
  const text = String(deferred.text ?? deferred.preview ?? "");
  const attachments = attachmentViews(deferred.attachments);
  if (!text.trim() && !responseAnnotations.length && !attachments.length) return false;
  optimisticDeferredClientUserMessageIds.delete(projection.clientUserMessageId);
  deferredClientUserMessageIds.delete(projection.clientUserMessageId);
  // The server entry already carries the authoritative origin of this exact
  // message. Without it the local card renders as an own message, so the source
  // and the interstream kind travel together with the author.
  const deferredOrigin = confirmedCardOrigin(deferred.origin, projection.clientUserMessageId);
  const existing = messages.get(projection.clientUserMessageId);
  if (existing) {
    const patch = {
      projectionAuthority: "canonical",
      projectionState: projection.projectionState,
      providerAccepted: projection.providerAccepted,
      clientProjectionIntent: projection.clientProjectionIntent,
      // Attribution is always restated, never left over: a canonical update
      // that no longer confirms an origin must clear the previous source.
      origin: deferredOrigin ?? null,
      kind: deferredOrigin ? "interstream" : null,
      author: (deferredOrigin && String(deferred.author ?? "").trim()) || "Вы",
      ...deliveryPatch(projection.deliveryState, projection),
      ...(!existing.submittedAt && projection.submittedAt
        ? { submittedAt: projection.submittedAt }
        : {}),
      ...(!existing.time && projection.submittedAt ? { time: projection.submittedAt } : {}),
    };
    const changed = Object.entries(patch).some(([key, value]) => (
      value && typeof value === "object"
        ? JSON.stringify(existing[key]) !== JSON.stringify(value)
        : existing[key] !== value
    ));
    Object.assign(existing, patch);
    if (changed) {
      messages.touch();
      renderTaskMessages(stableTaskId, { preserveScroll: true });
    }
  } else {
    rememberOutgoing(stableTaskId, {
      id: `local:${projection.clientUserMessageId}`,
      provider: String(deferred.provider ?? ""),
      threadId: String(deferred.threadId ?? ""),
      streamId: String(deferred.streamId ?? ""),
      turnId: "",
      itemId: projection.clientUserMessageId,
      clientUserMessageId: projection.clientUserMessageId,
      submissionId: projection.submissionId,
      operationKind: "user-turn",
      projectionAuthority: "canonical",
      projectionState: projection.projectionState,
      providerAccepted: projection.providerAccepted,
      clientProjectionIntent: projection.clientProjectionIntent,
      role: "user",
      ...(deferredOrigin ? { origin: deferredOrigin, kind: "interstream" } : {}),
      author: (deferredOrigin && String(deferred.author ?? "").trim()) || "Вы",
      text,
      responseAnnotations,
      responseAnnotationRequest: String(deferred.responseAnnotationRequest ?? text),
      submittedAt: projection.submittedAt,
      time: projection.submittedAt,
      attachments,
      ...deliveryPatch(projection.deliveryState, projection),
    });
    renderTaskMessages(stableTaskId, { preserveScroll: true });
  }
  return true;
}

function canonicalAcceptedEvidence(snapshot) {
  if (!composerRecoveryReady) return false;
  const tasks = snapshot?.tasks ?? [];
  const byClientId = new Map();
  const add = (evidence) => {
    const clientUserMessageId = String(evidence?.clientUserMessageId ?? "").trim();
    if (!clientUserMessageId) return;
    const entry = byClientId.get(clientUserMessageId) ?? { invalid: false, taskIds: new Set() };
    const stableTaskId = exactSnapshotTaskId(evidence, tasks);
    if (!stableTaskId) entry.invalid = true;
    else entry.taskIds.add(stableTaskId);
    byClientId.set(clientUserMessageId, entry);
  };
  for (const receipt of snapshot?.messageReceipts ?? []) add(receipt);
  for (const deferred of snapshot?.deferredInputs ?? []) add(deferred);
  for (const task of tasks) {
    if (!runHasAuthoritativeProviderAcceptance(task?.run)) continue;
    add({
      provider: task.provider,
      threadId: task.threadId,
      streamId: task.streamId,
      clientUserMessageId: task.run?.clientUserMessageId,
    });
  }
  const currentKeys = new Set();
  for (const [clientUserMessageId, entry] of byClientId) {
    if (entry.invalid || entry.taskIds.size !== 1) continue;
    const stableTaskId = [...entry.taskIds][0];
    const key = `${stableTaskId}\0${clientUserMessageId}`;
    currentKeys.add(key);
    if (!previousCanonicalCompletionKeys.has(key)) {
      agentHub.completeSend(clientUserMessageId, { outcome: "accepted", taskId: stableTaskId });
    }
  }
  previousCanonicalCompletionKeys = currentKeys;
  return true;
}

function applyMessageReceipts(snapshot, onAcceptedQueue = null) {
  const currentCancellationReceipts = new Set();
  for (const receipt of snapshot?.messageReceipts ?? []) {
    const clientUserMessageId = String(receipt?.clientUserMessageId ?? "").trim();
    const provider = String(receipt?.provider ?? "").trim();
    const threadId = String(receipt?.threadId ?? "").trim();
    let stableTaskId = exactSnapshotTaskId(receipt, snapshot?.tasks);
    const receiptStreamId = String(receipt?.streamId ?? "").trim();
    if (!stableTaskId && receiptStreamId) {
      // A rotated source Thread may leave the bounded snapshot. Its receipt
      // can reconcile an already-owned occurrence, not restore a guessed one.
      const local = outgoingByTask.get(receiptStreamId)?.get(clientUserMessageId);
      const streamExists = (snapshot?.tasks ?? []).some((task) => (
        String(task.streamId ?? "").trim() === receiptStreamId
      ));
      if (streamExists && local?.provider === provider && local?.threadId === threadId
        && (!local.streamId || local.streamId === receiptStreamId)) stableTaskId = receiptStreamId;
    }
    if (!clientUserMessageId || !stableTaskId) continue;
    const cancellationKey = receipt.cancelled === true
      ? JSON.stringify([provider, threadId, stableTaskId, clientUserMessageId, receipt.id ?? ""])
      : null;
    const cancellationObserved = cancellationKey !== null
      && (currentCancellationReceipts.has(cancellationKey) || observedCancellationReceipts.has(cancellationKey));
    if (cancellationObserved) currentCancellationReceipts.add(cancellationKey);
    const matchedTask = snapshot.tasks.find((task) => (
      conversationTaskId(task, snapshot.tasks) === stableTaskId
      && task.provider === provider && task.threadId === threadId
    ));
    const streamId = String(matchedTask?.streamId ?? receiptStreamId).trim();
    const localTaskId = outgoingTaskId(outgoingByTask, clientUserMessageId, stableTaskId);
    const local = outgoingByTask.get(localTaskId)?.get(clientUserMessageId);
    if (local && (localTaskId !== stableTaskId || local.provider !== provider
      || (local.streamId && local.streamId !== streamId))) continue;
    if (receipt.intakeRejected === true && local?.providerAccepted === true) continue;
    const projection = queueHistoryReceiptProjection(receipt);
    // A snapshot can repeat an accepted receipt while the live reply advances.
    // Reuse its projection only when there is no queue visibility to reconcile.
    const reuseUnchanged = local?.providerAccepted === true && projection.providerAccepted === true
      && !optimisticDeferredClientUserMessageIds.has(clientUserMessageId)
      && !deferredClientUserMessageIds.has(clientUserMessageId);
    if (projection.ownsDeferredQueue && acknowledgedQueueRemovals.has(String(receipt.id ?? ""))) continue;
    if (!projection.ownsDeferredQueue) {
      if (projection.providerAccepted && String(receipt.turnId ?? "").trim()
        && (optimisticDeferredClientUserMessageIds.has(clientUserMessageId)
          || deferredClientUserMessageIds.has(clientUserMessageId))) {
        onAcceptedQueue?.(stableTaskId, clientUserMessageId, receipt.id, receipt);
      }
      retireAcceptedOutgoingQueue({ clientUserMessageId, provider, threadId, streamId,
        providerAccepted: projection.providerAccepted, turnId: receipt.turnId });
      optimisticDeferredClientUserMessageIds.delete(clientUserMessageId);
      deferredClientUserMessageIds.delete(clientUserMessageId);
    }
    if (cancellationKey !== null) {
      const removed = outgoingByTask.get(stableTaskId)?.delete(clientUserMessageId);
      if (cancellationObserved && !removed) continue;
      currentCancellationReceipts.add(cancellationKey);
      commandTrace.record("ui-snapshot", "canonical-cancellation-applied", 0, clientUserMessageId, {
        streamId, commandState: receipt.commandState, completedAt: receipt.completedAt,
      });
      window.requestAnimationFrame(() => commandTrace.record("ui-render", "canonical-cancellation-painted", 0,
        clientUserMessageId, { streamId, retained: outgoingByTask.get(stableTaskId)?.has(clientUserMessageId) === true }));
      continue;
    }
    const patch = projection.deliveryState ? deliveryPatch(projection.deliveryState, projection) : null;
    if (!patch) continue;
    const restoredText = String(receipt.displayText ?? "");
    // Same reason as the deferred card: the receipt owns the origin of its exact
    // message, and losing it here turns a foreign message into an own one.
    const receiptOrigin = confirmedCardOrigin(receipt.origin, clientUserMessageId);
    const restoredAnnotations = normalizedResponseAnnotations(receipt.responseAnnotations);
    const restoredRequest = String(receipt.responseAnnotationRequest ?? "");
    const restoredAttachments = attachmentViews(receipt.attachments);
    const hasRestorableMessage = Boolean(
      restoredText.trim()
      || restoredAnnotations.length
      || restoredRequest.trim()
      || restoredAttachments.length
    );
    if (hasRestorableMessage && !outgoingMessages(stableTaskId).has(clientUserMessageId)) {
      rememberOutgoing(stableTaskId, {
        id: `local:${clientUserMessageId}`,
        provider,
        threadId,
        streamId,
        turnId: String(receipt.turnId ?? ""),
        itemId: receipt.id ?? clientUserMessageId,
        clientUserMessageId,
        submissionId: String(receipt.submissionId ?? clientUserMessageId),
        operationKind: "user-turn",
        projectionAuthority: "canonical",
        projectionState: projection.projectionState,
        providerAccepted: projection.providerAccepted,
        clientProjectionIntent: projection.clientProjectionIntent,
        role: "user",
        ...(receiptOrigin ? { origin: receiptOrigin, kind: "interstream" } : {}),
        author: (receiptOrigin && String(receipt.author ?? "").trim()) || "Вы",
        text: restoredText,
        ...(receipt.attachmentCaption === true ? { attachmentCaption: true } : {}),
        responseAnnotations: restoredAnnotations,
        responseAnnotationRequest: restoredRequest,
        submittedAt: projection.submittedAt ?? null,
        startedAt: projection.startedAt ?? null,
        time: projection.submittedAt ?? null,
        attachments: restoredAttachments,
      });
    }
    patchOutgoing(stableTaskId, clientUserMessageId, {
      provider,
      threadId,
      streamId,
      turnId: String(receipt.turnId ?? ""),
      itemId: receipt.steered === true ? receipt.nativeMessageId ?? clientUserMessageId : receipt.id ?? clientUserMessageId,
      submissionId: String(receipt.submissionId ?? clientUserMessageId),
      operationKind: "user-turn",
      projectionAuthority: "canonical",
      projectionState: projection.projectionState,
      providerAccepted: projection.providerAccepted,
      clientProjectionIntent: projection.clientProjectionIntent,
      intakeRejected: receipt.intakeRejected === true,
      origin: receiptOrigin ?? null,
      kind: receiptOrigin ? "interstream" : null,
      author: (receiptOrigin && String(receipt.author ?? "").trim()) || "Вы",
      ...(projection.submittedAt ? {
        submittedAt: projection.submittedAt,
        time: projection.submittedAt,
      } : {}),
      ...(projection.startedAt ? { startedAt: projection.startedAt } : {}),
      ...nonEmptyAttachmentPatch(receipt.attachments),
      ...(receipt.accepted && !receipt.steered ? { turnUserSlot: "root" } : {}),
      ...(receipt.steered ? { turnUserSlot: "steer" } : {}),
      ...patch,
    }, { reuseUnchanged });
  }
  observedCancellationReceipts = currentCancellationReceipts;
}

function applyObservedOpenCodeSteers(snapshot, onAcceptedQueue) {
  const pending = new Map((snapshot.deferredInputs ?? [])
    .filter(item => item.provider === "opencode" && item.manualOpenCodeSteer === true)
    .map(item => [queueMessageIdentity(item), item]));
  if (!pending.size) return [];
  const accepted = [];
  for (const task of snapshot.tasks ?? []) {
    const { provider, threadId, streamId, run } = task;
    if (provider !== "opencode" || run?.provider !== provider || run.threadId !== threadId
      || !runHasAuthoritativeProviderAcceptance(run)) continue;
    const stableTaskId = exactSnapshotTaskId(task, snapshot.tasks);
    if (!stableTaskId) continue;
    for (const message of run.userMessages ?? []) {
      if (message.role !== "user" || message.turnUserSlot !== "steer"
        || !message.clientUserMessageId || !message.itemId) continue;
      const receipt = { provider, threadId, streamId, runId: run.id, turnId: run.turnId, providerAccepted: true,
        clientUserMessageId: message.clientUserMessageId, nativeMessageId: message.itemId };
      const entry = pending.get(queueMessageIdentity(receipt));
      if (!entry) continue;
      accepted.push(receipt);
      if (acknowledgedQueueRemovals.has(entry.id)) continue;
      onAcceptedQueue(stableTaskId, message.clientUserMessageId, entry.id, receipt);
      acknowledgedQueueRemovals.add(entry.id);
      retireAcceptedOutgoingQueue(receipt);
      patchOutgoing(stableTaskId, message.clientUserMessageId, {
        turnId: run.turnId, itemId: message.itemId, turnUserSlot: "steer", queueAdmission: null,
        projectionAuthority: "canonical", projectionState: "active", providerAccepted: true,
        ...deliveryPatch("delivered"),
      });
    }
  }
  return accepted;
}

function projectOpenCodeInboxSteers(snapshot, tasks) {
  const byTask = new Map();
  const keys = new Set();
  const tasksById = new Map(tasks.map(task => [taskId(task.provider, task.threadId, task.streamId), task]));
  for (const item of snapshot.deferredInputs ?? []) {
    const proof = item.steerInbox;
    if (item.provider !== "opencode" || !item.clientUserMessageId || !proof?.nativeMessageId) continue;
    const id = taskId(item.provider, item.threadId, item.streamId);
    const task = tasksById.get(id);
    if (!task || !sameIdentity(item, task)) continue;
    const run = projectedActiveUserRun(id, task);
    if (!run || run.id !== proof.runId || run.turnId !== proof.turnId || !runHasAuthoritativeProviderAcceptance(run)
      || run.userMessages?.some(message => message.turnUserSlot === "steer"
        && message.clientUserMessageId === item.clientUserMessageId && message.itemId === proof.nativeMessageId)) continue;
    const entries = byTask.get(id) ?? [];
    entries.push({
      role: "user", turnUserSlot: "steer", itemId: proof.nativeMessageId,
      clientUserMessageId: item.clientUserMessageId,
      submittedAt: item.createdAt, dispatchedAt: proof.dispatchedAt,
      text: item.text, author: item.author, origin: item.origin,
      ...(item.origin ? { kind: "interstream" } : {}),
      attachments: attachmentViews(item.attachments),
      responseAnnotations: proof.responseAnnotations,
      responseAnnotationRequest: proof.responseAnnotationRequest,
    });
    byTask.set(id, entries);
    keys.add(queueMessageIdentity(item));
  }
  for (const entries of byTask.values()) entries.sort((a, b) => String(a.dispatchedAt).localeCompare(String(b.dispatchedAt)));
  return { byTask, keys };
}

function observeOpenCodeInboxPaint(taskIdValue, entries, live, snapshot) {
  if (!entries?.length || !live || taskIdValue !== selectedTaskId || document.hidden
    || document.documentElement.dataset.view !== "chat") return;
  const scroll = document.querySelector("[data-chat-scroll]");
  if (!scroll) return;
  const started = commandTrace.now();
  for (const entry of entries) {
    const key = JSON.stringify([live.runId, live.turnId, entry.itemId]);
    if (inboxSteerPaints.has(key)) continue;
    const inViewport = () => {
      const row = scroll.querySelector(`[data-role="user"][data-turn-id="${CSS.escape(live.turnId)}"]`
        + `[data-item-id="${CSS.escape(entry.itemId)}"][data-delivery-state="awaiting-application"]`);
      return Boolean(row && liveContentIntersectsViewport(row, scroll));
    };
    if (!inViewport()) continue;
    inboxSteerPaints.add(key);
    if (inboxSteerPaints.size > 128) inboxSteerPaints.delete(inboxSteerPaints.values().next().value);
    const scheduled = commandTrace.afterPaint("ui-render", "opencode-steer-inbox-paint", started, entry.clientUserMessageId,
      { clientAssetRevision, documentInstanceId, runId: live.runId, turnId: live.turnId, nativeMessageId: entry.itemId,
        requestTraceId: commandTrace.objectId(snapshot) },
      () => ({ outcome: inViewport() ? "succeeded" : "cancelled" }),
      () => selectedTaskId === taskIdValue && document.documentElement.dataset.view === "chat",
      outcome => { if (outcome !== "succeeded") inboxSteerPaints.delete(key); });
    if (!scheduled) inboxSteerPaints.delete(key);
  }
}

function observeCompletionBoundary(taskIdValue, completion, durableMessages) {
  const { provider, threadId, turnId } = completion;
  const time = Date.parse(completion.time ?? "");
  if (!Number.isFinite(time)) return false;
  let boundaries = completionBoundariesByTask.get(taskIdValue) ?? [];
  const previous = boundaries.at(-1);
  if (previous?.provider !== provider || previous.threadId !== threadId) boundaries = [];
  if (boundaries.length) {
    if (previous.time > time) return false;
    if (previous.time === time) {
      if (previous.turnIds.includes(turnId)) return false;
      previous.turnIds = [...previous.turnIds, turnId].slice(-20);
      return true;
    }
  }
  // An exact latest final can follow already confirmed history at the same tick.
  // Keep just the identities, so page absorption cannot reverse the observed pair.
  const durableAtBoundary = durableMessages.filter((message) => (
    message.provider === provider && message.threadId === threadId && message.turnId
    && message.role === "agent" && message.kind !== "subagent"
    && Number.isFinite(message.historyOrder) && Date.parse(message.turnCompletedAt ?? "") === time
  )).sort((left, right) => left.historyOrder - right.historyOrder);
  const rank = durableAtBoundary.find((message) => message.turnId === turnId)?.historyOrder ?? Infinity;
  const priorTurnIds = durableAtBoundary.filter((message) => message.historyOrder < rank).map((message) => message.turnId);
  const turnIds = [...new Set([...priorTurnIds, turnId])].slice(-20);
  const tiedBoundaries = boundaries.filter((boundary) => boundary.turnIds.length > 1);
  completionBoundariesByTask.set(taskIdValue, [...tiedBoundaries, { provider, threadId, time, turnIds }].slice(-20));
  return turnIds.length > 1;
}

function exactSnapshotFinal(selected, incomingTurnId) {
  const final = selected?.latestFinal;
  if (!readMarker.finalIdentity(final)) return null;
  const provider = String(selected.provider ?? "").trim().toLowerCase();
  const threadId = String(selected.threadId ?? "").trim();
  const turnId = String(final.turnId).trim();
  const answerTurnId = String(selected.lastAnswerTurnId ?? "").trim();
  if (String(final.provider).trim().toLowerCase() !== provider || String(final.threadId).trim() !== threadId
    || turnId === String(incomingTurnId ?? "").trim()
    || (final.status !== "failed" && answerTurnId && answerTurnId !== turnId)) return null;
  return { provider, threadId, turnId, time: final.completedAt };
}

function rememberSnapshotCompletion(taskIdValue, selected, incomingTurnId = "") {
  const completion = snapshotCompletionCandidate(selected, incomingTurnId);
  // Compact snapshots still carry exact final identity. The body is needed only
  // when creating or refreshing an overlay, which remains a separate decision.
  const terminal = selected?.latestFinal == null ? completion : exactSnapshotFinal(selected, incomingTurnId);
  if (!completion && !terminal) return false;
  const durableMessages = historyByTask.get(taskIdValue) ?? [];
  const boundaryChanged = terminal ? observeCompletionBoundary(taskIdValue, terminal, durableMessages) : false;
  if (!completion) return boundaryChanged;
  const slot = completion.references?.length
    ? canonicalTerminalCitationSlot(durableMessages, completion, completion.answer, completion.revision) : -1;
  const needsReferences = slot >= 0 && !Array.isArray(durableMessages[slot].responseAnnotationReferences);
  if (!needsReferences && completedConversationTurnVisible(durableMessages, {
    provider: completion.provider,
    threadId: completion.threadId,
    turnId: completion.turnId,
    answer: completion.answer,
    requireAgent: true,
    failedTerminal: completion.status === "failed" ? { ...completion, terminalRevision: completion.revision } : null,
  })) return boundaryChanged;
  const overlays = completionOverlaysByTask.get(taskIdValue) ?? new ConversationInputMap();
  const existing = overlays.get(completion.turnId);
  const existingAgent = existing?.messages.findLast(message => message.role === "agent" && message.kind !== "subagent");
  const retainedHistory = completion.status === "failed" && !completion.answer
    ? durableMessages.findLast(message => message.role === "agent" && message.kind !== "subagent"
      && message.projectionState === "failed" && String(message.text ?? "").trim()
      && message.provider === completion.provider && message.threadId === completion.threadId
      && message.turnId === completion.turnId && Number(message.terminalRevision) <= completion.revision
      && Number(message.terminalRevision) >= (Number(existingAgent?.terminalRevision) || 0))
    : null;
  const replacement = snapshotCompletionReplacement(existing, retainedHistory
    ? { ...completion, answer: retainedHistory.text } : completion, {
    bindInitialRevision: Boolean(terminal && selected.latestFinal?.revision === 1
      && !selected.latestFinal.migrationGuard),
  });
  if (!replacement) return boundaryChanged;
  overlays.set(replacement.turnId, {
    answer: replacement.answer,
    citationCommandId: !completion.references && replacement.references?.length
      ? existing?.citationCommandId : null,
    messages: [...(existing?.messages ?? []).filter(message => message.role === "user"), {
      id: `${replacement.provider}:${replacement.threadId}:${replacement.turnId}:snapshot-final`,
      provider: replacement.provider,
      threadId: replacement.threadId,
      turnId: replacement.turnId,
      itemId: `${replacement.turnId}:agent:final`,
      role: "agent",
      operationKind: "user-turn",
      projectionAuthority: "terminal",
      projectionState: replacement.status ?? "completed",
      ...(replacement.status === "failed" ? { terminalFailureCode: replacement.terminalFailureCode,
        terminalFailureDetail: replacement.terminalFailureDetail } : {}),
      terminalRevision: replacement.revision || 1,
      ...(selected?.latestFinal?.migrationGuard
        ? { terminalRevisionMigrationGuard: String(selected.latestFinal.migrationGuard) }
        : {}),
      author: providerLabels[replacement.provider] ?? "Codex",
      phase: replacement.status === "failed" ? (retainedHistory?.phase || existingAgent?.phase || "commentary") : "final",
      text: replacement.answer,
      traceOnly: !replacement.answer,
      ...(replacement.references ? { responseAnnotationReferences: replacement.references } : {}),
      time: replacement.time,
      activities: Array.isArray(existingAgent?.activities) ? existingAgent.activities : [],
      activityCount: existingAgent?.activityCount,
      activityTimeline: existingAgent?.activityTimeline,
      activityGroups: Array.isArray(existingAgent?.activityGroups) ? existingAgent.activityGroups : [],
      turnStartedAt: existingAgent?.turnStartedAt ?? null,
      turnCompletedAt: replacement.time,
    }],
  });
  while (overlays.size > 20) overlays.delete(overlays.keys().next().value);
  completionOverlaysByTask.set(taskIdValue, overlays);
  return true;
}

function observeSnapshotCitationPaint(taskIdValue, selected, started, promotedCitation) {
  if (selectedTaskId !== taskIdValue || document.documentElement.dataset.view !== "chat") return;
  const turnId = String(promotedCitation?.turnId || selected?.lastAnswerTurnId || "");
  const overlay = completionOverlaysByTask.get(taskIdValue)?.get(turnId);
  const message = overlay?.messages.findLast(message => message.role === "agent" && message.kind !== "subagent");
  if (!message || message.provider !== selected.provider || message.threadId !== selected.threadId
    || (!promotedCitation && (Number(selected.lastAnswerRevision) || 1) !== message.terminalRevision)
    || (!promotedCitation && !message.responseAnnotationReferences?.length && !snapshotCitationReceipts.size)) return;
  const key = JSON.stringify([taskIdValue, message.provider, message.threadId, turnId, message.itemId, message.terminalRevision]);
  const previous = snapshotCitationReceipts.get(key);
  const sameAnswerTurn = selected.lastAnswerTurnId === turnId;
  const incomingCommandId = sameAnswerTurn ? selected.lastAnswerClientUserMessageId : null;
  const known = previous && (!incomingCommandId || previous.commandId === incomingCommandId) ? previous : null;
  const commandId = incomingCommandId || known?.commandId || promotedCitation?.commandId || overlay.citationCommandId;
  const references = sameAnswerTurn ? selected.lastAnswerReferences : undefined;
  const referenceCount = Array.isArray(references) ? references.length : undefined;
  if (!commandId || (!promotedCitation && !known && !message.responseAnnotationReferences?.length)
    || (known && known.referenceCount === referenceCount)) return;
  const receipt = { commandId, referenceCount };
  snapshotCitationReceipts.set(key, receipt);
  if (snapshotCitationReceipts.size > 128) snapshotCitationReceipts.delete(snapshotCitationReceipts.keys().next().value);
  const findBody = id => document.querySelector(`[data-chat-pane] [data-message-id="${CSS.escape(id)}"] > .msg-body`);
  observeTerminalCitationPaint(taskIdValue, { ...message, revision: message.terminalRevision },
    commandId, started, "snapshot-final", () => {
      const overlayBody = findBody(message.id);
      if (overlayBody) return overlayBody;
      // A same-revision history row may render this final under its canonical
      // DOM identity while the overlay still supplies omitted citation fields.
      const history = historyByTask.get(taskIdValue) ?? [];
      const slot = canonicalTerminalCitationSlot(history, message, overlay.answer, Number(message.terminalRevision));
      const final = history[slot];
      return final && overlayCitationItemMatches(final, message) ? findBody(final.id) : null;
    },
    citationInputCounts(references), () => snapshotCitationReceipts.get(key) === receipt
      && completionOverlaysByTask.get(taskIdValue)?.get(turnId)?.messages.includes(message));
}

function promotedLiveCitation(id, live, selected) {
  const commandId = liveUserMessagesByTask.get(id)?.clientUserMessageId;
  if (!live?.itemId || !live.turnId || !commandId || live.provider !== selected.provider
    || live.threadId !== selected.threadId || (!live.responseAnnotationReferences?.length
    && !matchesLiveCitation(liveCitationReceipts.get(id), live, commandId))) return null;
  return { turnId: live.turnId, commandId };
}

function promoteLiveCompletion(taskIdValue, selected, incomingTurnId = "") {
  const previous = liveCardsByTask.get(taskIdValue);
  const previousTurnId = String(previous?.turnId ?? "").trim();
  const transition = liveCompletionTransition(previous, selected, incomingTurnId);
  if (transition === "none") return null;
  if (transition === "discard") {
    liveCardsByTask.delete(taskIdValue);
    liveProbeByTask.delete(taskIdValue);
    liveUserMessagesByTask.delete(taskIdValue);
    completionOverlaysByTask.delete(taskIdValue);
    completionBoundariesByTask.delete(taskIdValue);
    return {};
  }
  const liveUsers = liveUserMessagesByTask.get(taskIdValue) ?? {};
  const agentMessage = completedLiveAgentMessage(previous, selected);
  if (!agentMessage) return null;
  const answer = agentMessage.text;
  const messages = mergeLiveUserMessages([], liveUsers);
  messages.push(agentMessage);
  const overlays = completionOverlaysByTask.get(taskIdValue) ?? new ConversationInputMap();
  const citation = promotedLiveCitation(taskIdValue, previous, selected);
  const liveFinalItemId = previous.finalItemCompleted && isFinalResponsePhase(previous.responsePhase)
    && String(previous.text ?? "").trim() === answer ? previous.itemId : null;
  overlays.set(previousTurnId, { answer, messages, liveFinalItemId, citationCommandId: citation?.commandId });
  while (overlays.size > 20) overlays.delete(overlays.keys().next().value);
  completionOverlaysByTask.set(taskIdValue, overlays);
  liveCardsByTask.delete(taskIdValue);
  return { citation };
}

function projectedActiveUserRun(taskIdValue, task) {
  const run = activeTaskRun(task);
  const preparingRun = run && !String(run.turnId ?? "").trim()
    && String(run.id ?? "").trim() && String(run.clientUserMessageId ?? "").trim();
  if (!run || !isUserRunningProjection(run)
    || (!preparingRun && !window.AgentHubStreamTabs.isExactActiveUserTurn(task))) return null;
  // Before turn binding, the durable original command can already be terminal.
  // Consume only its exact lane/client/run receipt, never another preparation.
  if (preparingRun && (lastSnapshot?.messageReceipts ?? []).some((receipt) => (
    exactSnapshotTaskId(receipt, lastSnapshot?.tasks) === taskIdValue
    && String(receipt?.clientUserMessageId ?? "").trim() === String(run.clientUserMessageId).trim()
    && String(receipt?.runId ?? "").trim() === String(run.id).trim()
    && ["completed", "failed", "cancelled"].includes(queueHistoryReceiptProjection(receipt).projectionState)
  ))) return null;
  // Canonical terminal history is absorbing for this exact provider/Thread/turn.
  // Reuse the history owner; a later raw active snapshot cannot revive that turn.
  return completedLiveTurnIdentity(historyByTask.get(taskIdValue) ?? [], {
    provider: task.provider, threadId: task.threadId, turnId: run.turnId,
    clientUserMessageIds: [run.clientUserMessageId],
  }) ? null : run;
}

function clearDurablyCompletedLiveCard(taskIdValue) {
  const liveCard = liveCardsByTask.get(taskIdValue);
  const liveUsers = liveUserMessagesByTask.get(taskIdValue) ?? {};
  const completedIdentity = completedLiveTurnIdentity(
    historyByTask.get(taskIdValue) ?? [],
    {
      provider: liveCard?.provider ?? liveUsers.provider,
      threadId: liveCard?.threadId ?? liveUsers.threadId,
      turnId: liveCard?.turnId,
      clientUserMessageIds: [
        liveUsers.clientUserMessageId,
        ...(Array.isArray(liveUsers.userMessages)
          ? liveUsers.userMessages.map((message) => message?.clientUserMessageId)
          : []),
      ],
    },
  );
  if (!completedIdentity) return false;
  if (taskIdValue === selectedTaskId) clearSelectedFinalPaint();
  liveCardsByTask.delete(taskIdValue);
  liveProbeByTask.delete(taskIdValue);
  liveUserMessagesByTask.delete(taskIdValue);
  agentHub.setLive(taskIdValue, null);
  const task = (lastSnapshot?.tasks ?? []).find((value) => taskId(
    value.provider, value.threadId, value.streamId,
  ) === taskIdValue);
  if (task && !projectedActiveUserRun(taskIdValue, task)) {
    const model = modelTask(task, lastSnapshot, selectedTaskId, selectedTaskId);
    agentHub.patchTask(taskIdValue, {
      running: model.running, status: model.status, statusLabel: model.statusLabel,
    });
  }
  return true;
}

function exactSelectedTaskParams() {
  return exactTaskParams(selectedTaskId);
}

function exactTaskParams(id) {
  const identity = taskIdentity(id);
  if (!identity) throw new Error("Сначала выберите задачу");
  return identity;
}

function queueBatchedMessageRender(taskIdValue, {
  preserveScroll = false,
  exactNavigation = null,
} = {}) {
  const id = String(taskIdValue ?? "").trim();
  if (!id || messageRenderBatchDepth <= 0) return false;
  const previous = batchedMessageRenders.get(id);
  batchedMessageRenders.set(id, {
    preserveScroll: Boolean(previous?.preserveScroll || preserveScroll),
    exactNavigation: exactNavigation ?? previous?.exactNavigation ?? null,
  });
  return true;
}

function renderTaskMessagesNow(taskIdValue, {
  preserveScroll = false,
  exactNavigation = null,
  stageForSelection = false,
} = {}) {
  return commandTrace.measure("ui-render", "message-projection", () => renderTaskMessagesContent(taskIdValue, {
    preserveScroll, exactNavigation, stageForSelection,
  }));
}

function answerTarget(messages, final) {
  return messages.findLast(message => message.provider === final.provider
  && message.threadId === final.threadId && message.turnId === final.turnId
  && message.role === "agent" && message.kind !== "subagent" && (!final.revision || Number(message.terminalRevision) === final.revision)
  && (message.projectionState === "failed" || message.semanticSlot === "final" || isFinalResponsePhase(message.phase)
    || (!message.phase && (!final.revision || ["completed", "failed", "cancelled"].includes(message.projectionState)))))
  ?? (!final.revision && messages.find(message => message.turnId === final.turnId
    && message.threadId === final.threadId && message.role === "user"));
}

function renderTaskMessagesContent(taskIdValue, { preserveScroll, exactNavigation, stageForSelection }) {
  const history = historyByTask.get(taskIdValue);
  if (history) preparedConversationInputs.delete(history);
  const pending = outgoingMessages(taskIdValue);
  const inputs = history ? conversationInputs(taskIdValue) : null;
  const deferred = inputs ? new Set(deferredClientUserMessageIds) : null;
  const messages = reconciledMessages(taskIdValue);
  if (exactNavigation?.turnTarget) {
    const final = exactNavigation.turnTarget;
    const retainedTurnCard = !final.revision && messages.some(message => Number.isSafeInteger(message.interruptedTranscriptIndex)
      && message.provider === final.provider && message.threadId === final.threadId && message.turnId === final.turnId);
    const target = retainedTurnCard ? null : answerTarget(messages, final);
    if (retainedTurnCard) agentHub.setMessagesForExactNavigation(taskIdValue, messages, { ...exactNavigation, retainedTurnCard });
    else if (target) agentHub.setMessagesForExactNavigation(taskIdValue, messages, { ...exactNavigation, itemId: target.itemId });
    else {
      agentHub.setMessagesPreservingScroll(taskIdValue, messages);
      if (selectedTaskId === taskIdValue) agentHub.pinChatToBottom();
    }
  } else if (exactNavigation) {
    agentHub.setMessagesForExactNavigation(taskIdValue, messages, exactNavigation);
  } else if (preserveScroll || stageForSelection) {
    agentHub.setMessagesPreservingScroll(taskIdValue, messages, { stageForSelection });
  } else agentHub.setMessages(taskIdValue, messages);
  // A dismissed refusal is shared through localStorage and can change outside
  // this document. Its storage still owns the visibility of the card.
  if (inputs && ![...pending.values()].some(rejectedCardStorageKey)) {
    preparedConversationInputs.set(history, { taskId: taskIdValue, inputs, deferred });
  }
  if (!stageForSelection) considerDisplayedFinal(taskIdValue);
  return messages;
}

function conversationInputs(id) {
  const pending = outgoingByTask.get(id);
  const overlays = completionOverlaysByTask.get(id);
  const probe = liveProbeByTask.get(id);
  return [
    liveUserMessagesByTask.get(id), probe?.provider, probe?.threadId, probe?.turnId, probe?.itemId,
    pending, pending?.revision, overlays, overlays?.revision,
    maintenanceEventsByTask.get(id), activeMaintenanceByTask.get(id),
    completionBoundariesByTask.get(id), focusedHistoryWindowByTask.get(id),
  ];
}

function reusePreparedConversation(id) {
  const prepared = preparedConversationInputs.get(historyByTask.get(id));
  if (prepared?.taskId !== id || batchedMessageRenders.has(id)) return false;
  if (prepared.deferred.size !== deferredClientUserMessageIds.size
    || [...prepared.deferred].some(clientId => !deferredClientUserMessageIds.has(clientId))) return false;
  return conversationInputs(id).every((input, index) => input === prepared.inputs[index]);
}

function renderTaskMessages(taskIdValue, options = {}) {
  if (queueBatchedMessageRender(taskIdValue, options)) return null;
  return renderTaskMessagesNow(taskIdValue, options);
}

function flushBatchedMessageRenders() {
  if (messageRenderBatchDepth > 0 || !batchedMessageRenders.size) return;
  const renders = [...batchedMessageRenders];
  batchedMessageRenders.clear();
  for (const [taskIdValue, options] of renders) renderTaskMessagesNow(taskIdValue, options);
}

function runBatchedMessageRenders(operation) {
  return agentHub.preserveChatSelection(() => {
    messageRenderBatchDepth += 1;
    try {
      return operation();
    } finally {
      messageRenderBatchDepth -= 1;
      flushBatchedMessageRenders();
    }
  });
}

function clearNonUserLiveProjection(taskIdValue) {
  const cardRemoved = liveCardsByTask.delete(taskIdValue);
  const probeRemoved = liveProbeByTask.delete(taskIdValue);
  const usersRemoved = liveUserMessagesByTask.delete(taskIdValue);
  if (cardRemoved || probeRemoved || usersRemoved) renderTaskMessages(taskIdValue);
}

function syncHistoryPagination(taskIdValue) {
  const page = historyPageByTask.get(taskIdValue);
  agentHub.setHistoryPagination(taskIdValue, {
    hasOlder: page?.nextBefore != null,
    loading: page?.loading === true || coldSelectionRead?.id === taskIdValue
      || (!page && visibleHistoryLoads.has(taskIdValue)),
    messageTotal: page?.messageTotal,
  });
}

function updateLiveMessage(taskIdValue, selected, inboxSteers = []) {
  // Only an explicitly classified user turn may own the live card. Internal or
  // unknown projections must also clear a previously cached card so stale
  // maintenance cannot keep later user input queued behind false activity.
  const started = commandTrace.now();
  const rawRun = activeTaskRun(selected);
  if (rawRun && !isUserRunningProjection({ ...rawRun, projectionState: "active" })) {
    const promoted = promoteLiveCompletion(taskIdValue, selected, rawRun.turnId);
    const snapshotCompletionRemembered = rememberSnapshotCompletion(taskIdValue, selected, rawRun.turnId);
    clearNonUserLiveProjection(taskIdValue);
    observeSnapshotCitationPaint(taskIdValue, selected, started, promoted?.citation);
    if (promoted || snapshotCompletionRemembered) {
      renderTaskMessages(taskIdValue);
    }
    return null;
  }
  const run = projectedActiveUserRun(taskIdValue, selected);
  const promoted = promoteLiveCompletion(taskIdValue, selected, run?.turnId);
  const snapshotCompletionRemembered = rememberSnapshotCompletion(taskIdValue, selected, run?.turnId);
  observeSnapshotCitationPaint(taskIdValue, selected, started, promoted?.citation);
  if (!run) {
    const staleLiveRemoved = liveCardsByTask.delete(taskIdValue);
    const removed = liveProbeByTask.delete(taskIdValue);
    const userRemoved = liveUserMessagesByTask.delete(taskIdValue);
    if (promoted || snapshotCompletionRemembered || staleLiveRemoved || removed || userRemoved) {
      renderTaskMessages(taskIdValue);
    }
    return null;
  }
  const runTiming = activeRunSubmissionTiming(run);
  const nextLiveUsers = {
    provider: selected.provider,
    threadId: selected.threadId,
    turnId: String(run.turnId ?? ""),
    userMessages: run.userMessages ?? [],
    prompt: run.prompt ?? "",
    promptAttachmentCaption: run.promptAttachmentCaption === true,
    promptAuthor: run.promptAuthor ?? "",
    promptOrigin: run.promptOrigin ?? null,
    clientUserMessageId: run.clientUserMessageId ?? "",
    submittedAt: runTiming.submittedAt,
    startedAt: runTiming.startedAt,
    time: runTiming.submittedAt,
    attachments: attachmentViews(run.attachments),
    inboxSteers,
  };
  const previousLiveUsers = liveUserMessagesByTask.get(taskIdValue);
  const liveUsersChanged = !sameProjectionData(previousLiveUsers, nextLiveUsers);
  if (liveUsersChanged) liveUserMessagesByTask.set(taskIdValue, nextLiveUsers);
  const response = String(run.response ?? "");
  if (run.turnId) {
    const nextProbe = {
      provider: selected.provider,
      threadId: selected.threadId,
      turnId: run.turnId,
      itemId: run.responseItemId,
      role: "agent",
    };
    const previousProbe = liveProbeByTask.get(taskIdValue);
    const probeChanged = !previousProbe
      || previousProbe.provider !== nextProbe.provider
      || previousProbe.threadId !== nextProbe.threadId
      || previousProbe.turnId !== nextProbe.turnId
      || previousProbe.itemId !== nextProbe.itemId;
    liveProbeByTask.set(taskIdValue, nextProbe);
    if (snapshotCompletionRemembered || probeChanged || liveUsersChanged) {
      renderTaskMessages(taskIdValue);
    }
  } else {
    const removed = liveProbeByTask.delete(taskIdValue);
    if (snapshotCompletionRemembered || removed || liveUsersChanged) renderTaskMessages(taskIdValue);
  }
  const previousLive = liveCardsByTask.get(taskIdValue);
  const reportedPhase = run.responsePhase ?? "";
  const references = Array.isArray(run.responseAnnotationReferences)
    ? window.AgentHubMessageView.normalizedResponseAnnotationReferences(run.responseAnnotationReferences) : null;
  // A thin snapshot may omit both phase and citation metadata for the exact
  // final already on screen. An explicit phase or any identity/body change
  // still decides independently of the previous live projection.
  const sameLiveFinal = isFinalResponsePhase(previousLive?.responsePhase)
    && (!reportedPhase || isFinalResponsePhase(reportedPhase)) && run.responseItemId
    && previousLive.itemId === run.responseItemId && previousLive.turnId === run.turnId
    && previousLive.provider === selected.provider && previousLive.threadId === selected.threadId
    && previousLive.text === response;
  const phase = reportedPhase || (sameLiveFinal ? previousLive.responsePhase : "");
  const liveCard = mergeLiveMaintenance({
    author: providerLabels[selected.provider] ?? "Codex",
    providerConnection: run.providerConnection ?? null,
    stage: window.AgentHubMessageProjection.userRunActivity(run).preparing
      ? "Подготовка хода…" : activeStageLabel(run.stage),
    reasoning: run.progress || "",
    text: response,
    attachments: attachmentViews(run.responseAttachments),
    activities: run.activities ?? [],
    activityCount: run.activityCount,
    activityTimeline: run.activityTimeline,
    activityGroups: run.activityGroups ?? [],
    responsePhase: phase,
    finalItemCompleted: run.responseFinalItemCompleted === true,
    responseAnnotationReferences: references ?? (sameLiveFinal ? previousLive.responseAnnotationReferences : []),
    threadId: selected.threadId,
    turnId: run.turnId,
    runId: boundedTraceIdentifier(run.id),
    itemId: run.responseItemId ?? null,
    provider: selected.provider,
    operationKind: String(run.operationKind ?? "unknown"),
    ...(run.operationKindMigrationGuard
      ? { operationKindMigrationGuard: String(run.operationKindMigrationGuard) }
      : {}),
    projectionAuthority: "live",
    projectionState: "active",
    time: run.lastActivityAt ?? run.startedAt ?? null,
    turnStartedAt: runTiming.startedAt,
    snapshotLastAnswerAt: selected.lastAnswerAt ?? null,
  }, maintenanceEventsByTask.get(taskIdValue) ?? []);
  liveCardsByTask.set(taskIdValue, liveCard);
  return liveCard;
}

function authorizationHeaders() {
  if (telegramInitData) return { Authorization: `tma ${telegramInitData}` };
  // Trusted devices authenticate with the HttpOnly session cookie the Hub set at
  // /api/device/session, so no credential passes through page JavaScript.
  return {};
}

function historyNeedsCatchUp(taskIdValue) {
  const deadline = Number(historyCatchUpDeadlines.get(taskIdValue)) || 0;
  if (!deadline) return false;
  if (deadline > Date.now()) return true;
  historyCatchUpDeadlines.delete(taskIdValue);
  historyCatchUpTurnIds.delete(taskIdValue);
  return false;
}

function updateHistoryCatchUp(taskIdValue, history, task) {
  const deadline = nextHistoryCatchUpDeadline({
    sourceFresh: history?.sourceFresh,
    containsLatestAnswer: historyContainsLatestAnswer(history, task, {
      expectedTurnId: historyCatchUpTurnIds.get(taskIdValue),
    }),
    currentDeadline: historyCatchUpDeadlines.get(taskIdValue),
    timeoutMs: HISTORY_CATCH_UP_TIMEOUT_MS,
  });
  if (deadline == null) {
    historyCatchUpDeadlines.delete(taskIdValue);
    historyCatchUpTurnIds.delete(taskIdValue);
    return;
  }
  historyCatchUpDeadlines.set(taskIdValue, deadline);
}

function scheduleHistoryAttachmentSettle(taskIdValue) {
  const id = String(taskIdValue ?? "").trim();
  if (!id) return;
  historyAttachmentSettleDeadlines.set(id, Date.now() + HISTORY_ATTACHMENT_SETTLE_TIMEOUT_MS);
}

function historyAttachmentsNeedSettling(taskIdValue) {
  const now = Date.now();
  for (const [id, deadline] of historyAttachmentSettleDeadlines) {
    if (Number(deadline) <= now) historyAttachmentSettleDeadlines.delete(id);
  }
  return Number(historyAttachmentSettleDeadlines.get(taskIdValue)) > now;
}

function bridgeCallOnce(action, params = {}) {
  const id = `bridge-${Date.now()}-${++bridgeSequence}`;
  const bridgeParams = params.clientTiming
    ? {
        ...params,
        clientTiming: {
          ...params.clientTiming,
          transportStartedAtMs: Date.now(),
          transportStartedMonotonicMs: performance.now(),
          transport: "vscode-ipc",
        },
      }
    : params;
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pendingBridgeCalls.delete(id);
      const error = new Error("Agent Hub в VS Code не ответил вовремя");
      error.name = "TimeoutError";
      error.code = "AGENT_HUB_CONTROL_TIMEOUT";
      reject(markConnectionFailure(error));
    }, LONG_CONTROL_ACTIONS.has(action)
      ? LONG_CONTROL_TIMEOUT_MS
      : action === "send-message"
        ? VSCODE_MESSAGE_CONTROL_TIMEOUT_MS
        : DEFAULT_CONTROL_TIMEOUT_MS);
    pendingBridgeCalls.set(id, { resolve, reject, timer });
    vscode.postMessage({ type: "agenthub:control", id, action, params: bridgeParams });
  });
}

function bridgeCall(action, params = {}) {
  if (!vscode) return null;
  return retryConnectionFailure(
    () => bridgeCallOnce(action, params),
    {
      delaysMs: action === "send-message" ? VSCODE_MESSAGE_RETRY_DELAYS_MS : [],
      wait: (delayMs) => new Promise((resolve) => window.setTimeout(resolve, delayMs)),
    },
  );
}

async function hubFetch(input, init, retrySession = true, traceId) {
  const pathname = typeof input === "string" ? input.split("?")[0] : "";
  if (pathname.startsWith("/api/command-trace/")) return hubFetchResponse(input, init, retrySession);
  const route = ["journal", "attachment", "control", "snapshot", "startup", "workspace", "usage", "rate-limit"]
    .find((name) => pathname.startsWith(`/api/${name}`)) || "other";
  return commandTrace.http(`http-${route}`, () => hubFetchResponse(input, init, retrySession, traceId),
    typeof traceId === "object" ? traceId.traceRequestId || traceId.traceUploadId : traceId);
}

async function hubFetchResponse(input, init, retrySession = true, traceId) {
  try {
    const measured = (action, operation) => {
      if (traceId?.traceUploadId) {
        return commandTrace.upload(action, operation, { uploadId: traceId.traceUploadId,
          uploadAttemptId: traceId.traceAttemptId,
          httpRequestId: traceId.traceHttpRequestId,
          messageRequestId: traceId.traceRequestId, chunkIndex: traceId.traceChunkIndex });
      }
      if (traceId?.exactTracePage && action !== "transport") {
        return commandTrace.measure("ui-control", `http-history-device-${action}`, operation, traceId.traceRequestId);
      }
      if (traceId?.traceBoardMove) {
        const stage = action === "transport" ? "headers" : action;
        return commandTrace.measure("ui-control", `http-board-move-${stage}`, operation, traceId.traceRequestId,
          response => response && ({ metadata: { statusCode: response.status } }),
          { httpRequestId: traceId.wireRequestId });
      }
      return operation();
    };
    // Refreshing the session re-issues the HttpOnly cookie that the request below
    // carries automatically as a same-origin request.
    init?.signal?.throwIfAborted?.();
    const ensureSession = async (phase, force) => {
      const started = traceId?.onSession ? performance.now() : 0;
      try {
        await measured(phase, () => window.AgentHubBrowserDevice?.ensureSession?.(force));
      } finally {
        traceId?.onSession?.(performance.now() - started);
      }
    };
    await ensureSession("session", false);
    init?.signal?.throwIfAborted?.();
    traceId?.onFetch?.();
    const request = measured("transport", () => fetch(input, init));
    traceId?.onDispatch?.();
    const response = await request;
    if (response.status !== 401 || !retrySession || !window.AgentHubBrowserDevice?.ensureSession) {
      return response;
    }
    await ensureSession("session-refresh", true);
    return hubFetchResponse(input, init, false, traceId);
  } catch (error) {
    throw markConnectionFailure(error);
  }
}

function controlTimeoutError(timeoutMs) {
  const error = new Error(`Agent Hub не подтвердил команду за ${Math.ceil(timeoutMs / 1_000)} с.`);
  error.name = "TimeoutError";
  error.code = "AGENT_HUB_CONTROL_TIMEOUT";
  return markConnectionFailure(error);
}

async function hubFetchWithin(input, init, timeoutMs, traceId, { retrySession = true, deadline } = {}) {
  const controller = new AbortController();
  const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  const effectiveTimeoutMs = Math.max(1, Number(timeoutMs) || 1);
  const remainingMs = deadline === undefined ? effectiveTimeoutMs : deadline - performance.now();
  if (remainingMs <= 0) throw controlTimeoutError(effectiveTimeoutMs);
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, remainingMs);
  try {
    return await hubFetch(input, { ...init, signal }, retrySession, traceId);
  } catch (error) {
    if (!timedOut) throw error;
    throw controlTimeoutError(effectiveTimeoutMs);
  } finally {
    window.clearTimeout(timer);
  }
}

window.addEventListener("message", (event) => {
  const nativeHost = vscode && event.origin?.startsWith("vscode-webview://")
    && event.origin === window.location.origin;
  if (event.origin === "null"
    || (event.source && event.source !== window && event.source !== window.parent && !nativeHost)) return;
  const message = event.data;
  if (message?.type === "agenthub:runtime-published") {
    reloadForPublishedRuntime();
    return;
  }
  if (message?.type !== "agenthub:control-result") return;
  const pending = pendingBridgeCalls.get(String(message.id ?? ""));
  if (!pending) return;
  pendingBridgeCalls.delete(String(message.id));
  window.clearTimeout(pending.timer);
  if (message.ok) pending.resolve(message.result);
  else {
    const error = new Error(String(message.error ?? "Команда Agent Hub завершилась с ошибкой"));
    pending.reject(looksLikeConnectionFailure(error)
      ? markConnectionFailure(error)
      : markCommandRejected(error));
  }
});

function readRemoteResultResponse(commandId, init, traceId) {
  return hubFetch(`/api/control/result?id=${encodeURIComponent(commandId)}&waitMs=${REMOTE_WAIT_MS}`, {
    headers: authorizationHeaders(), cache: "no-store", ...init,
  }, true, traceId);
}

async function waitRemoteResult(commandId, timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS) {
  await localSessionReady;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await readRemoteResultResponse(commandId);
    const payload = await response.json().catch(() => ({}));
    if (response.status === 202 || payload.pending) {
      await new Promise((resolve) => window.setTimeout(resolve, REMOTE_RESULT_FALLBACK_POLL_MS));
      continue;
    }
    if (!response.ok || payload.ok === false) {
      throw markCommandRejected(
        new Error(String(payload.error ?? `Agent Hub: HTTP ${response.status}`)),
      );
    }
    return payload.result;
  }
  throw markConnectionFailure(
    new Error("Локальный Agent Hub не ответил. Команда сохранена в Mini App."),
  );
}

async function acknowledgeLocalControl(commandId) {
  const response = await hubFetch("/api/control/ack", {
    method: "POST",
    headers: {
      ...authorizationHeaders(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ commandId }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) {
    throw markCommandRejected(
      new Error(String(payload.error ?? `Agent Hub: HTTP ${response.status}`)),
    );
  }
}

function observeQueuedRemoteMessage(commandId, params) {
  const releaseOptimisticQueue = (stateName) => {
    const clientUserMessageId = String(params?.clientUserMessageId ?? "").trim();
    if (!clientUserMessageId) return "";
    optimisticDeferredClientUserMessageIds.delete(clientUserMessageId);
    deferredClientUserMessageIds.delete(clientUserMessageId);
    const resolvedTaskId = updateOutgoing("", clientUserMessageId, {
      remoteQueued: false,
      remoteCommandId: commandId,
      ...deliveryPatch(stateName),
    });
    if (resolvedTaskId) {
      renderTaskQueue(resolvedTaskId);
      renderTaskMessages(resolvedTaskId);
    }
    return resolvedTaskId;
  };
  void window.AgentHubMessageSendTransaction.observeRemote({
    wait: () => waitRemoteResult(commandId, LONG_CONTROL_TIMEOUT_MS),
    receive: (result) => {
      const clientUserMessageId = String(params?.clientUserMessageId ?? "").trim();
      if (clientUserMessageId) {
        const projection = queueHistoryReceiptProjection(result);
        if (!projection.ownsDeferredQueue) {
          optimisticDeferredClientUserMessageIds.delete(clientUserMessageId);
          deferredClientUserMessageIds.delete(clientUserMessageId);
        }
        const resolvedTaskId = updateOutgoing("", clientUserMessageId, {
          threadId: result?.threadId ?? params?.threadId ?? "",
          turnId: result?.turnId ?? "",
          itemId: result?.itemId ?? clientUserMessageId,
          projectionAuthority: "canonical",
          projectionState: projection.projectionState,
          ...(projection.submittedAt ? {
            submittedAt: projection.submittedAt,
            time: projection.submittedAt,
          } : {}),
          ...(projection.startedAt ? { startedAt: projection.startedAt } : {}),
          remoteQueued: false,
          remoteCommandId: commandId,
          providerAccepted: projection.providerAccepted,
          ...deliveryPatch(projection.deliveryState ?? "rejected", projection),
        });
        if (resolvedTaskId) renderTaskMessages(resolvedTaskId);
      }
      if (result?.snapshot) applySnapshot(result.snapshot);
      else void refresh({ afterSend: result?.accepted === true || result?.deferred === true });
    },
    reject: (error) => {
      releaseOptimisticQueue("rejected");
      agentHub.toast(String(error?.message ?? clientCopy("client.notice.messageRejected", "Сообщение отклонено локальным Agent Hub")));
    },
    unconfirm: () => {
      releaseOptimisticQueue("unconfirmed");
      agentHub.toast(clientCopy("client.notice.messageUnconfirmed", "Hub не подтвердил приём сообщения. Статус будет уточнён по snapshot."));
    },
    refresh: () => { void refresh(); },
    definitelyRejected: messageSendDefinitelyRejected,
    report: (error) => console.error("Agent Hub queued message reconciliation failed", error),
  });
}

async function readSnapshot(params = {}, signal) {
  await localSessionReady;
  signal?.throwIfAborted();
  const query = snapshotQuery(params);
  const traceId = params.clientTraceId;
  const wireRequestId = traceId ? crypto.randomUUID() : "";
  if (wireRequestId) query.set("clientHttpRequestId", wireRequestId);
  const response = await hubFetch(`/api/snapshot?${query}`, {
    headers: authorizationHeaders(),
    cache: "no-store",
    signal,
  }, true, params.clientTraceId);
  const payload = await (wireRequestId
    ? readTracedHttpJson(response, traceId, wireRequestId, "snapshot")
    : response.json()).catch(() => ({}));
  signal?.throwIfAborted();
  if (!response.ok) {
    throw new Error(String(payload.error ?? `Agent Hub: HTTP ${response.status}`));
  }
  return payload;
}

function snapshotQuery(params = {}) {
  const query = new URLSearchParams({
    clientTraceId: String(params?.clientTraceId ?? ""),
    knownVersion: String(params?.knownVersion ?? ""),
    compactSnapshot: params?.compactSnapshot === true ? "1" : "0",
    snapshotProtocol: String(params?.snapshotProtocol ?? 3),
    readyAnswerSummary: params?.readyAnswerSummary === true ? "1" : "0",
    includeQuestionAnswers: "1",
    conversationsVersion: String(params?.conversationsVersion ?? ""),
    workspacesVersion: String(params?.workspacesVersion ?? ""),
    boardTasksVersion: String(params?.boardTasksVersion ?? ""),
    messageReceiptsVersion: String(params?.messageReceiptsVersion ?? ""),
    messagePinsVersion: String(params?.messagePinsVersion ?? ""),
    waitMs: String(REMOTE_WAIT_MS),
  });
  for (const key of params.knownQuestionAnswers ?? []) query.append("knownQuestionAnswer", key);
  return query;
}

async function probeSnapshotTransport() {
  await localSessionReady;
  const query = snapshotQuery(window.AgentHubSnapshotTransport.requestParams(lastSnapshot));
  const response = await hubFetch(`/api/snapshot?${query}`, {
    method: "HEAD",
    headers: authorizationHeaders(),
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`Agent Hub: HTTP ${response.status}`);
  }
}

async function probeVscodeRuntimeHealth() {
  const probe = window.__agentHubIpcRuntimeHealth;
  if (typeof probe !== "function") throw new Error("Agent Hub: IPC health недоступен");
  const response = await probe();
  if (!response.ok) {
    throw new Error(`Agent Hub: HTTP ${response.status}`);
  }
}

async function prepareSnapshotTransport() {
  if (snapshotTransportPrepared) return;
  snapshotTransportPrepared = true;
  await localSessionReady;
  await window.AgentHubBrowserDevice?.ensureSession?.();
  if (vscode) await window.__agentHubDirectTransport?.available?.();
}

function readMarkerHttpAttempt(params) {
  const httpRequestId = commandTrace.newId();
  const pathname = `/api/control?readTrace=${encodeURIComponent(httpRequestId)}`;
  const resource = commandTrace.watchResource?.(new URL(pathname, location.href).href);
  const started = performance.now();
  let fetchCount = 0;
  let fetchInvokedAtMs;
  let sessionWaitMs = 0;
  return {
    pathname,
    traceRequestId: params.clientTraceId,
    onSession(duration) {
      sessionWaitMs += duration;
    },
    onFetch() {
      fetchCount += 1;
      fetchInvokedAtMs = Date.now();
    },
    finish(outcome, statusCode) {
      const observedResource = resource?.();
      const entry = fetchCount === 1 ? observedResource : null;
      commandTrace.record("ui-control", "read-marker-http", performance.now() - started, params.clientTraceId, {
        ...readMarkerMetadata(params.streamId, params.final),
        httpRequestId, fetchCount, fetchInvokedAtMs, sessionWaitMs, statusCode,
        ...(entry?.requestStart > 0 && entry.requestStart >= entry.fetchStart
          ? { fetchToRequestMs: entry.requestStart - entry.fetchStart } : {}),
        ...(entry?.responseStart > 0 && entry.responseStart >= entry.requestStart && entry.requestStart > 0
          ? { requestToHeadersMs: entry.responseStart - entry.requestStart } : {}),
        ...(entry?.nextHopProtocol ? { httpProtocol: entry.nextHopProtocol } : {}),
      }, Date.now(), outcome);
    },
  };
}

function matchesHttpResource(resource, surface, requestId) {
  return resource?.serverTiming?.some(metric => metric.name === `hub-${surface}` && metric.description === requestId);
}

function recordHttpResource(response, traceId, requestId, surface, observed, metadata = {}, outcome) {
  try {
    if (surface !== "history" && new URL(response.url).origin !== window.location.origin) return;
    const matchesRequest = resource => matchesHttpResource(resource, surface, requestId);
    const entry = matchesRequest(observed) ? observed
      : performance.getEntriesByName?.(response.url, "resource")?.findLast(matchesRequest);
    if (entry?.requestStart > 0 && entry.responseEnd >= entry.responseStart && entry.responseStart >= entry.requestStart) {
      commandTrace.record("ui-control", `http-${surface}-resource`, entry.duration, traceId, {
        httpRequestId: requestId,
        browserBeforeRequestMs: entry.requestStart - entry.startTime,
        browserRequestToHeadersMs: entry.responseStart - entry.requestStart,
        browserBodyTransferMs: entry.responseEnd - entry.responseStart,
        encodedBodyBytes: entry.encodedBodySize,
        decodedBodyBytes: entry.decodedBodySize,
        ...(metadata.fetchCount === 1
          ? { browserRequestStartedAtMs: Math.round(performance.timeOrigin + entry.requestStart) } : {}),
        ...metadata,
      }, Date.now(), outcome);
      return true;
    }
  } catch { /* Browser telemetry cannot change command delivery. */ }
  return false;
}

async function readTracedHttpJson(response, traceId, requestId, surface, { recordResource = true } = {}) {
  try {
    return await commandTrace.measure("ui-control", `http-${surface}-json`, () => response.json(), traceId);
  } finally {
    if (recordResource) recordHttpResource(response, traceId, requestId, surface);
  }
}

async function readMeasuredHttpResponse(response, traceId, requestId, surface, { recordResource = true } = {}) {
  const metadata = surface === "board-move" || surface === "control"
    ? { httpRequestId: requestId, statusCode: response.status } : undefined;
  const measure = (action, operation) => commandTrace.measure("ui-control", action, operation, traceId, undefined, metadata);
  try {
    const text = await measure(`http-${surface}-body`, () => response.text());
    return measure(`http-${surface}-json-parse`, () => JSON.parse(text));
  } finally {
    if (recordResource) recordHttpResource(response, traceId, requestId, surface);
  }
}

async function traceBoardMoveUnauthorized(response, traceId, requestId, deadline) {
  const metadata = { httpRequestId: requestId, statusCode: response.status };
  const measure = (action, operation, describeResult) => commandTrace.measure(
    "ui-control", action, operation, traceId, describeResult, metadata,
  );
  const body = await measure("http-board-move-body", async () => {
    const reader = response.body?.getReader();
    if (!reader) return { text: "" };
    const stopReading = () => { void reader.cancel().catch(() => {}); };
    let remainingBytes = BOARD_MOVE_401_TRACE_MAX_BYTES;
    let reachedEnd = false;
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      stopReading();
    }, Math.min(BOARD_MOVE_401_TRACE_TIMEOUT_MS, Math.max(0, deadline - performance.now())));
    try {
      const decoder = new TextDecoder();
      let text = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (timedOut) return { decision: "body-timeout" };
        if (done) {
          reachedEnd = true;
          return { text: text + decoder.decode() };
        }
        remainingBytes -= value.byteLength;
        if (remainingBytes < 0) return { decision: "body-limit" };
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      window.clearTimeout(timer);
      if (!reachedEnd && !timedOut) stopReading();
      reader.releaseLock();
    }
  }, result => result.decision ? { outcome: "cancelled", metadata: { decision: result.decision } } : undefined);
  if (body.text) measure("http-board-move-json-parse", () => JSON.parse(body.text));
}

function addressedHttpAttempt(traceRequestId, wireRequestId, { surface, query, trigger, exactTracePage = false }) {
  // Keep the observation addressable even when the shared resource timing buffer is full.
  const pathname = query ? `/api/control?${query}=${encodeURIComponent(wireRequestId)}` : "/api/control";
  const takeResource = commandTrace.watchResource?.(new URL(pathname, location.href).href,
    entry => matchesHttpResource(entry, surface, wireRequestId));
  const started = performance.now();
  let fetchCount = 0;
  let fetchInvokedAtMs;
  return {
    pathname, traceRequestId, wireRequestId, exactTracePage, traceBoardMove: trigger === "board-task-move",
    onFetch() {
      fetchCount += 1;
      fetchInvokedAtMs = Date.now();
    },
    finish(response, outcome) {
      try {
        const observed = takeResource?.();
        const metadata = { httpRequestId: wireRequestId, trigger, fetchCount, fetchInvokedAtMs,
          ...(response ? { statusCode: response.status } : {}) };
        if (response && recordHttpResource(response, traceRequestId, wireRequestId,
          surface, observed, metadata, outcome)) return;
        commandTrace.record("ui-control", `http-${surface}-resource`, performance.now() - started,
          traceRequestId, { ...metadata, decision: "resource-unavailable" }, Date.now(), outcome);
      } catch { /* Browser telemetry cannot change command delivery. */ }
    },
  };
}

async function httpControl(action, params = {}, signal, { previewAccess, onDispatch } = {}) {
  if (action === "snapshot" && params.view !== "ready-answers-page" && !params.messageReceiptIds?.length
      && !(params.knownQuestionAnswers?.length > 8)) {
    return readSnapshot(params, signal);
  }
  const historyTraceId = action === "task-history" ? params.clientTraceId : "";
  const exactTracePage = Boolean(historyTraceId && params.tracePage?.groupId);
  const exactActivityDetail = Boolean(historyTraceId && params.activityPage?.activityId);
  const boardMove = action === "board-task-move";
  const addressedTurn = action === "open-turn" || action === "workspace-message-open";
  const interactiveTrigger = boardMove || addressedTurn ? action
    : action === "select-task" ? "stream-selection"
    : action === "cancel-run" ? "stop-run"
    : ["move-stream", "rename-stream", "rename-workspace"].includes(action) ? action
    : action === "deferred-input" ? "deferred-input"
    : action === "send-message" ? "send-message"
    : ["save-provider-model-default", "provider-model-default-outcome"].includes(action) ? action
    : action === "usage-history" && params.includeComparisonLimits === true ? "usage-comparison"
    : ["usage-history", "rate-limit-history"].includes(action) ? action
    : action === "opencode-credentials" ? "opencode-account" : "";
  const interactiveTraceId = interactiveTrigger ? params.clientTraceId : "";
  if (exactTracePage || exactActivityDetail) {
    await commandTrace.measure("ui-control", "http-history-local-session", () => localSessionReady, historyTraceId);
  } else if (interactiveTraceId) {
    await commandTrace.measure("ui-control", "http-interactive-local-session", () => localSessionReady,
      interactiveTraceId, undefined, boardMove ? boardMoveTrace : undefined);
  } else {
    await localSessionReady;
  }
  const commandId = previewAccess?.commandId
    ?? (action === "submit-bug-report" && params.reportId ? params.reportId
      : ["recover-git-guard", "repository-git-guards"].includes(action) && params.clientTraceId
        ? params.clientTraceId : crypto.randomUUID());
  const tracedControl = Boolean(interactiveTrigger)
    || ["send-message", "runtime-health", "snapshot", "open-turn", "workspace-message-open", "board-task-read"].includes(action);
  const controlTraceId = tracedControl ? params.clientTraceId : "";
  const timeoutMs = LONG_CONTROL_ACTIONS.has(action) ? LONG_CONTROL_TIMEOUT_MS : DEFAULT_CONTROL_TIMEOUT_MS;
  const refreshDeviceSession = Symbol();
  const sendAttempt = async (mayRefreshSession, deadline) => {
    signal?.throwIfAborted();
    const wireRequestId = tracedControl || historyTraceId ? crypto.randomUUID() : "";
    const requestParams = params.clientTiming
      ? {
          ...params,
          clientTiming: {
            ...params.clientTiming,
            transportStartedAtMs: Date.now(),
            transportStartedMonotonicMs: performance.now(),
            transport: "direct-http",
          },
        }
      : params;
    const attempt = action === "mark-task-read" ? readMarkerHttpAttempt(params) : null;
    const addressedAttempt = exactTracePage
      ? addressedHttpAttempt(historyTraceId, wireRequestId,
        { surface: "history", query: "historyTrace", trigger: "exact-quote", exactTracePage: true })
      : exactActivityDetail ? addressedHttpAttempt(historyTraceId, wireRequestId,
        { surface: "history", query: "historyTrace", trigger: "tool-detail" })
      : interactiveTraceId ? addressedHttpAttempt(interactiveTraceId, wireRequestId,
        { surface: "control", query: addressedTurn ? null : "controlTrace", trigger: interactiveTrigger }) : null;
    const trace = attempt ?? addressedAttempt ?? params.clientTraceId;
    const transportTrace = onDispatch
      ? { ...(typeof trace === "object" ? trace : { traceRequestId: trace }), onDispatch }
      : trace;
    let outcome = "failed";
    let response;
    let readingDiscardedBody = false;
    try {
      response = await hubFetchWithin(transportTrace?.pathname ?? "/api/control", {
        method: "POST",
        headers: {
          ...authorizationHeaders(),
          "Content-Type": "application/json",
        },
        signal,
        body: JSON.stringify({ action, params: requestParams, commandId,
          ...(wireRequestId ? { clientHttpRequestId: wireRequestId } : {}) }),
      }, timeoutMs, transportTrace, { retrySession: !boardMove, deadline });
      signal?.throwIfAborted();
      if (boardMove && mayRefreshSession && response.status === 401 && window.AgentHubBrowserDevice?.ensureSession) {
        // Authentication can retry as soon as the headers arrive. Diagnostics
        // own the discarded body independently and cannot delay the retry.
        readingDiscardedBody = true;
        void traceBoardMoveUnauthorized(response, controlTraceId, wireRequestId, deadline)
          .catch(() => {}).finally(() => addressedAttempt?.finish(response, "failed"));
        return refreshDeviceSession;
      }
      const readBody = () => {
        const options = { recordResource: !addressedAttempt };
        if (historyTraceId) return readMeasuredHttpResponse(response, historyTraceId, wireRequestId, "history", options);
        if (boardMove && controlTraceId) return readMeasuredHttpResponse(response, controlTraceId, wireRequestId, "board-move", options);
        if (addressedTurn && controlTraceId) return readMeasuredHttpResponse(response, controlTraceId, wireRequestId, "control", options);
        if (controlTraceId) return readTracedHttpJson(response, controlTraceId, wireRequestId, "control", options);
        return response.json();
      };
      const result = await readBody().catch(error => {
        if (boardMove && response.ok) throw error;
        return {};
      });
      signal?.throwIfAborted();
      if (!response.ok || result?.ok === false) throw httpControlError(response.status, result);
      if (boardMove && (!result?.result || typeof result.result !== "object" || Array.isArray(result.result))) {
        throw new Error("Сервер не подтвердил перенос задачи.");
      }
      outcome = "succeeded";
      return result;
    } finally {
      attempt?.finish(outcome, response?.status);
      if (!readingDiscardedBody) addressedAttempt?.finish(response, outcome);
    }
  };
  const payload = await retryConnectionFailure(async () => {
    const deadline = boardMove ? performance.now() + timeoutMs : undefined;
    const result = await sendAttempt(true, deadline);
    if (result !== refreshDeviceSession) return result;
    await commandTrace.measure("ui-control", "http-board-move-session-refresh", () => (
      window.AgentHubBrowserDevice.ensureSession(true)
    ), controlTraceId);
    return sendAttempt(false, deadline);
  }, {
    delaysMs: HTTP_CONTROL_RETRY_DELAYS_MS,
    wait: (delayMs) => new Promise((resolve) => window.setTimeout(resolve, delayMs)),
    shouldRetry: (error) => !HTTP_CONTROL_NO_GATEWAY_RETRY.has(action) && !signal?.aborted
      && String(error?.code ?? "") === "AGENT_HUB_HTTP_GATEWAY",
  });
  if (commandId && payload.receiptId === commandId) {
    void acknowledgeLocalControl(commandId).catch((error) => {
      console.warn(`Agent Hub control acknowledgement failed: ${error.message}`);
    });
  }
  if (payload.pending && payload.id && action === "send-message") {
    observeQueuedRemoteMessage(payload.id, params);
    return {
      deferred: true,
      queued: true,
      remoteQueued: true,
      remoteCommandId: payload.id,
      threadId: params.threadId,
      clientUserMessageId: params.clientUserMessageId,
      message: "Сообщение принято Worker и поставлено в очередь доставки.",
    };
  }
  return payload.pending && payload.id
    ? (previewAccess?.readPending ?? waitRemoteResult)(
        payload.id,
        LONG_CONTROL_ACTIONS.has(action) ? LONG_CONTROL_TIMEOUT_MS : DEFAULT_CONTROL_TIMEOUT_MS,
      )
    : payload.result;
}

function clientTraceSurface() {
  if (vscode) return "vscode-webview";
  if (telegramMode) return "telegram-mini-app";
  if (window.AgentHubAndroid) return "android";
  return "browser";
}

function reportClientCommandAck(commandId, clientTiming, outcome, metadata) {
  commandTrace.ack(commandId, clientTiming, outcome, metadata);
}

commandTrace.bindReporter(async (batch) => {
  const response = await hubFetchWithin("/api/command-trace/client-events", {
    method: "POST",
    headers: {
      ...authorizationHeaders(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(batch),
    keepalive: true,
  }, 5_000);
  // The status is sufficient; release the body so completed keepalive batches
  // do not retain the document's in-flight request budget.
  await response.body?.cancel();
  if (!response.ok) throw new Error("Client trace batch rejected");
});

async function waitTaskOperationResult(admission, params) {
  let receipt = admission;
  const original = admission.taskOperation;
  while (!receipt.taskOperation.terminal && receipt.taskOperation.status !== "unknown"
      && receipt.taskOperation.cancellation?.phase !== "stopped") {
    try {
      const value = await control("board-task-read", { id: original.taskId ?? params.id,
        operationRequestId: original.requestId, argumentsHash: original.argumentsHash,
        clientTraceId: original.requestId });
      receipt = value.operation;
      if (!receipt?.taskOperation || receipt.taskOperation.requestId !== original.requestId
          || receipt.taskOperation.argumentsHash !== original.argumentsHash) throw new Error("Ответ относится к другой операции задачи");
      if (receipt.taskOperation.terminal || receipt.taskOperation.status === "unknown"
          || receipt.taskOperation.cancellation?.phase === "stopped") break;
      if (!receipt.taskOperation.active) throw new Error(`Операция ${original.requestId} сохранена; требуется проверка её исходного исполнения`);
    } catch (error) {
      if (!isConnectionFailure(error) && !looksLikeConnectionFailure(error)) throw error;
      // Read retries keep the exact admitted operation. They never repeat its
      // mutation or impose a total deadline on valid long-running Git work.
    }
    await new Promise(resolve => window.setTimeout(resolve, REMOTE_RESULT_FALLBACK_POLL_MS));
  }
  const operation = receipt.taskOperation;
  commandTrace.record("ui-control", "task-operation-result", operation.elapsedMs, original.requestId,
    { action: original.toolName, render: operation.status });
  if (operation.status !== "succeeded") throw Object.assign(new Error(
    operation.cancellation?.phase === "stopped" ? "Операция прервана. Незавершённая работа сохранена."
      : operation.error || `Операция ${original.requestId} требует восстановления исходного результата`), { taskOperation: operation });
  let lifecycleResult = receipt.result;
  if (lifecycleResult?.confirmationRequired && lifecycleResult.archivePreview && lifecycleResult.previewOmitted) {
    lifecycleResult = await window.AgentHubTaskCleanupConfirmation.readArchivePreview(lifecycleResult, async (archivePreviewPage) => {
      const value = await control("board-task-read", { id: operation.taskId,
        operationRequestId: operation.requestId, argumentsHash: operation.argumentsHash, archivePreviewPage });
      return value.archivePreviewPage;
    });
  }
  return { ...await control("snapshot"), lifecycleResult };
}

async function control(action, params = {}, { signal, onDispatch } = {}) {
  if (action === "snapshot" && params.view !== "ready-answers-page") {
    // Resolve the exact unresolved projections even after their receipt ages
    // out of the recent window. The canonical ledger owns their outcome.
    // A one-off action readback needs a self-contained snapshot. It can use
    // the same compact wire representation as the poll without a delta baseline.
    params = { ...window.AgentHubSnapshotTransport.requestParams(null), ...params, messageReceiptIds: [...new Set([
      ...(params.messageReceiptIds ?? []),
      ...[...outgoingByTask.values()].flatMap(messages => [...messages.values()]
        .filter(message => message.providerAccepted !== true
          && !["completed", "failed", "cancelled"].includes(message.projectionState))
        .map(message => message.clientUserMessageId).filter(Boolean)),
    ])] };
    const known = cachedLiveAnswerKeys();
    if (known.length) params.knownQuestionAnswers = known;
  }
  const snapshotBaseline = currentSnapshotBaseline();
  const commandId = params.clientTraceId
    || (action !== "deferred-input" && params.clientUserMessageId)
    || commandTrace.currentId() || commandTrace.newId();
  const taskOperationId = ["board-task-create", "board-task-update", "board-task-status", "board-task-complete", "board-task-remove", "board-task-rebase"].includes(action)
    ? params.operationId || commandTrace.newId() : null;
  const started = performance.now();
  const traceMetadata = action === "board-task-move" ? boardMoveTrace : undefined;
  const wantsAnswers = ["snapshot", "task-history", "open-task", "open-turn", "workspace-message-open"].includes(action);
  const tracedParams = { ...params, ...(wantsAnswers ? { includeQuestionAnswers: true } : {}), ...(taskOperationId ? { operationId: taskOperationId } : {}), clientTraceId: commandId, clientTiming: params.clientTiming ?? {
    submittedAtMs: Date.now(), submittedMonotonicMs: started,
    controlStartedAtMs: Date.now(), controlStartedMonotonicMs: started,
    surface: clientTraceSurface(),
  } };
  return commandTrace.measure("ui-control", action, async () => {
    let transportAcknowledged = false;
    try {
      let result;
      try { result = await controlTransport(action, tracedParams, signal, onDispatch); }
      catch (error) {
        if (!taskOperationId || (!isConnectionFailure(error) && !looksLikeConnectionFailure(error))) throw error;
        // The first admission reply may be lost. The client already chose the
        // original identity; read it without guessing its hash or replaying work.
        let read;
        for (;;) {
          try {
            read = await control("board-task-read", { id: params.id, operationRequestId: taskOperationId,
              clientTraceId: taskOperationId });
            break;
          } catch (readError) {
            if (!isConnectionFailure(readError) && !looksLikeConnectionFailure(readError)) throw readError;
            await new Promise(resolve => window.setTimeout(resolve, REMOTE_RESULT_FALLBACK_POLL_MS));
          }
        }
        if (read.operation?.lookup?.status === "not_found") {
          throw new Error(`Квитанция операции ${taskOperationId} не найдена. Её исход не подтверждён; запрос не повторён.`);
        }
        if (read.operation?.taskOperation?.requestId !== taskOperationId) throw error;
        result = read.operation;
      }
      if (result?.admission?.status === "not_admitted") {
        throw Object.assign(new Error(`Не удалось принять запрос: хранилище занято. Проверь исходную операцию ${result.admission.requestId} перед повтором.`),
          { admission: result.admission });
      }
      reportClientCommandAck(commandId, tracedParams.clientTiming, "succeeded", traceMetadata);
      transportAcknowledged = true;
      if (result?.taskOperation) {
        commandTrace.record("ui-control", "task-operation-admitted", performance.now() - started,
          result.taskOperation.requestId, { action, render: result.taskOperation.status });
        result = await waitTaskOperationResult(result, params);
      }
      if (wantsAnswers) {
        const page = action === "task-history" ? result : result?.history;
        for (const entry of page?.questionAnswers ?? []) rememberAnswer(entry, entry.answer);
      }
      return bindSnapshotBaseline(commandTrace.associate(result, commandId), snapshotBaseline);
    } catch (error) {
      if (!transportAcknowledged) reportClientCommandAck(commandId, tracedParams.clientTiming, "failed", traceMetadata);
      throw error;
    }
  }, commandId, undefined, traceMetadata);
}

async function controlTransport(action, params = {}, signal, onDispatch) {
  // VS Code uploads audio over Desktop IPC. Admission shares that authenticated origin.
  const directTransport = action === "voice-dictation-start" ? null : window.__agentHubDirectTransport;
  let directAvailable = false;
  if (vscode && directTransport) {
    if (typeof directTransport.ready === "function") {
      directAvailable = directTransport.ready() === true;
      if (!directAvailable) directTransport.warmup?.();
    } else {
      directAvailable = await directTransport.available();
    }
  }
  signal?.throwIfAborted?.();
  const bridged = directAvailable ? null : bridgeCall(action, params);
  if (bridged) {
    onDispatch?.();
    return bridged;
  }
  if (vscode && action === "send-message") {
    return window.AgentHubMessageSendTransaction.firstSuccessfulWithDelayedFallback({
      primary: () => httpControl(action, params),
      fallback: () => bridgeCall(action, params),
      delayMs: VSCODE_DIRECT_SEND_HEDGE_DELAY_MS,
    });
  }
  return httpControl(action, params, signal, { onDispatch });
}

window.AgentHubVoiceControl = Object.freeze({
  request(action, params, signal) {
    if (action !== "voice-dictation-chunk" || params.streaming !== true || params.index === 0) {
      return control(action, { ...params, clientTraceId: params.id }, { signal });
    }
    const started = performance.now();
    return controlTransport(action, params, signal).catch(error => {
      commandTrace.record("ui-control", action, performance.now() - started, params.id, {}, Date.now(), "failed");
      throw error;
    });
  },
  openInBrowser: ({ id, language, ticket, streaming }) => bridgeCall("voice-dictation-window",
    { recordingId: id, language, ticket, streaming }),
  async initializeLanguage(signal) {
    const snapshot = await control("update-setting", { name: "voiceInputLanguage", value: "en-US", initialize: true }, { signal });
    applySnapshot(snapshot);
    if (!snapshot?.settings?.voiceInputLanguage) {
      throw new Error(clientCopy("chat.inputs.voiceLanguageUnconfirmed", "Hub не подтвердил язык диктовки."));
    }
    return snapshot.setting?.changed === true && snapshot.settings.voiceInputLanguage === "en-US";
  },
  async saveLanguage(value, signal) {
    const snapshot = await control("update-setting", { name: "voiceInputLanguage", value }, { signal });
    applySnapshot(snapshot);
    if (snapshot?.settings?.voiceInputLanguage !== value) {
      throw new Error(clientCopy("chat.inputs.voiceLanguageSaveUnconfirmed", "Hub не подтвердил сохранение языка диктовки."));
    }
  },
});

window.AgentHubWebDiagnostics?.bindReporter?.((event) => control("report-diagnostic", event));

const readyAnswerPages = new Map();

function loadReadyAnswersPage({ provider, threadId, streamId }, after, since) {
  return control("snapshot", { view: "ready-answers-page", provider, threadId, streamId, after, since });
}

function readyQueueEntry(final) {
  return readMarker.finalIdentity(final) && !readMarker.cursorCovers(final,
    confirmedReadCursorByThread.get(readMarker.threadIdentity(final))) ? final : null;
}

function readyQueuePage(task) {
  if (!task?.readyAnswerQueue) return null;
  const id = taskId(task.provider, task.threadId, task.streamId);
  const { version, first, count } = task.readyAnswerQueue;
  const page = readyAnswerPages.get(id);
  if (page?.version === version) return page;
  return { version, answers: first ? [first] : [], next: count > 1 ? first : null };
}

function unreadAnswerQueue(task) {
  const answers = readyQueuePage(task)?.answers ?? task?.readyAnswers;
  if (!Array.isArray(answers)) return null;
  const receipt = confirmedReadCursorByThread.get(readMarker.threadIdentity(task.latestFinal));
  return answers.filter(answer => readMarker.finalIdentity(answer)
    && answer.threadId === task.threadId && answer.provider === task.provider && !readMarker.cursorCovers(answer, receipt));
}

function readyFinal(task, queue = unreadAnswerQueue(task)) {
  if (task?.readyAnswerQueue) {
    return readyQueueEntry(task.readyAnswerQueue.direct) ?? readyQueueEntry(task.readyAnswerQueue.tail) ?? task.latestFinal;
  }
  if (queue) return queue.findLast(answer => !answer.interstreamOnly) ?? queue.at(-1) ?? task.latestFinal;
  const priority = task?.priorityFinal;
  return priority && !readMarker.cursorCovers(priority,
    confirmedReadCursorByThread.get(readMarker.threadIdentity(priority))) ? priority : task?.latestFinal;
}

function priorityOnOpen(task) {
  if (!task?.unread) return null;
  const id = taskId(task.provider, task.threadId, task.streamId);
  if (agentHub.savedChatPosition(id)) return null;
  const queue = unreadAnswerQueue(task);
  return queue ? queue[0] : task.priorityFinal && readyFinal(task) === task.priorityFinal ? task.priorityFinal : null;
}

function loadPriorityTurn(identity, final) {
  return loadAddressedTurn({ ...identity, turnId: final.turnId, answerRevision: final.revision,
    turnThreadId: final.threadId, taskThreadId: final.threadId, limit: 20 });
}

function snapshotServerSelectedId(snapshot) {
  const selected = (snapshot?.tasks ?? []).find((task) => task.selected);
  return selected ? taskId(selected.provider, selected.threadId, selected.streamId) : "";
}

function projectedTaskApprovals(snapshot, task, serverSelected) {
  return window.AgentHubApprovalForm.approvalsForTask(snapshot.pendingApprovals, task, { serverSelected })
    .filter((approval) => !answeredAsyncQuestions.has(approval.id));
}

function resultHistoryRevisionsByStream(tasks) {
  const revisionsByStream = new Map();
  for (const task of tasks ?? []) {
    const id = taskId(task.provider, task.threadId, task.streamId);
    if (!revisionsByStream.has(id)) revisionsByStream.set(id, []);
    revisionsByStream.get(id).push(JSON.stringify([
      task.provider, task.threadId, readMarker.finalIdentity(task.latestFinal),
      task.lastAnswerAt, task.projectRoot, task.sessionCwd, task.chatResultRevision,
    ]));
  }
  for (const revisions of revisionsByStream.values()) revisions.sort();
  return revisionsByStream;
}

function modelTask(task, snapshot, effectiveSelectedId, serverSelectedId, resultHistoryRevisions) {
  const id = taskId(task.provider, task.threadId, task.streamId);
  const streamId = String(task.streamId ?? "").trim()
    || `legacy:${String(task.provider ?? "").trim()}:${String(task.threadId ?? "").trim()}`;
  const answerAt = Date.parse(task.lastAnswerAt ?? "") || 0;
  const activeRun = projectedActiveUserRun(id, task);
  const activity = window.AgentHubMessageProjection.userRunActivity(activeRun);
  const running = activity.running;
  const unknown = activity.unknown || task.activityUnknown === true;
  const queue = unreadAnswerQueue(task);
  const localView = acknowledgedFinalByTask.get(id);
  const locallyViewed = localView?.locallyViewed === true
    && localView.identity === readMarker.finalIdentity(task.latestFinal);
  const unread = task.readyAnswerQueue ? Boolean(readyQueueEntry(task.readyAnswerQueue.tail))
    : queue ? queue.length > 0 : task.unread === true && !locallyViewed && !readMarker.cursorCovers(
    task.latestFinal, confirmedReadCursorByThread.get(readMarker.threadIdentity(task.latestFinal)),
  );
  const serverSelected = id === serverSelectedId;
  const executionOwner = task.run?.executionOwner ?? task.executionOwner ?? "";
  const runtimeTitle = task.run?.runtime ?? task.runtime ?? "";
  const { workspace, stream: catalogStream } = window.AgentHubStreamTabs.resolveTaskHierarchy(
    task,
    snapshot.workspaces,
  );
  return {
    id,
    title: task.displayTitle || task.title || "Без названия",
    displayTitle: task.displayTitle || task.title || "Без названия",
    threadTitle: task.threadTitle || task.title || "Без названия",
    workspaceId: catalogStream ? workspace.id : task.workspaceId ?? workspace?.id ?? null,
    workspaceName: catalogStream ? workspace.name : task.workspaceName ?? workspace?.name ?? null,
    workspaceKind: catalogStream ? workspace.kind : task.workspaceKind ?? workspace?.kind ?? null,
    streamId,
    streamName: catalogStream ? catalogStream.name ?? null : task.streamName ?? null,
    streamDisplayName: catalogStream ? catalogStream.displayName ?? "" : task.streamDisplayName ?? "",
    streamOrdinal: Number(catalogStream?.ordinal ?? task.streamOrdinal) || 1,
    threadPosition: Number(task.threadPosition) || 1,
    threadId: task.threadId,
    provider: task.provider,
    projectRoot: task.projectRoot ?? null,
    sessionCwd: task.sessionCwd ?? null,
    agentLabel: providerLabels[task.provider] ?? "Codex",
    modelLabel: window.AgentHubStreamTabs.streamModelLabel(task, catalogStream, snapshot.settings)
      || (serverSelected ? snapshot.selected?.model : ""),
    runtimeLabel: runtimeShortLabels[executionOwner] ?? (runtimeTitle ? "EXT" : ""),
    runtimeTitle,
    project: task.projectName || "",
    canStop: activity.canStop,
    activeSteerAvailable: task.run?.activeSteerAvailable === true,
    preparing: activity.preparing === true,
    activityUnknown: unknown,
    status: running ? "running" : unknown ? "unknown" : unread ? "ready" : "idle",
    statusLabel: running ? "Выполняется" : unknown ? "Состояние уточняется"
      : activity.preparing ? "Подготовка хода" : unread ? "Ответ готов" : "",
    lastActivity: task.orderingActivityAtMs
      ? new Date(task.orderingActivityAtMs).toISOString()
      : task.lastAnswerAt,
    lastAnswer: task.lastAnswer ?? null,
    startedAt: running ? activeRunSubmissionTiming(task.run).startedAt : null,
    unread,
    interstreamRun: task.run?.interstreamOnly === true,
    openQuestion: projectedTaskApprovals(snapshot, task, serverSelected)
      .some(approval => approval.questions?.length && approval.state !== "dispatching"),
    running,
    providerAccepted: running && Boolean(activeRun?.turnId)
      && activeRun.providerStart?.turnId === activeRun.turnId
      && ["accepted-awaiting-first-event", "observed"].includes(activeRun.providerStart.state),
    selected: id === effectiveSelectedId,
    maintenance: task.maintenance ?? null,
    context: task.run?.context ?? task.context ?? null,
    providerStart: task.run?.providerStart ?? null,
    providerTurnTelemetry: task.providerTurnTelemetry ?? null,
    latestFinal: task.latestFinal ?? null,
    resultHistoryVersion: JSON.stringify([
      snapshotServerKey(serverIdentity(snapshot)), resultHistoryRevisions,
      (catalogStream?.threads ?? []).map(thread => [thread.provider, thread.id, thread.detachedAtMs]),
    ]),
    readyFinal: readyFinal(task, queue) ?? null,
    readyAnswers: queue,
    readyAnswerPage: unread && readyQueuePage(task)?.next ? task.readyAnswerQueue.version : null,
    readyAnswerTail: readyQueueEntry(task.readyAnswerQueue?.tail),
    readyAnswerFailure: task.readyAnswerQueue ? Boolean(readyQueueEntry(task.readyAnswerQueue.failed)) : undefined,
    streamSettings: { ...(catalogStream?.settings ?? {}) },
    workspaceSettings: { ...(workspace?.settings ?? {}) },
    streamDeveloperRules: catalogStream?.developerRules ?? null,
    workspaceDeveloperRules: workspace?.developerRules ?? null,
  };
}

function emptyStreamModels(snapshot, effectiveSelectedId) {
  const realStreamIds = new Set((snapshot.tasks ?? []).map((task) => String(task.streamId ?? "").trim()));
  const defaults = snapshot.settings ?? {};
  const projects = defaults.projects ?? [];
  const modelsByProvider = defaults.modelOptionsByProvider ?? {};
  const drafts = [];
  for (const workspace of snapshot.workspaces ?? []) {
    for (const stream of workspace.streams ?? []) {
      if ((stream.threads ?? []).length || realStreamIds.has(String(stream.id))) continue;
      const settings = {
        provider: stream.settings?.provider ?? defaults.provider ?? "codex",
        model: stream.settings?.model ?? defaults.model ?? "",
        reasoning: stream.settings?.reasoning ?? defaults.reasoning ?? "",
        mode: stream.settings?.mode ?? defaults.mode ?? "",
        project: stream.settings?.project
          ?? projects.find((project) => project.selected)?.path
          ?? projects[0]?.path
          ?? "",
        workingDirectory: String(stream.settings?.workingDirectory ?? "").trim(),
        autoApprove: typeof stream.settings?.autoApprove === "boolean"
          ? stream.settings.autoApprove
          : defaults.approvalMode === "auto",
      };
      const efforts = defaults.reasoningOptionsByProvider?.[settings.provider] ?? [];
      if (!efforts.some((option) => option.value === settings.reasoning)) {
        settings.reasoning = efforts[0]?.value ?? settings.reasoning;
      }
      const model = (modelsByProvider[settings.provider] ?? [])
        .find((option) => option.value === settings.model);
      drafts.push({
        id: String(stream.id),
        title: workspace.name || "Без названия",
        displayTitle: workspace.name || "Без названия",
        threadTitle: "Thread будет создан при отправке",
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        workspaceKind: workspace.kind,
        streamId: stream.id,
        streamName: stream.name,
        streamDisplayName: stream.displayName,
        streamOrdinal: stream.ordinal,
        threadPosition: 0,
        threadId: null,
        provider: settings.provider,
        agentLabel: providerLabels[settings.provider] ?? "Codex",
        modelLabel: model?.label ?? settings.model,
        project: projects.find((project) => project.path === settings.project)?.name ?? "",
        status: "draft",
        statusLabel: "Настройка",
        lastActivity: stream.updatedAtMs ? new Date(stream.updatedAtMs).toISOString() : null,
        unread: false,
        running: false,
        selected: String(stream.id) === effectiveSelectedId,
        draftStream: true,
        streamSettings: settings,
        workspaceSettings: { ...(workspace.settings ?? {}) },
        streamDeveloperRules: stream.developerRules ?? null,
        workspaceDeveloperRules: workspace.developerRules ?? null,
      });
    }
  }
  return drafts;
}

function snapshotTaskStableId(task) {
  const streamId = String(task?.streamId ?? "").trim();
  if (streamId) return streamId;
  return `${String(task?.provider ?? "")}:${String(task?.threadId ?? "")}`;
}

function snapshotWorkspaceForSelection(snapshot, selectionId) {
  const id = String(selectionId ?? "").trim();
  if (!id) return null;
  const task = (snapshot?.tasks ?? []).find((candidate) => snapshotTaskStableId(candidate) === id);
  if (task) {
    const taskWorkspaceId = String(task.workspaceId ?? "").trim();
    if (taskWorkspaceId) {
      return (snapshot?.workspaces ?? [])
        .find((workspace) => String(workspace?.id ?? "").trim() === taskWorkspaceId) ?? null;
    }
  }
  return (snapshot?.workspaces ?? []).find((workspace) => (
    (workspace?.streams ?? []).some((stream) => String(stream?.id ?? "").trim() === id)
  )) ?? null;
}

function snapshotFallbackSelectionId(previousSnapshot, snapshot, previousSelectionId) {
  const previousWorkspace = snapshotWorkspaceForSelection(previousSnapshot, previousSelectionId);
  const workspaceId = String(previousWorkspace?.id ?? "").trim();
  if (!workspaceId) return "";
  const nextWorkspace = (snapshot?.workspaces ?? [])
    .find((workspace) => String(workspace?.id ?? "").trim() === workspaceId);
  const availableStreamIds = (nextWorkspace?.streams ?? [])
    .map((stream) => String(stream?.id ?? "").trim())
    .filter(Boolean);
  if (!availableStreamIds.length) return "";
  const previousStreamIds = (previousWorkspace?.streams ?? [])
    .map((stream) => String(stream?.id ?? "").trim())
    .filter(Boolean);
  const previousIndex = previousStreamIds.indexOf(String(previousSelectionId ?? "").trim());
  return availableStreamIds[Math.min(Math.max(0, previousIndex), availableStreamIds.length - 1)] ?? "";
}

function contextPercent(value) {
  if (value === null || value === undefined || value === "") return null;
  const percent = Number(value);
  return Number.isFinite(percent) ? Math.round(Math.max(0, Math.min(100, percent))) : null;
}

function storedMaintenancePercent(event, position) {
  const match = /(\?|\d+)%>(\?|\d+)%/u.exec(String(event?.text ?? ""));
  const percent = match?.[position] === "?" ? null : contextPercent(match?.[position]);
  return position === 2 && percent === 0 ? null : percent;
}

function taskDisplayTitle(task) {
  const displayTitle = String(task?.displayTitle ?? "").trim();
  if (displayTitle) return displayTitle;
  const workspaceName = String(task?.workspaceName ?? "").trim();
  const streamName = String(task?.streamName ?? "").trim()
    || (String(task?.streamId ?? "").trim() ? "Stream 1" : "");
  if (workspaceName && streamName) return `${workspaceName} - ${streamName}`;
  if (workspaceName) return workspaceName;
  if (streamName) return streamName;
  return String(task?.title ?? "").trim() || "Без названия";
}

function rotationMaintenanceActive(task) {
  return ["manual-rotation", "automatic-rotation"].includes(
    String(task?.maintenance?.reason ?? ""),
  );
}

function activeMaintenanceMessage(task) {
  const stableTaskId = taskId(task.provider, task.threadId, task.streamId);
  if (["automatic-post-turn", "automatic-post-turn-rotation"].includes(task.maintenance?.reason)
    && ["preparing", "starting"].includes(task.maintenance?.phase)) {
    const id = `maintenance:preparation:${task.maintenance.reservationId ?? stableTaskId}:active`;
    return {
      id, itemId: id, provider: task.provider, threadId: task.threadId,
      role: "system", kind: "maintenance", operationKind: "maintenance",
      text: task.maintenance.phase === "starting" ? "Запуск обслуживания контекста…" : "Подготовка обслуживания контекста…",
      time: task.maintenance.startedAt ?? null,
    };
  }
  if (rotationMaintenanceActive(task)) {
    return {
      id: `maintenance:rotation:${stableTaskId}:active`,
      provider: task.provider,
      threadId: task.threadId,
      itemId: `maintenance:rotation:${stableTaskId}:active`,
      role: "system",
      kind: "maintenance",
      operationKind: "maintenance",
      text: "Ротация контекста…",
      time: task.maintenance?.startedAt ?? null,
    };
  }
  const compaction = task.context?.compaction;
  const compactionId = String(compaction?.operationId ?? compaction?.id ?? "");
  if (!compactionId) return null;
  const status = String(compaction.status ?? "");
  const measurementStatus = String(compaction.measurementStatus ?? "");
  let text = "";
  if (status === "running") {
    text = compaction.dedicatedProviderTurn === true && !String(compaction.turnId ?? "").trim()
      ? "Запуск обслуживания контекста…"
      : compaction.origin === "automatic"
      ? "Автосвёртка контекста…"
      : "Свёртка контекста…";
  } else if (status === "completed" && (
    measurementStatus === "running"
    || (!measurementStatus && task.context?.usagePending)
  )) {
    text = "Замер контекста…";
  }
  if (!text) return null;
  return {
    id: `maintenance:compaction:${compactionId}:active`,
    provider: task.provider,
    threadId: task.threadId,
    turnId: compaction.turnId ?? null,
    itemId: `maintenance:compaction:${compactionId}:active`,
    role: "system",
    kind: "maintenance",
    operationKind: status === "completed" ? "measurement" : "compaction",
    text,
    time: status === "completed"
      ? compaction.completedAt ?? compaction.startedAt ?? null
      : compaction.startedAt ?? null,
  };
}

function syncActiveMaintenanceMessages(tasks) {
  const changed = new Set();
  const currentTaskIds = new Set();
  for (const task of tasks ?? []) {
    const stableTaskId = taskId(task.provider, task.threadId, task.streamId);
    currentTaskIds.add(stableTaskId);
    const previous = activeMaintenanceByTask.get(stableTaskId) ?? null;
    const next = activeMaintenanceMessage(task);
    if (JSON.stringify(previous) === JSON.stringify(next)) continue;
    if (next) activeMaintenanceByTask.set(stableTaskId, next);
    else activeMaintenanceByTask.delete(stableTaskId);
    changed.add(stableTaskId);
  }
  for (const stableTaskId of activeMaintenanceByTask.keys()) {
    if (currentTaskIds.has(stableTaskId)) continue;
    activeMaintenanceByTask.delete(stableTaskId);
    changed.add(stableTaskId);
  }
  return changed;
}

function reconcileContextCompactions(tasks) {
  return (tasks ?? []).map(task => {
    const incoming = task.context?.compaction;
    const id = String(incoming?.operationId ?? incoming?.id ?? "");
    if (!id) return task;
    const observed = observedContextCompactions.get(id);
    const sameBinding = observed?.provider === task.provider && observed?.threadId === task.threadId;
    const previous = sameBinding ? observed.compaction : null;
    const stableTaskId = taskId(task.provider, task.threadId, task.streamId);
    const persisted = (maintenanceEventsByTask.get(stableTaskId) ?? []).find(event => (
      event.id === `maintenance:compaction:${id}` && event.provider === task.provider
      && event.threadId === task.threadId && event.maintenanceType === "compaction"
    ));
    const terminal = value => ["completed", "failed"].includes(value);
    const priorRevision = Number(previous?.revision) || 0;
    const incomingRevision = Number(incoming.revision) || 0;
    let compaction = incoming;
    if (previous && ((priorRevision > 0 && incomingRevision < priorRevision)
      || (terminal(previous.status) && (incoming.status === "running"
        || (priorRevision > 0 && incoming.status !== previous.status))))) {
      compaction = previous;
    } else if (persisted && terminal(persisted.maintenanceStatus)
      && (incoming.status === "running" || (Number(persisted.revision) > incomingRevision))) {
      compaction = { ...incoming, status: persisted.maintenanceStatus,
        revision: persisted.revision, completedAt: persisted.time };
    }
    return compaction === incoming ? task : { ...task, context: { ...task.context, compaction } };
  });
}

function observeContextCompactions(tasks, { notify = true } = {}) {
  const changed = new Set();
  for (const task of tasks ?? []) {
    const context = task.context;
    const compaction = context?.compaction;
    const compactionId = String(compaction?.operationId ?? compaction?.id ?? "");
    if (!compactionId) continue;
    // The later rotation is projected from this same durable operation below.
    // Do not replace it with its earlier compaction on every snapshot.
    if (compaction.status === "completed" && compaction.rotated === true) continue;
    const stableTaskId = taskId(task.provider, task.threadId, task.streamId);
    const eventId = `maintenance:compaction:${compactionId}`;
    const existingEvent = (maintenanceEventsByTask.get(stableTaskId) ?? [])
      .find((event) => event.id === eventId);
    const previous = observedContextCompactions.get(compactionId) ?? {};
    const previousStatus = previous.status;
    const status = String(compaction.status ?? "");
    const measurementStatus = String(compaction.measurementStatus ?? "");
    const rotationIncomplete = status === "completed" && task.streamId
      && ["failed", "unknown"].includes(compaction.rotationStatus);
    const beforePercent = contextPercent(compaction.beforePercent)
      ?? previous.beforePercent
      ?? contextPercent(existingEvent?.beforePercent)
      ?? storedMaintenancePercent(existingEvent, 1)
      ?? (status === "running" ? contextPercent(context?.percent) : null);
    const afterPercent = measurementStatus === "completed"
      ? contextPercent(compaction.afterPercent)
      : null;
    const estimated = compaction.measurementKind === "estimated";
    const requested = requestedContextCompactions.has(compactionId);
    const eventAtMs = Date.parse(String(compaction.completedAt ?? compaction.startedAt ?? "")) || 0;
    const recent = eventAtMs > 0 && Date.now() - eventAtMs < 90_000;
    const providerStarted = status === "running" && Boolean(String(compaction.turnId ?? "").trim());
    if (notify && providerStarted
      && !previous.started
      && compaction.origin === "automatic"
      && recent) {
      const title = taskDisplayTitle(task);
      agentHub.toast(clientCopy("client.notice.compactionStarted", `Началась автосвёртка контекста · ${title}`, { task: title }));
    } else if (status === "completed" && previousStatus !== "completed") {
      requestedContextCompactions.delete(compactionId);
    } else if (status === "timeout" && previousStatus !== "timeout") {
      if (requested || (compaction.origin === "automatic" && recent)) {
        const title = taskDisplayTitle(task);
        agentHub.toast(clientCopy("client.notice.compactionUnconfirmed", `Не удалось подтвердить завершение свёртки контекста · ${title}`, { task: title }));
      }
      requestedContextCompactions.delete(compactionId);
    }
    if (["failed", "timeout", "unknown"].includes(status)) {
      const automatic = compaction.origin === "automatic";
      const unknown = status !== "failed";
      if (rememberMaintenanceEvent(stableTaskId, {
        id: eventId,
        operationId: compactionId,
        revision: compaction.revision ?? null,
        provider: task.provider,
        threadId: task.threadId,
        itemId: eventId,
        turnId: compaction.turnId ?? null,
        beforePercent,
        afterPercent: null,
        maintenanceType: "compaction",
        maintenanceStatus: unknown ? "unknown" : "failed",
        text: unknown
          ? "Статус свёртки неизвестен"
          : automatic
            ? "Автосвёртка контекста не завершилась"
            : "Свёртка контекста не завершилась",
        time: existingEvent?.time ?? compaction.completedAt ?? new Date().toISOString(),
      })) changed.add(stableTaskId);
    }
    const measurementPending = measurementStatus === "running"
      || (!measurementStatus && context?.usagePending);
    if (status === "completed" && !measurementPending) {
      if (previous.measurementStatus !== measurementStatus) {
        const trace = window.AgentHubCommandTrace;
        trace?.afterPaint?.("context-estimate-paint", "compaction", trace.now(), compactionId, {
          threadId: task.threadId, turnId: compaction.turnId ?? null,
          hasEstimate: afterPercent !== null,
        });
      }
      const afterKnown = afterPercent !== null;
      const measurementKnown = beforePercent !== null && afterKnown;
      const maintenanceLabel = afterKnown
        ? "Свёртка завершена успешно"
        : "Свёртка завершена";
      const afterLabel = estimated ? `≈${afterPercent}%` : `${afterPercent}%`;
      const maintenanceDetail = measurementKnown
        ? `${beforePercent}% → ${afterLabel}${estimated ? " · Предварительная оценка провайдера после свёртки" : ""}`
        : afterKnown ? `${afterLabel}${estimated ? " · Предварительная оценка провайдера после свёртки" : ""}`
        : beforePercent !== null
          ? `${beforePercent}% → оценка после недоступна`
          : "Оценка контекста недоступна";
      const text = measurementKnown
        ? estimated
          ? `Свёртка контекста · ${beforePercent}% → ${afterLabel}`
          : `Свёртка завершена успешно ${beforePercent}%>${afterLabel}`
        : afterKnown ? `Свёртка контекста · ${afterLabel}`
          : beforePercent !== null
            ? `Свёртка завершена; до ${beforePercent}%, оценка после недоступна`
            : "Свёртка завершена; оценка контекста недоступна";
      if (rememberMaintenanceEvent(stableTaskId, {
        id: eventId,
        operationId: compactionId,
        revision: compaction.revision ?? null,
        provider: task.provider,
        threadId: task.threadId,
        itemId: eventId,
        turnId: compaction.turnId ?? null,
        maintenanceType: "compaction",
        maintenanceStatus: "completed",
        maintenanceLabel,
        maintenanceDetail,
        measurementKind: compaction.measurementKind ?? null,
        beforePercent,
        afterPercent,
        text,
        time: existingEvent?.time ?? compaction.completedAt ?? new Date().toISOString(),
      })) changed.add(stableTaskId);
    }
    if (rotationIncomplete) {
      const rotationId = `maintenance:rotation:${task.streamId}:${task.provider}:${task.threadId}:${compactionId}`;
      const detail = String(compaction.rotationMessage ?? "Новый Thread не подтвердил готовность");
      if (rememberMaintenanceEvent(stableTaskId, {
        id: rotationId, itemId: rotationId, provider: task.provider, threadId: task.threadId,
        streamId: task.streamId, sourceThreadId: task.threadId,
        operationId: compactionId, placement: "after-source-turn",
        maintenanceType: "rotation", maintenanceStatus: compaction.rotationStatus,
        maintenanceLabel: "Ротация не завершена", maintenanceDetail: detail,
        text: `Ротация не завершена. Исходный Thread сохранён. ${detail}`,
        time: compaction.completedAt ?? null,
      })) changed.add(stableTaskId);
    }
    observedContextCompactions.delete(compactionId);
    observedContextCompactions.set(compactionId, {
      status,
      provider: task.provider,
      threadId: task.threadId,
      compaction,
      started: previous.started || providerStarted || ["completed", "failed"].includes(status),
      measurementStatus,
      beforePercent,
      afterPercent,
    });
    while (observedContextCompactions.size > 100) {
      observedContextCompactions.delete(observedContextCompactions.keys().next().value);
    }
  }
  return changed;
}

function observeStreamRotations(previousTasks, tasks) {
  const changed = new Set();
  const persisted = window.AgentHubStreamTabs.persistedStreamRotationMessages(tasks);
  const persistedSources = new Set(persisted.map((message) => (
    JSON.stringify([message.streamId, message.provider, message.sourceThreadId])
  )));
  for (const message of persisted) {
    const stableTaskId = taskId(message.provider, message.threadId, message.streamId);
    if (rememberMaintenanceEvent(stableTaskId, message)) changed.add(stableTaskId);
  }
  const currentByStream = window.AgentHubStreamTabs.streamHeadTasks(tasks);
  for (const transition of window.AgentHubStreamTabs.streamRotationTransitions(previousTasks, tasks)) {
    if (persistedSources.has(JSON.stringify([
      transition.streamId, transition.task.provider, transition.sourceThreadId,
    ]))) continue;
    pendingStreamRotations.set(transition.streamId, {
      provider: transition.task.provider,
      threadId: transition.task.threadId,
      sourceThreadId: transition.sourceThreadId,
      beforePercent: transition.beforePercent,
      measurementKind: transition.measurementKind,
      time: transition.time,
    });
  }
  for (const [streamId, task] of currentByStream) {
    const pending = pendingStreamRotations.get(streamId);
    if (!pending || String(pending.threadId) !== String(task.threadId)) continue;
    if (persistedSources.has(JSON.stringify([streamId, pending.provider, pending.sourceThreadId]))) {
      pendingStreamRotations.delete(streamId);
      continue;
    }
    if (rotationMaintenanceActive(task)) continue;
    const beforePercent = contextPercent(pending.beforePercent);
    const presentation = window.AgentHubStreamTabs.rotationMaintenancePresentation(
      beforePercent,
      { measurementKind: pending.measurementKind },
    );
    const stableTaskId = taskId(task.provider, task.threadId, streamId);
    const eventId = `maintenance:rotation:${streamId}:${task.threadId}`;
    if (rememberMaintenanceEvent(stableTaskId, {
      id: eventId,
      provider: pending.provider,
      threadId: task.threadId,
      sourceThreadId: pending.sourceThreadId,
      itemId: eventId,
      maintenanceType: "rotation",
      maintenanceStatus: "completed",
      maintenanceLabel: presentation.maintenanceLabel,
      maintenanceDetail: presentation.maintenanceDetail,
      placement: "after-source-turn",
      beforePercent,
      measurementKind: pending.measurementKind ?? null,
      text: presentation.text,
      time: pending.time,
    })) changed.add(stableTaskId);
  }
  for (const streamId of pendingStreamRotations.keys()) {
    if (currentByStream.has(streamId)) continue;
    pendingStreamRotations.delete(streamId);
  }
  return changed;
}

function representativeSnapshotTasks(tasks) {
  return window.AgentHubStreamTabs.representativeSnapshotTasks(tasks);
}

function boundedTraceIdentifier(value) {
  const text = String(value ?? "").trim();
  return traceIdentifierPattern.test(text) ? text : "";
}

function selectedRunFacts(snapshot, id) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  const selected = tasks.find((task) => taskId(
    task.provider, task.threadId, task.streamId,
  ) === id) ?? (!id ? tasks.find((task) => task.selected === true) : null);
  if (!selected) return { run: "unknown", providerStart: "missing", unread: null, clientId: "", turnId: "",
    provider: "", threadId: "", streamId: "", runId: "", receivedText: "unknown", finalTurnId: "", finalRevision: "" };
  const run = selected.run;
  const active = selected.running === true && run?.operationKind === "user-turn"
    && run?.projectionState === "active" && Boolean(String(run?.turnId ?? "").trim());
  return {
    run: selected.running !== true ? "idle" : !run ? "missing"
      : active && window.AgentHubStreamTabs.isExactActiveUserTurn(selected) ? "active"
        : active ? "absorbed" : "other",
    providerStart: run?.providerStart || selected.providerStart ? "present" : "missing",
    connectionState: boundedTraceIdentifier(run?.providerConnection?.state),
    connectionRevision: boundedTraceIdentifier(run?.providerStart?.connectionRevision),
    unread: selected.unread === true,
    clientId: boundedTraceIdentifier(run?.clientUserMessageId),
    runId: boundedTraceIdentifier(run?.id),
    turnId: boundedTraceIdentifier(run?.turnId),
    receivedText: run?.turnId && run.providerStart?.turnId === run.turnId
      ? Number(run.providerStart.firstContentAtMs) > 0 ? "present" : "absent"
      : "unknown",
    provider: boundedTraceIdentifier(selected.provider),
    threadId: boundedTraceIdentifier(selected.threadId),
    streamId: boundedTraceIdentifier(selected.streamId),
    finalTurnId: boundedTraceIdentifier(selected.latestFinal?.turnId),
    finalRevision: boundedTraceIdentifier(selected.latestFinal?.revision),
  };
}

let lastSnapshotGateTrace = { key: "", at: 0 };
function traceSnapshotGate(snapshot, { decision, id = selectedTaskId, before = lastSnapshot } = {}) {
  const previous = selectedRunFacts(before, id);
  const next = selectedRunFacts(snapshot, id);
  const releaseId = boundedTraceIdentifier(serverIdentity(snapshot)?.releaseId);
  const key = [decision, id, previous.run, next.run, previous.providerStart,
    next.providerStart, previous.turnId, next.turnId, previous.clientId, next.clientId,
    previous.finalTurnId, next.finalTurnId, previous.finalRevision, next.finalRevision,
    previous.unread, next.unread, next.runId, next.receivedText, next.connectionRevision,
    releaseId].join("\0");
  const at = Date.now();
  if (lastSnapshotGateTrace.key === key && at - lastSnapshotGateTrace.at < 30_000) return;
  lastSnapshotGateTrace = { key, at };
  const requestTraceId = boundedTraceIdentifier(commandTrace.objectId(snapshot));
  const commandId = next.clientId || previous.clientId || requestTraceId || documentInstanceId;
  const metadata = {
    decision, documentInstanceId, clientAssetRevision, serverReleaseId: releaseId,
    snapshotVersion: boundedTraceIdentifier(snapshot?.version),
    requestTraceId, turnId: next.turnId || previous.turnId,
    runId: next.runId || previous.runId, receivedText: next.receivedText,
    connectionState: next.connectionState, connectionRevision: next.connectionRevision,
    beforeTurnId: previous.turnId, afterTurnId: next.turnId,
    finalTurnId: next.finalTurnId, finalRevision: next.finalRevision,
    provider: next.provider || previous.provider,
    threadId: next.threadId || previous.threadId,
    streamId: next.streamId || previous.streamId,
    beforeRun: previous.run, afterRun: next.run,
    beforeProviderStart: previous.providerStart, afterProviderStart: next.providerStart,
    beforeUnread: previous.unread, afterUnread: next.unread,
  };
  commandTrace.record("ui-snapshot", "selected-gate", 0, commandId, metadata);
  if (decision !== "applied" || document.hidden) return;
  window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
    if (document.hidden || lastSnapshot !== snapshot || selectedTaskId !== id) return;
    const link = document.querySelector("[data-provider-connection-quality]");
    const stage = document.querySelector("[data-chat-live] [data-live-stage]");
    const connectionPainted = Boolean(next.connectionState)
      && stage?.dataset.providerConnectionRevision === next.connectionRevision
      && stage.dataset.providerConnectionRunId === next.runId && stage.getClientRects().length > 0;
    commandTrace.record("ui-render", "snapshot-live-dom", 0, commandId, {
      ...metadata,
      render: renderedActiveCardState(),
      ...readMarkerSurfaces(id),
      providerLink: String(link?.dataset.linkState ?? "unknown"),
      connectionPainted,
    });
  }));
}

function materializeSnapshot(previous, response) {
  const snapshot = window.AgentHubSnapshotTransport.materialize(previous, response);
  const requestTraceId = commandTrace.objectId(response);
  if (requestTraceId) commandTrace.associate(snapshot, requestTraceId);
  return snapshot;
}

function applySnapshot(snapshot, { materialized = false, traceMetadata } = {}) {
  if (snapshotResponseIsStale(snapshot)) {
    void refresh();
    return;
  }
  return commandTrace.measure("ui-snapshot", "apply-snapshot", () => (
    applySnapshotContent(snapshot, { materialized })
  ), commandTrace.objectId(snapshot), undefined, traceMetadata);
}

function applySnapshotContent(snapshot, { materialized = false } = {}) {
  if (!snapshot) return;
  if (!materialized) snapshot = materializeSnapshot(lastSnapshot, snapshot);
  if (observeServerIdentity(snapshot)) return;
  for (const entry of snapshot.questionAnswers ?? []) rememberAnswer(entry, entry.answer);
  window.AgentHubInterfaceLanguage?.accept(snapshot.settings?.interfaceLanguage);
  settleCatalogReadbacks(snapshot, false);
  const priorSnapshotForTrace = lastSnapshot;
  const acceptedQueuePaints = [];
  let selectedInboxPaint = null;
  let effectiveSelectedId = "";
  let tasks = [];
  runBatchedMessageRenders(() => {
    resetConnectionFailures();
    const previousSnapshot = lastSnapshot;
    const previousTasks = previousSnapshot?.tasks ?? [];
    updateSendTaskGenerations(previousTasks, snapshot.tasks);
    if (!previousSnapshot
      || String(previousSnapshot.version ?? "") !== String(snapshot.version ?? "")
      || snapshotServerKey(serverIdentity(previousSnapshot)) !== snapshotServerKey(serverIdentity(snapshot))) {
      appliedSnapshotGeneration += 1;
    }
    lastSnapshot = snapshot;
    contextRules?.syncRuleTask(snapshot.boardTasks, previousSnapshot?.boardTasks);
    if (answerNoticesEnabled && (snapshot.tasks !== previousSnapshot?.tasks
      || snapshot.pendingApprovals !== previousSnapshot?.pendingApprovals)) observeReadyAnswers(snapshot);
    if (acknowledgedQueueRemovals.size && Array.isArray(snapshot.deferredInputs)) {
      const currentQueueIds = new Set(snapshot.deferredInputs.map((item) => String(item.id ?? "").trim()));
      for (const receipt of snapshot.messageReceipts ?? []) {
        const id = String(receipt?.id ?? "").trim();
        if (acknowledgedQueueRemovals.has(id) && queueHistoryReceiptProjection(receipt).ownsDeferredQueue) {
          currentQueueIds.add(id);
        }
      }
      for (const id of acknowledgedQueueRemovals) {
        if (!currentQueueIds.has(id)) acknowledgedQueueRemovals.delete(id);
      }
    }
    const representativeTasks = representativeSnapshotTasks(snapshot.tasks);
    const maintenanceTasks = reconcileContextCompactions(snapshot.tasks);
    // Pending/retry identities belong to the current canonical final. Capacity
    // pressure must never create a second operation for that same read.
    const currentReadTasks = new Map(representativeTasks.map((task) => [
      taskId(task.provider, task.threadId, task.streamId), task,
    ]));
    for (const [id, page] of readyAnswerPages) {
      if (currentReadTasks.get(id)?.readyAnswerQueue?.version !== page.version) readyAnswerPages.delete(id);
    }
    for (const [id, entry] of acknowledgedFinalByTask) {
      const current = currentReadTasks.get(id);
      const currentFinal = readMarker.finalIdentity(readyFinal(current));
      if (current && String(current.provider ?? "").trim().toLowerCase() === String(entry.final.provider).trim().toLowerCase()
        && String(current.threadId ?? "").trim() === String(entry.final.threadId).trim()
        && (!currentFinal || currentFinal === entry.identity)) continue;
      if (entry.phase === "paint") cancelReadPaint(id, entry, "superseded");
      acknowledgedFinalByTask.delete(id);
    }
    // Receipt mirrors are bounded by the canonical conversation collection,
    // not an arbitrary LRU that could revive one of its acknowledged answers.
    const readThreads = new Set((snapshot.tasks ?? []).map((task) => (
      [String(task.provider ?? "").trim().toLowerCase(), String(task.threadId ?? "").trim()].join("\0")
    )));
    for (const key of confirmedReadCursorByThread.keys()) if (!readThreads.has(key)) confirmedReadCursorByThread.delete(key);
    for (const task of snapshot.tasks ?? []) {
      const receipt = { final: task.latestFinal, cursor: task.readCursor };
      const cursor = receipt.cursor;
      if (!readMarker.finalIdentity(task.latestFinal) || task.provider !== task.latestFinal.provider
        || task.threadId !== task.latestFinal.threadId || !Number.isSafeInteger(cursor?.answerAtMs)
        || cursor.answerAtMs <= 0 || !Number.isSafeInteger(cursor.answerRevision) || cursor.answerRevision <= 0
        || typeof cursor.answerTurnId !== "string" || !cursor.answerTurnId.trim()) continue;
      const key = readMarker.threadIdentity(task.latestFinal);
      retainReadMarker(confirmedReadCursorByThread, key,
        readMarker.newerReceipt(confirmedReadCursorByThread.get(key), receipt));
    }
    for (const [key, request] of explicitReadRequests) {
      const owner = currentReadTasks.get(request.id);
      if (!owner || owner.provider !== request.final.provider || owner.threadId !== request.final.threadId
        || readMarker.cursorCovers(request.final, confirmedReadCursorByThread.get(readMarker.threadIdentity(request.final)))
        || (!owner.readyAnswerQueue && !owner.readyAnswers?.some(answer => readMarker.finalIdentity(answer) === key))) explicitReadRequests.delete(key);
    }
    for (const session of attachmentSendSessions.values()) {
      try { assertCurrentSendTaskOperation(session.operation); }
      catch (error) {
        session.cancellationError = error;
        session.controller.abort();
        session.resume?.();
      }
    }
    agentHub.setExchangeRates(snapshot.exchangeRates ?? null);
    agentHub.setServerStatus(snapshot.server ?? null);
    agentHub.setWorkspaces(snapshot.workspaces ?? [], snapshot.boardLayout?.columnOrder ?? [], snapshot.workspaceFolders);
    maybeImportLegacyWorkspaceFolders(snapshot);
    const focusedHistoryChanged = reconcileFocusedHistoryWindows(snapshot.messagePins ?? []);
    agentHub.setMessagePins(snapshot.messagePins ?? []);
    agentHub.setArchivedWorkspaces(snapshot.archivedWorkspaces ?? []);
    const maintenanceChanged = new Set([
      ...observeContextCompactions(maintenanceTasks, { notify: Boolean(previousSnapshot) }),
      ...observeStreamRotations(previousTasks, snapshot.tasks),
      ...syncActiveMaintenanceMessages(representativeSnapshotTasks(maintenanceTasks)),
    ]);
    const acceptedQueue = (taskId, clientId, intakeId, receipt) => {
      if (acceptedQueuePaints.some(paint => paint.taskId === taskId && paint.clientId === clientId)) return;
      acceptedQueuePaints.push({ taskId, clientId, intakeId, started: commandTrace.now(),
        runId: receipt.runId, turnId: receipt.turnId, nativeMessageId: receipt.nativeMessageId });
    };
    if (snapshot.messageReceipts !== previousSnapshot?.messageReceipts
      || snapshot.tasks !== previousSnapshot?.tasks
      || optimisticDeferredClientUserMessageIds.size) {
      applyMessageReceipts(snapshot, acceptedQueue);
    }
    const acceptedRunReceipts = [
      ...authoritativeRunMessageReceipts(snapshot.tasks),
      ...applyObservedOpenCodeSteers(snapshot, acceptedQueue),
    ];
    const inboxSteers = projectOpenCodeInboxSteers(snapshot, representativeTasks);
    const acceptedRunClientUserMessageIds = new Set(
      acceptedRunReceipts.map((receipt) => receipt.clientUserMessageId),
    );
    // A live provider acceptance can reach the client before the queue row
    // and receipt projections catch up. Both chat and queue use that proof.
    hiddenRunQueueKeys = new Set([...acceptedRunReceipts.map(queueMessageIdentity), ...inboxSteers.keys]);
    const deferredInputs = (snapshot.deferredInputs ?? []).filter((item) => (
      !hiddenRunQueueKeys.has(queueMessageIdentity(item))
    ));
    const serverDeferredClientUserMessageIds = new Set(queuedCommandClientUserMessageIds(
      deferredInputs,
      snapshot.messageReceipts,
    ));
    const previouslyDeferredClientUserMessageIds = deferredClientUserMessageIds;
    for (const clientUserMessageId of optimisticDeferredClientUserMessageIds) {
      for (const messages of outgoingByTask.values()) {
        const message = messages.get(clientUserMessageId);
        if (message) retireAcceptedOutgoingQueue(message);
        if (message && inboxSteers.keys.has(queueMessageIdentity(message))) {
          optimisticDeferredClientUserMessageIds.delete(clientUserMessageId);
        }
      }
      if (
        serverDeferredClientUserMessageIds.has(clientUserMessageId)
        || acceptedRunClientUserMessageIds.has(clientUserMessageId)
      ) optimisticDeferredClientUserMessageIds.delete(clientUserMessageId);
    }
    deferredClientUserMessageIds = new Set([
      ...serverDeferredClientUserMessageIds,
      ...optimisticDeferredClientUserMessageIds,
    ]);
    const serverSelectedId = snapshotServerSelectedId(snapshot);
    const emptyStreamIds = (snapshot.workspaces ?? []).flatMap((workspace) => (
      (workspace.streams ?? []).filter((stream) => !(stream.threads ?? []).length).map((stream) => String(stream.id))
    ));
    const availableTaskIds = new Set([
      ...(snapshot.tasks ?? []).map((task) => taskId(task.provider, task.threadId, task.streamId)),
      ...emptyStreamIds,
    ]);
    const pendingExists = pendingSelectionId && availableTaskIds.has(pendingSelectionId);
    const localExists = selectedTaskId && availableTaskIds.has(selectedTaskId);
    const workspaceFallbackSelectionId = !pendingExists && !localExists
      ? snapshotFallbackSelectionId(previousSnapshot, snapshot, selectedTaskId)
      : "";
    const workspaceFallbackExists = workspaceFallbackSelectionId
      && availableTaskIds.has(workspaceFallbackSelectionId);
    effectiveSelectedId = pendingExists
      ? pendingSelectionId
      : localExists
        ? selectedTaskId
        : workspaceFallbackExists
          ? workspaceFallbackSelectionId
          : serverSelectedId;
    const resultHistoryRevisions = resultHistoryRevisionsByStream(snapshot.tasks);
    tasks = [
      ...representativeTasks.map((task) => modelTask(task, snapshot, effectiveSelectedId, serverSelectedId,
        resultHistoryRevisions.get(taskId(task.provider, task.threadId, task.streamId)))),
      ...emptyStreamModels(snapshot, effectiveSelectedId),
    ].sort((left, right) => Date.parse(right.lastActivity || 0) - Date.parse(left.lastActivity || 0));
    const selectedTask = tasks.find((task) => task.id === effectiveSelectedId);
    const selectedWorkspaceId = String(selectedTask?.workspaceId ?? "").trim() || null;
    const selectedStreamId = String(selectedTask?.streamId ?? "").trim() || null;
    window.AgentHubTaskBoard?.setSnapshot({
      tasks: boardTaskViews(snapshot.boardTasks),
      workspaces: snapshot.workspaces ?? [],
      columnOrder: snapshot.boardLayout?.columnOrder ?? [],
      notesComment: snapshot.boardLayout?.notesComment ?? "",
      selectedWorkspaceId,
      selectedStreamId,
      provider: snapshot.settings?.provider ?? "codex",
      conversations: snapshot.tasks ?? [],
      folderNames: agentHub.workspaceFolderCatalogNames(),
      folderPlacements: agentHub.workspaceFolderPlacements(),
      deferredInputs: snapshot.deferredInputs ?? [],
    });
    agentHub.setTasks(tasks, {
      sources: currentReadTasks,
      models: new Map(tasks.map(model => [model.id, model])),
      documentInstanceId,
      serverReleaseId: boundedTraceIdentifier(serverIdentity(snapshot)?.releaseId),
      snapshotVersion: boundedTraceIdentifier(snapshot.version),
      requestTraceId: boundedTraceIdentifier(commandTrace.objectId(snapshot)),
    });
    canonicalAcceptedEvidence(snapshot);
    for (const task of tasks.filter((candidate) => candidate.draftStream)) agentHub.setMessages(task.id, []);
    if (maintenanceChanged.has(effectiveSelectedId)) {
      renderTaskMessages(effectiveSelectedId, { preserveScroll: true });
    }
    for (const deferred of deferredInputs) {
      const clientUserMessageId = String(deferred.clientUserMessageId ?? "");
      const deferredTaskId = taskId(deferred.provider, deferred.threadId, deferred.streamId);
      if (!clientUserMessageId
        || deferredTaskId !== exactSnapshotTaskId(deferred, snapshot.tasks)) continue;
      const deferredDeliveryState = queuedCommandDeliveryState(
        deferred,
        snapshot.messageReceipts,
      );
      if (!deferredDeliveryState) {
        restoreImmediateIntakeMessage(deferred, snapshot.messageReceipts);
        continue;
      }
      patchOutgoing(
        deferredTaskId,
        clientUserMessageId,
        {
          ...deliveryPatch(deferredDeliveryState),
          projectionState: "queued",
          providerAccepted: false,
          time: deferred.createdAt ?? null,
          ...nonEmptyAttachmentPatch(deferred.attachments),
        },
      );
    }
    for (const task of snapshot.tasks ?? []) {
      const run = task.run;
      const clientUserMessageId = String(run?.clientUserMessageId ?? "");
      if (!clientUserMessageId || !runHasAuthoritativeProviderAcceptance(run)
        || (run.provider && run.provider !== task.provider)
        || (run.threadId && run.threadId !== task.threadId)) continue;
      const runTaskId = exactSnapshotTaskId(task, snapshot.tasks);
      if (!runTaskId) continue;
      patchOutgoing(runTaskId, clientUserMessageId, {
        provider: task.provider,
        threadId: task.threadId,
        ...(task.streamId ? { streamId: task.streamId } : {}),
        turnId: String(run.turnId ?? ""),
        startedAt: activeRunSubmissionTiming(run).startedAt,
        ...nonEmptyAttachmentPatch(run.attachments),
        // The run-level receipt is assigned only when Agent Hub starts a new
        // turn. It identifies the first user item even while Codex history has
        // not yet echoed client_id back to us.
        turnUserSlot: "root",
        projectionAuthority: "canonical",
        projectionState: "active",
        providerAccepted: true,
        ...deliveryPatch(task.activityUnknown || run.activityUnknown ? "accepted" : "running"),
      });
      if (previouslyDeferredClientUserMessageIds.has(clientUserMessageId)) {
        renderTaskMessages(runTaskId, { preserveScroll: true });
      }
    }
    const selected = representativeTasks.find(
      (task) => taskId(task.provider, task.threadId, task.streamId) === effectiveSelectedId,
    );
    rememberSelectedTaskId(effectiveSelectedId);
    for (const task of representativeTasks) {
      const stableTaskId = taskId(task.provider, task.threadId, task.streamId);
      const liveStarted = commandTrace.now();
      const pendingSteers = inboxSteers.byTask.get(stableTaskId);
      const live = updateLiveMessage(stableTaskId, task, pendingSteers);
      agentHub.setLive(stableTaskId, live);
      if (stableTaskId === effectiveSelectedId) {
        selectedInboxPaint = { id: stableTaskId, entries: pendingSteers, live };
        observeCompletedLiveFinal(stableTaskId, live, liveStarted, commandTrace.objectId(snapshot),
          task.run?.responseAnnotationReferences);
        observeFirstResponsePaint(stableTaskId, live, liveStarted);
        observeLiveCitationPaint(stableTaskId, live, task.run, liveStarted);
      }
      agentHub.setRunning(stableTaskId, window.AgentHubMessageProjection.userRunActivity(
        projectedActiveUserRun(stableTaskId, task)).running);
    }
    for (const task of representativeTasks) {
      renderTaskQueue(taskId(task.provider, task.threadId, task.streamId), snapshot);
    }
    for (const id of focusedHistoryChanged) renderTaskMessages(id, { preserveScroll: true });
    for (const task of representativeTasks) {
      const stableTaskId = taskId(task.provider, task.threadId, task.streamId);
      agentHub.setApprovals(stableTaskId, projectedTaskApprovals(snapshot, task, stableTaskId === serverSelectedId));
    }
  });
  if (selectedInboxPaint) {
    observeOpenCodeInboxPaint(selectedInboxPaint.id, selectedInboxPaint.entries, selectedInboxPaint.live, snapshot);
  }
  for (const { taskId, clientId, intakeId, started, runId, turnId, nativeMessageId } of acceptedQueuePaints) {
    const showingQueue = () => selectedTaskId === taskId && document.documentElement.dataset.view === "chat";
    if (!showingQueue()) continue;
    commandTrace.afterPaint("ui-render", "message-receipt-queue-paint", started, clientId,
      { clientAssetRevision, documentInstanceId }, () => {
        const retained = [...document.querySelectorAll(".queue-item[data-queue-id]")]
          .some(row => row.dataset.queueId === `local:${clientId}` || row.dataset.queueId === intakeId);
        return { outcome: retained ? "failed" : "succeeded", metadata: { retained } };
      }, showingQueue);
    if (nativeMessageId) {
      commandTrace.afterPaint("ui-render", "opencode-steer-message-paint", started, clientId,
        { clientAssetRevision, documentInstanceId, runId, turnId, nativeMessageId,
          requestTraceId: commandTrace.objectId(snapshot) }, () => {
          const users = document.querySelectorAll(
            ':is([data-chat-log], [data-live-turn-layout]) [data-role="user"][data-item-id]',
          );
          const rendered = Array.from(users)
            .some(row => row.dataset.turnId === turnId && row.dataset.itemId === nativeMessageId
              && row.dataset.deliveryState !== "awaiting-application" && row.getClientRects().length);
          return { outcome: rendered ? "succeeded" : "cancelled", metadata: { rendered } };
        }, showingQueue);
    }
  }
  traceSnapshotGate(snapshot, {
    decision: "applied", id: effectiveSelectedId, before: priorSnapshotForTrace,
  });
  const settings = snapshot.settings ?? {};
  if (settings.providerModelDefaults) {
    providerModelDefaultsSupported = true;
    for (const [provider, saved] of Object.entries(settings.providerModelDefaults)) {
      confirmProviderModelDefault(provider, saved);
    }
  }
  agentHub.setOptions({
    provider: [{ value: "codex", label: "Codex" }, { value: "claude", label: "Claude" },
      ...(settings.openCodeEnabled ? [{ value: "opencode", label: "OpenCode" }] : [])],
    model: settings.models ?? [],
    openCodeDefaultModel: settings.openCodeDefaultModel,
    codexStreamModelFallback: settings.codexStreamModelFallback,
    modelOptionsByProvider: openCodeModels ? { ...settings.modelOptionsByProvider, opencode: openCodeModels }
      : settings.modelOptionsByProvider ?? {},
    ...(providerModelDefaultsSupported ? { defaultModelsByProvider: projectedProviderModelDefaults() } : {}),
    newStreamMode: settings.mode ?? "",
    newStreamAutoApprove: settings.approvalMode === "auto",
    reasoning: settings.reasoningOptions ?? [],
    reasoningOptionsByProvider: settings.reasoningOptionsByProvider ?? {},
    mode: settings.modeOptions ?? [],
  });
  agentHub.setOwnerAccess?.(snapshot.ownerAccess === true);
  const openCodeOwner = snapshot.ownerAccess ?? localWorkspaceFilesAvailable;
  if (repositoryGitLocks) repositoryGitLocks.hidden = !openCodeOwner;
  agentHub.setOpenCodeAvailable?.(settings.openCodeEnabled === true && openCodeOwner,
    Boolean(snapshot.server?.openCodeInstallation) && openCodeOwner);
  const selectedDraft = tasks.find((task) => task.id === effectiveSelectedId && task.draftStream);
  agentHub.setSelection(window.AgentHubSnapshotTransport.selectionFromSnapshotSettings(
    settings,
    selectedDraft?.streamSettings,
  ));
  applySnapshotConnection(snapshot);
  resumeAddressedPaint?.();
  considerDisplayedFinal(selectedTaskId);
}

function applySnapshotConnection(snapshot, idleStatus = "online") {
  const connection = window.AgentHubConnectionBanner.snapshotConnectionState(snapshot, idleStatus);
  agentHub.setConnection(connection.status, { blockingCount: connection.blockingCount });
  announceRestartFailure(snapshot);
}

// The reason comes from the persisted restart operation and is shown once for
// that operation identity, including across reloads of this client session.
function announceRestartFailure(snapshot) {
  const notice = window.AgentHubConnectionBanner.restartFailureNotice?.(snapshot?.restartFailure);
  if (!notice || notice.operationId === announcedRestartFailureId) return;
  announcedRestartFailureId = notice.operationId;
  try {
    sessionStorage.setItem(restartFailureStorageKey, notice.operationId);
  } catch {
    // The notice stays deduplicated for the lifetime of this client.
  }
  agentHub.toast(notice.message);
}

function resetConnectionFailures() {
  if (connectionFailureCount > 0) {
    window.AgentHubWebDiagnostics?.recordBreadcrumb?.("hub-connection-restored");
  }
  connectionFailureCount = 0;
  connectionFailureSince = 0;
  connectionOfflineBreadcrumbRecorded = false;
  if (connectionOfflineTimer != null) window.clearTimeout(connectionOfflineTimer);
  connectionOfflineTimer = null;
}

function recordTransientConnectionFailure() {
  const now = Date.now();
  if (!connectionFailureSince) {
    connectionFailureSince = now;
    window.AgentHubWebDiagnostics?.recordBreadcrumb?.("hub-connection-failure");
  }
  connectionFailureCount += 1;
  const markOffline = () => {
    connectionOfflineTimer = null;
    if (!connectionFailureSince) return;
    if (!connectionOfflineBreadcrumbRecorded) {
      connectionOfflineBreadcrumbRecorded = true;
      window.AgentHubWebDiagnostics?.recordBreadcrumb?.("hub-connection-offline");
    }
    applySnapshotConnection(lastSnapshot, "offline");
  };
  const decision = window.AgentHubConnectionBanner.transientFailureDecision({
    hasSnapshot: Boolean(lastSnapshot),
    failureCount: connectionFailureCount,
    elapsedMs: now - connectionFailureSince,
    offlineFailures: CONNECTION_OFFLINE_FAILURES,
    graceMs: CONNECTION_OFFLINE_GRACE_MS,
  });
  if (decision === "offline") {
    markOffline();
    return;
  }
  if (decision === "connecting") applySnapshotConnection(lastSnapshot, "connecting");
  if (connectionOfflineTimer == null) {
    connectionOfflineTimer = window.setTimeout(
      markOffline,
      CONNECTION_OFFLINE_GRACE_MS - (now - connectionFailureSince),
    );
  }
}

function historyMessages(history, focusedTurn = null) {
  return projectHistoryMessages(history, focusedTurn);
}

const projectHistoryMessages = window.AgentHubMessageLifecycle.createHistoryMessageProjection({
  historicalMessagesForDisplay, canonicalProjectionState, conversationMessageAuthor,
  attachmentViews, focusedTurnTaskThreadId, focusedTurnAlreadyVisible,
  normalizedResponseAnnotationReferences: (references) => {
    const normalize = globalThis.AgentHubMessageView?.normalizedResponseAnnotationReferences;
    return typeof normalize === "function" ? normalize(references) : [];
  },
});

function mergeNewestHistory(previous, newest) {
  const newestById = new Map(newest.map((message) => [message.id, message]));
  const previousIds = new Set(previous.map((message) => message.id));
  return projectCanonicalMessages([
    ...previous.map((message) => newestById.get(message.id) ?? message),
    ...newest.filter((message) => !previousIds.has(message.id)),
  ]);
}

// Keep the loaded ranges in history order. Pagination walks back from the
// newest range, so an older retained page cannot hide a gap in front of it.
function applyLiveCitationHandoff(messages, live) {
  if (!live?.itemId || !live.responseAnnotationReferences?.length
    || !isFinalResponsePhase(live.responsePhase)) return messages;
  const slot = canonicalTerminalCitationSlot(messages, live, String(live.text ?? "").trim(), null);
  const final = messages[slot];
  const codexAlias = live.provider === "codex" && /^msg_[a-z0-9_-]+$/iu.test(live.itemId)
    && final?.itemId === live.turnId + ":rollout-agent:final";
  if (!final || final.projectionState !== "completed" || Array.isArray(final.responseAnnotationReferences)
    || (final.itemId !== live.itemId && !codexAlias)) return messages;
  return messages.with(slot, { ...final, responseAnnotationReferences: live.responseAnnotationReferences });
}

function refreshHistoryRanges(previous, history, messages, { replace = false, addressedMessages = [], liveUsers = null } = {}) {
  const canRetainCitationFields = message => (message.role === "agent" && message.kind !== "subagent")
    || (message.role === "user" && message.clientUserMessageId && Array.isArray(message.responseAnnotations));
  const retained = new Map();
  for (const range of previous) {
    for (const message of range.messages) {
      if (canRetainCitationFields(message)) {
        retained.set(message.id, retained.has(message.id) ? null : message);
      }
    }
  }
  for (const message of addressedMessages) {
    if (canRetainCitationFields(message) && !retained.has(message.id)) {
      retained.set(message.id, message);
    }
  }
  let liveByClient;
  if (liveUsers?.userMessages?.some(message => Array.isArray(message.responseAnnotations))) {
    liveByClient = new Map();
    for (const user of liveUsers.userMessages) {
      const id = user.clientUserMessageId;
      if (user.role === "user" && id) liveByClient.set(id, liveByClient.has(id) ? null : user);
    }
  }
  messages = messages.map(message => {
    if (message.role === "user" && message.clientUserMessageId && !Array.isArray(message.responseAnnotations)) {
      const prior = retained.get(message.id);
      if (prior === null) return message;
      const exactPrior = prior?.role === "user" && prior.provider === message.provider && prior.threadId === message.threadId
        && prior.turnId === message.turnId && prior.itemId === message.itemId
        && prior.clientUserMessageId === message.clientUserMessageId;
      const sameLiveTurn = liveByClient && message.provider === liveUsers.provider && message.threadId === liveUsers.threadId
        && message.turnId === liveUsers.turnId;
      // An authoritative list (including []) in the previous canonical row
      // takes precedence over a live packet. An omitted list conveys no change.
      const source = exactPrior ? prior : sameLiveTurn ? liveByClient.get(message.clientUserMessageId) : null;
      return Array.isArray(source?.responseAnnotations) ? {
        ...message, responseAnnotations: source.responseAnnotations,
        responseAnnotationRequest: message.responseAnnotationRequest ?? source.responseAnnotationRequest,
      } : message;
    }
    if (message.role !== "agent" || message.kind === "subagent" || Array.isArray(message.responseAnnotationReferences)) return message;
    const prior = retained.get(message.id);
    const samePhase = message.phase === prior?.phase
      || (isFinalResponsePhase(prior?.phase) && (!message.phase || isFinalResponsePhase(message.phase)));
    // A compact reread can omit citation metadata. The same canonical final
    // may keep it, while a changed revision, item, answer or binding cannot.
    return prior?.role === "agent" && Array.isArray(prior.responseAnnotationReferences)
      && message.projectionState === "completed" && prior.projectionState === "completed"
      && message.terminalRevision > 0 && message.terminalRevision === prior.terminalRevision
      && message.provider === prior.provider && message.threadId === prior.threadId
      && message.turnId === prior.turnId && message.itemId && message.itemId === prior.itemId
      && samePhase && message.text === prior.text
      ? { ...message, responseAnnotationReferences: prior.responseAnnotationReferences,
        ...(!message.phase && prior.phase ? { phase: prior.phase } : {}),
        ...(prior.responseAnnotationBatches?.length && !message.responseAnnotationBatches?.length
          ? { responseAnnotationBatches: prior.responseAnnotationBatches } : {}) }
      : message;
  });
  const ranges = replace ? [] : previous.filter(range => range.start < history.start);
  const older = ranges.at(-1);
  if (older && older.end >= history.start) {
    ranges[ranges.length - 1] = { ...older, end: history.end,
      messages: mergeNewestHistory(older.messages, messages) };
  } else {
    ranges.push({ start: history.start, end: history.end, nextBefore: history.nextBefore, messages });
  }
  return ranges;
}

function focusedHistoryMessages(focusedTurn) {
  if (!focusedTurn) return [];
  return historyMessages({
    provider: focusedTurn.provider,
    threadId: focusedTurnTaskThreadId(focusedTurn),
    start: 0,
    items: [],
  }, focusedTurn);
}

function sameFocusedHistoryRevision(current, exact) {
  return current.terminalRevision === exact.terminalRevision
    && current.terminalRevisionMigrationGuard === exact.terminalRevisionMigrationGuard
    && current.projectionState === exact.projectionState;
}

function withFocusedUserAttachments(current, exact) {
  if (current.role !== "user" || exact?.role !== "user" || !sameFocusedHistoryRevision(current, exact)
    || (current.clientUserMessageId && exact.clientUserMessageId
      && current.clientUserMessageId !== exact.clientUserMessageId)) return current;
  const attachments = current.attachments ?? [];
  const ids = new Set(attachments.map(attachment => attachment.id));
  const missing = [];
  for (const attachment of exact.attachments ?? []) {
    if (!attachment.id || ids.has(attachment.id)) continue;
    ids.add(attachment.id);
    missing.push(attachment);
  }
  return missing.length ? { ...current, attachments: [...attachments, ...missing] } : current;
}

function displayedHistory(id, base = historyWindowByTask.get(id) ?? []) {
  const focused = focusedHistoryWindowByTask.get(id);
  if (!focused || focused.searchHit) return base;
  const citationItem = focused.citationItem;
  const covered = focused.turnTarget && base.find(message => message.threadId === focused.turnTarget.threadId
    && message.provider === focused.turnTarget.provider && message.turnId === focused.turnId
    && (citationItem ? message.itemId === citationItem.itemId && message.role === citationItem.role : message.role === "agent")
    && (!focused.priorityFinal || Number(message.terminalRevision) === focused.priorityFinal.revision));
  if (!covered) return mergeNewestHistory(base, focused.messages);
  if (!focused.addressedCanonical || citationItem) return base;

  // A page can already own the answer while its exact user item is still
  // sparse. Keep the page's order and final, and share the addressed files.
  const exactUsers = focused.messages.filter(message => message.role === "user" && message.attachments?.length
    && sameFocusedHistoryRevision(covered, message));
  if (!exactUsers.length) return base;
  const currentById = new Map(base.map(message => [message.id, message]));
  const users = exactUsers.flatMap(exact => {
    const current = currentById.get(exact.id);
    if (!current) return [exact];
    const enriched = withFocusedUserAttachments(current, exact);
    return enriched === current ? [] : [enriched];
  });
  return users.length ? mergeNewestHistory(base, users) : base;
}

function displayHistoryRanges(id, ranges) {
  const messages = ranges.length === 1 ? ranges[0].messages : ranges.flatMap(range => range.messages);
  const base = projectCanonicalMessages(messages);
  if (ranges.length === 1) ranges[0].messages = base;
  const focused = focusedHistoryWindowByTask.get(id);
  if (focused?.interruptedTranscript) {
    const target = focused.turnTarget;
    const sameTurn = base.filter(message => message.provider === target.provider
      && message.threadId === target.threadId && message.turnId === target.turnId);
    if (sameTurn.some(message => message.terminalRevision > 0)) {
      focused.messages = sameTurn;
      focused.interruptedTranscript = false;
      focused.addressedCanonical = true;
    }
  }
  if (focused?.addressedCanonical) {
    const canon = new Map(base.map(message => [message.id, message]));
    focused.messages = focused.messages.map(message => {
      const current = canon.get(message.id);
      return current && current.terminalRevision >= message.terminalRevision
        ? withFocusedUserAttachments(current, message) : message;
    });
  }
  historyWindowByTask.set(id, base);
  historyByTask.set(id, displayedHistory(id, base));
}

function setFocusedHistoryWindow(id, result, exactNavigation) {
  if (!result?.focusedTurn || !exactNavigation) return;
  const target = exactNavigation.turnTarget;
  const focus = result.history?.focusedItem;
  const revision = Number(target?.revision || result.focusedTurn.terminalRevision);
  const exactTurn = target && focus?.id === target.turnId && focus.provider === target.provider
    && focus.threadId === target.threadId;
  const exactCompletedTurn = exactTurn && focus.completed === true
    && focus.terminalRevision > 0 && (!revision || focus.terminalRevision === revision);
  // A journal revision can arrive before history projects that final.
  const exactPendingTranscript = exactTurn && focus.terminalProjectionPending === true;
  const window = {
    streamId: String(result.history?.streamId ?? exactNavigation.streamId ?? ""),
    pinId: String(exactNavigation.pinId ?? ""),
    messageKey: String(exactNavigation.messageKey ?? ""),
    turnId: String(exactNavigation.turnId ?? ""),
    itemId: String(exactNavigation.itemId ?? ""),
    role: String(exactNavigation.role ?? ""),
    ...(exactNavigation.turnTarget ? { turnTarget: exactNavigation.turnTarget } : {}),
    ...(exactNavigation.priorityFinal ? { priorityFinal: exactNavigation.priorityFinal } : {}),
    addressedCanonical: Boolean(exactCompletedTurn),
    interruptedTranscript: Boolean(exactPendingTranscript || (exactTurn && focus.localExecutionInterrupted === true)),
    messages: exactCompletedTurn || exactPendingTranscript || (exactTurn && !revision)
      ? historyMessages({ items: [focus] }).map(({ historyOrder, ...message }) => message)
      : focusedHistoryMessages(result.focusedTurn),
  };
  // The journal projects an old completed record without a revision as 1.
  // A plain turn link may use the matching legacy history; an explicit revision still needs exact proof.
  if (target && focus?.id === target.turnId && focus.provider === target.provider && focus.threadId === target.threadId
    && focus.completed === true && !focus.terminalRevision && !target.revision && (!revision || revision === 1)) {
    window.addressedCanonical = true;
    window.messages = historyMessages({ items: [focus] }).map(({ historyOrder, ...message }) => message);
  }
  focusedHistoryWindowByTask.set(id, window);
}

function clearFocusedHistoryWindow(id) {
  if (!focusedHistoryWindowByTask.delete(id)) return false;
  historyByTask.set(id, historyWindowByTask.get(id) ?? []);
  return true;
}

function pinMatchesFocusedHistory(pin, focused) {
  if (!pin || pin.available !== true) return false;
  if (focused.pinId && String(pin.id ?? "") !== focused.pinId) return false;
  return String(pin.streamId ?? "") === focused.streamId
    && String(pin.turnId ?? "") === focused.turnId
    && String(pin.itemId ?? "") === focused.itemId
    && (!focused.role || String(pin.role ?? "") === focused.role)
    && (!focused.messageKey || String(pin.messageKey ?? "") === focused.messageKey);
}

function reconcileFocusedHistoryWindows(pins) {
  if (!Array.isArray(pins)) return [];
  const changed = [];
  for (const [id, focused] of focusedHistoryWindowByTask) {
    if (focused.searchHit || focused.savedAnchor || focused.turnTarget || pins.some((pin) => pinMatchesFocusedHistory(pin, focused))) continue;
    if (clearFocusedHistoryWindow(id)) changed.push(id);
  }
  return changed;
}

const historyCardTraces = new Map();

function renderedActiveCardState() {
  const card = document.querySelector("[data-chat-live]");
  const scroll = document.querySelector("[data-chat-scroll]");
  if (!card?.isConnected || card.hidden || !card.getClientRects().length) return "absent";
  const cardRect = card.getBoundingClientRect();
  const scrollRect = scroll?.getBoundingClientRect();
  return scrollRect && cardRect.bottom > scrollRect.top && cardRect.top < scrollRect.bottom
    ? "viewport" : "offscreen";
}

function traceHistoryCard(id, history, { liveBefore, cleared, commandId }) {
  const snapshotTask = (lastSnapshot?.tasks ?? []).find((task) => taskId(
    task.provider, task.threadId, task.streamId,
  ) === id);
  if (!liveBefore && snapshotTask?.running !== true) return;
  const turnId = String(liveBefore?.turnId ?? snapshotTask?.run?.turnId ?? "");
  const exactItem = (Array.isArray(history?.items) ? history.items : [])
    .findLast((item) => String(item?.id ?? "") === turnId);
  const historyState = exactItem?.completed === true ? "completed"
    : exactItem?.active === true ? "active" : "missing";
  const decision = cleared ? "cleared" : liveBefore ? "retained" : "no-cache";
  const key = `${id}\0${turnId}\0${historyState}\0${decision}`;
  const now = Date.now();
  const previous = historyCardTraces.get(id);
  if (previous?.key === key && now - previous.at < 5_000) return;
  const trace = { key, at: now };
  historyCardTraces.delete(id);
  historyCardTraces.set(id, trace);
  if (historyCardTraces.size > 64) historyCardTraces.delete(historyCardTraces.keys().next().value);
  commandTrace.record("ui-render", "history-live-decision", 0, commandId, {
    render: decision, trigger: historyState, documentInstanceId, clientAssetRevision,
    turnId: boundedTraceIdentifier(turnId),
  });
  if (selectedTaskId !== id || document.hidden) return;
  const snapshotAtDecision = lastSnapshot;
  const liveAtDecision = liveCardsByTask.get(id) ?? null;
  const cardAtDecision = document.querySelector("[data-chat-live]");
  const cardKeyAtDecision = cardAtDecision?.dataset.messageKey ?? "";
  window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
    const card = document.querySelector("[data-chat-live]");
    const superseded = document.hidden || selectedTaskId !== id
      || historyCardTraces.get(id) !== trace || lastSnapshot !== snapshotAtDecision
      || (liveCardsByTask.get(id) ?? null) !== liveAtDecision
      || card !== cardAtDecision || (card?.dataset.messageKey ?? "") !== cardKeyAtDecision;
    commandTrace.record("ui-render", "history-live-dom", 0, commandId, {
      render: superseded ? "superseded" : renderedActiveCardState(), trigger: historyState,
      documentInstanceId, clientAssetRevision,
      turnId: boundedTraceIdentifier(turnId),
    });
  }));
}

function firstCurrentLatestHistory(result, id) {
  const history = result?.history;
  if (!history || result.focusedTurn || history.notModified === true
    || history.transportTruncated === true || historyPageByTask.has(id)
    || historyWindowByTask.get(id)?.length || focusedHistoryWindowByTask.has(id)) return false;
  // Only the global snapshot generation may have advanced. A response from a
  // different runtime, Thread or explicit history window remains superseded.
  const baseline = responseSnapshotBaselines.get(result);
  const separator = typeof baseline === "string" ? baseline.indexOf("\0") : -1;
  const serverKey = snapshotServerKey(observedServerIdentity);
  if (!serverKey || separator < 0 || baseline.slice(separator + 1) !== serverKey) return false;
  const current = representativeSnapshotTasks(lastSnapshot?.tasks).find((task) => (
    taskId(task.provider, task.threadId, task.streamId) === id
  ));
  if (!history.streamId || !sameIdentity(current, history)) return false;
  const { start, end, total } = history;
  if (![start, end, total].every(Number.isSafeInteger) || start < 0 || start >= end
    || end !== total || !Array.isArray(history.items) || history.items.length !== end - start) return false;
  return displayedFinalAcknowledgement({
    messages: historyMessages(history).filter((message) => message.kind !== "subagent"),
    final: current?.latestFinal,
    selectTask: true, taskId: id,
  });
}

function historyRegressesConfirmedExchange(history, incoming, priorHead, final) {
  if (!priorHead || history.end !== history.total || !readMarker.finalIdentity(final)) return false;
  const retained = answerTarget(priorHead.messages, final);
  if (!retained || !Number.isSafeInteger(retained.historyOrder)
    || history.start > Math.floor(retained.historyOrder / 1000)) return false;

  const observed = answerTarget(incoming, { ...final, revision: 0 });
  if (observed?.role !== "agent" || Number(observed.terminalRevision || 0) < Number(final.revision)
    || (retained.text?.trim() && !observed.text?.trim())) return true;

  const isRoot = message => message.role === "user" && message.turnUserSlot === "root"
    && completedConversationTurnVisible([message], final);
  const retainedRoot = priorHead.messages.find(isRoot);
  if (!retainedRoot) return false;
  const retainedAliases = submissionAliases(retainedRoot);
  return !incoming.some(message => {
    if (!isRoot(message)) return false;
    const aliases = submissionAliases(message);
    if (retainedAliases.length && aliases.length) return aliases.some(alias => retainedAliases.includes(alias));
    return !retainedRoot.itemId || identityKey(message) === identityKey(retainedRoot);
  });
}

function applyOpened(result, options) {
  // The live card is retired before its durable replacement is painted.
  return agentHub.preserveChatSelection(() => applyOpenedContent(result, options));
}

function applyOpenedContent(result, {
  preserveScroll = false,
  skipSnapshot = false,
  selectTask = true,
  exactNavigation = null,
  settleHistory = true,
  preparedHistory = null,
} = {}) {
  const historyReceivedAtMs = preparedHistory?.receivedAtMs ?? Date.now();
  const historyProjectionStarted = preparedHistory?.projectionStarted ?? commandTrace.now();
  const history = result?.history;
  if (!history) {
    applySnapshot(result?.snapshot);
    return;
  }
  const id = taskId(history.provider, history.threadId, history.streamId);
  const staleSnapshot = !result?.focusedTurn && snapshotResponseIsStale(result);
  const firstCurrentPage = staleSnapshot && selectTask && (!exactNavigation || (exactNavigation.turnTarget
    && readMarker.finalIdentity(exactNavigation.turnTarget) === readMarker.finalIdentity(snapshotTask(lastSnapshot, id)?.latestFinal)))
    && firstCurrentLatestHistory(result, id);
  if (staleSnapshot) {
    const commandId = commandTrace.objectId(result);
    if (commandId) commandTrace.record("ui-control", "history-page-decision", 0, commandId, {
      trigger: "first-open", render: firstCurrentPage ? "current" : "stale",
      count: Array.isArray(history.items) ? history.items.length : 0,
    });
  }
  if (staleSnapshot && !firstCurrentPage) {
    // The embedded history belongs to the same old open-task response as its
    // snapshot. Keep any newer final already rendered while finishing the
    // user's navigation, then load this Thread from its current authority.
    if (selectTask) {
      rememberSelectedTaskId(id);
      agentHub.selectTask(id);
      void settleOpenedTaskHistory(id, {
        ...(history.streamId ? { streamId: history.streamId } : {}),
        provider: history.provider,
        threadId: history.threadId,
      }, { traceId: commandTrace.objectId(result) });
    }
    if (!skipSnapshot) void refresh();
    return;
  }
  // History and its optional global snapshot have separate authority. Retain
  // the newer snapshot, but display the exact still-current first local page
  // without awaiting another provider/history refresh. Read ACK remains owned
  // by the existing rendered-final/after-paint path below.
  if (firstCurrentPage) skipSnapshot = true;
  if (history.notModified === true) {
    const page = historyPageByTask.get(id);
    if (page) page.version = history.version;
    return;
  }
  const retainsPinnedFocus = Boolean(result.focusedTurn && (exactNavigation?.pinId || exactNavigation?.turnTarget));
  if (exactNavigation?.searchHit) {
    focusedHistoryWindowByTask.set(id, {
      searchHit: exactNavigation.searchHit,
      searchContext: exactNavigation.searchContext,
      searchOrder: exactNavigation.searchOrder,
    });
  } else if (selectTask && focusedHistoryWindowByTask.get(id)?.searchHit) {
    clearFocusedHistoryWindow(id);
  }
  const existingPage = historyPageByTask.get(id);
  const previousPage = existingPage && sameIdentity(existingPage.identity, history) ? existingPage : null;
  const latestFinal = snapshotTask(lastSnapshot, id)?.latestFinal;
  const snapshotFinalIdentity = readMarker.finalIdentity(latestFinal);
  const previousRange = previousPage?.ranges.at(-1);
  const itemsVersion = !result.focusedTurn && !exactNavigation && history.transportTruncated !== true
    ? history.itemsVersion : "";
  if (!selectTask && skipSnapshot && previousRange && !previousPage.loading && !preparedHistory
    && itemsVersion && itemsVersion === previousPage?.itemsVersion
    && snapshotFinalIdentity === previousPage.snapshotFinalIdentity
    && (history.recoveryDeferred === true) === previousPage.recoveryDeferred
    && history.start === previousRange.start && history.end === previousRange.end
    && !liveCardsByTask.has(id) && !liveUserMessagesByTask.has(id) && !focusedHistoryWindowByTask.has(id)) {
    previousRange.nextBefore = history.nextBefore;
    previousPage.nextBefore = history.nextBefore;
    previousPage.total = history.total;
    previousPage.messageTotal = history.messageTotal;
    previousPage.version = history.version ?? "";
    syncHistoryPagination(id);
    return "metadata-only";
  }
  const incoming = preparedHistory?.messages
    ?? historyMessages(history, retainsPinnedFocus || exactNavigation?.searchHit ? null : result.focusedTurn);
  // The head can grow through a live turn while the durable exchange is still
  // incomplete in the reply. Keep the accepted page and cursor together.
  if (!result.focusedTurn && !exactNavigation && historyRegressesConfirmedExchange(
    history, incoming, previousPage?.ranges.at(-1), latestFinal,
  )) {
    const traceId = commandTrace.objectId(result) || commandTrace.objectId(history);
    if (traceId) commandTrace.record("ui-control", "history-page-decision", 0, traceId,
      { ...stableIdentity(history), decision: "stale-terminal", turnId: latestFinal.turnId,
        terminalRevision: Number(latestFinal.revision) });
    if (selectTask) {
      rememberSelectedTaskId(id);
      agentHub.selectTask(id);
    }
    return false;
  }
  const newest = applyLiveCitationHandoff(incoming, liveCardsByTask.get(id));
  if (retainsPinnedFocus) setFocusedHistoryWindow(id, result, exactNavigation);
  if (retainsPinnedFocus && previousPage && !exactNavigation?.turnTarget) {
    historyByTask.set(id, displayedHistory(id));
  } else {
    const provisionalRange = previousPage?.recoveryDeferred ? previousPage.ranges.at(-1) : null;
    // Recovery may have inserted a turn inside the overlapping cold page.
    // Use the canonical order rather than appending the restored turn.
    const replacesProvisional = provisionalRange && history.recoveryDeferred !== true
      && provisionalRange.start < history.end && provisionalRange.end >= history.start;
    const priorRanges = result.focusedTurn && !exactNavigation?.turnTarget ? [] : previousPage?.ranges ?? [];
    const focused = focusedHistoryWindowByTask.get(id);
    const ranges = refreshHistoryRanges(priorRanges, history, newest, {
      replace: replacesProvisional, addressedMessages: focused?.addressedCanonical ? focused.messages : [],
      liveUsers: liveUserMessagesByTask.get(id),
    });
    displayHistoryRanges(id, ranges);
    historyPageByTask.set(id, {
      identity: stableIdentity(history),
      snapshotFinalIdentity,
      reusable: previousPage?.reusable === true,
      ranges,
      total: history.total,
      messageTotal: history.messageTotal,
      nextBefore: ranges.at(-1).nextBefore,
      loading: !settleHistory && history.nextBefore != null,
      recoveryDeferred: history.recoveryDeferred === true,
      version: history.version ?? "",
      itemsVersion,
    });
  }
  const liveBefore = liveCardsByTask.get(id) ?? null;
  const liveCleared = clearDurablyCompletedLiveCard(id);
  if (selectTask) rememberSelectedTaskId(id);
  if (!skipSnapshot && result?.snapshot?.notModified !== true) {
    try {
      applySnapshot(result?.snapshot);
    } catch (error) {
      if (!window.AgentHubSnapshotTransport.isBaselineError(error)) throw error;
      void refresh();
    }
  }
  if (!skipSnapshot && result?.snapshotDeferred === true && !result.historyContextDeferred) void refresh();
  if (selectTask) agentHub.selectTask(id);
  syncHistoryPagination(id);
  const renderedMessages = renderTaskMessages(id, { preserveScroll, exactNavigation });
  const historyTraceId = commandTrace.objectId(result) || commandTrace.objectId(history);
  if (historyTraceId) commandTrace.record("ui-render", "history-page-apply",
    commandTrace.now() - historyProjectionStarted, historyTraceId, {
      streamId: history.streamId, provider: history.provider, threadId: history.threadId,
      count: newest.length, clientAssetRevision: "hub436.history.1",
    });
  traceHistoryCard(id, history, {
    liveBefore,
    cleared: liveCleared,
    commandId: commandTrace.objectId(result) || commandTrace.objectId(history) || commandTrace.newId(),
  });
  // Join the existing server terminal-history span using the original durable
  // client identity, not this background read's unrelated control request ID.
  // Retrieval and a visible paint opportunity are distinct diagnostic facts.
  const finalMessage = newest.findLast((message) => message.role === "agent"
    && ["completed", "failed", "cancelled"].includes(message.projectionState));
  const rootUser = finalMessage && newest.find((message) => message.role === "user"
    && message.turnUserSlot === "root" && message.provider === finalMessage.provider
    && message.threadId === finalMessage.threadId && message.turnId === finalMessage.turnId);
  if (rootUser?.clientUserMessageId) {
    const incomingFinal = incoming === newest ? finalMessage : incoming.find((message) => message.id === finalMessage.id);
    const incomingReferences = incomingFinal?.responseAnnotationReferences;
    const metadata = { streamId: history.streamId, provider: finalMessage.provider,
      threadId: finalMessage.threadId, turnId: finalMessage.turnId,
      terminalRevision: finalMessage.terminalRevision, requestTraceId: historyTraceId,
      citationItemId: finalMessage.itemId,
      serverReleaseId: boundedTraceIdentifier(serverIdentity(lastSnapshot)?.releaseId),
      ...(Array.isArray(incomingReferences) ? { historyCitationReferenceCount: incomingReferences.length } : {}) };
    commandTrace.record("ui-control", "history-retrieved", 0, rootUser.clientUserMessageId,
      { ...metadata, ...citationInputCounts(incomingReferences, incoming, incomingFinal) }, historyReceivedAtMs);
    if (selectedTaskId === id && document.documentElement.dataset.view === "chat"
      && renderedMessages?.some((message) => message.id === finalMessage.id)) {
      const navigationGeneration = navigationIntents.capture();
      const page = historyPageByTask.get(id);
      const route = window.location.hash;
      const terminalNode = document.querySelector(`[data-chat-pane] [data-message-id="${CSS.escape(finalMessage.id)}"]`);
      commandTrace.afterPaint("ui-render", "history-terminal-paint", historyProjectionStarted,
        rootUser.clientUserMessageId, metadata,
        () => {
          const body = terminalNode.querySelector(":scope > .msg-body");
          const result = citationPaintResult(body);
          const viewport = terminalNode.closest("[data-chat-scroll]");
          const userNode = viewport?.querySelector(`[data-message-id="${CSS.escape(rootUser.id)}"]`);
          return { ...result, metadata: { ...result.metadata,
            textInViewport: result.metadata.textRendered && Boolean(viewport && liveContentIntersectsViewport(body, viewport)),
            rootUserRendered: Boolean(userNode?.getClientRects().length),
            rootUserInViewport: Boolean(userNode && liveContentIntersectsViewport(userNode, viewport)),
          } };
        },
        () => navigationIntents.current(navigationGeneration)
          && selectedTaskId === id && document.documentElement.dataset.view === "chat"
          && window.location.hash === route && historyPageByTask.get(id) === page
          && terminalNode?.isConnected === true && terminalNode.getClientRects().length > 0
          && historyWindowByTask.get(id)?.some((message) => message.id === finalMessage.id
            && message.provider === finalMessage.provider && message.threadId === finalMessage.threadId
            && message.turnId === finalMessage.turnId && message.terminalRevision === finalMessage.terminalRevision
            && message.projectionState === finalMessage.projectionState));
    }
  }
  renderTaskQueue(id, lastSnapshot);
  if (result.focusedMessage && !exactNavigation) {
    window.requestAnimationFrame(() => agentHub.focusMessage?.({
      turnId: result.focusedMessage.turnId,
      itemId: result.focusedMessage.itemId,
    }));
  }
  if (settleHistory && selectTask && !result.focusedTurn) {
    void settleOpenedTaskHistory(id, {
      ...(history.streamId ? { streamId: history.streamId } : {}),
      provider: history.provider,
      threadId: history.threadId,
    });
  }
  const task = lastSnapshot?.tasks?.find(
    (item) => item.provider === history.provider && item.threadId === history.threadId,
  );
  updateHistoryCatchUp(id, history, task);
}

function readMarkerMetadata(id, final) {
  return { streamId: id, provider: final.provider, threadId: final.threadId,
    turnId: final.turnId, terminalRevision: Number(final.revision),
    codeMarker: READ_MARKER_CODE, documentId: documentInstanceId, clientAssetRevision,
    instanceId: lastSnapshot?.server?.process?.instanceId,
    releaseId: lastSnapshot?.server?.process?.releaseId };
}

function readMarkerSurfaces(id) {
  const key = CSS.escape(id ?? "");
  const tabs = [...document.querySelectorAll(`[data-stream-task-id="${key}"]`)];
  const cards = [...document.querySelectorAll(`[data-activity-task-id="${key}"]`)];
  return { tabReady: tabs.some((node) => node.hasAttribute("data-answer-ready")),
    cardReady: cards.some((node) => node.hasAttribute("data-answer-ready")),
    tabPresent: tabs.length > 0, cardPresent: cards.length > 0 };
}

function displayedReadCard(id, final) {
  if (document.visibilityState !== "visible" || document.documentElement.dataset.view !== "chat"
    || selectedTaskId !== id) return null;
  const focused = focusedHistoryWindowByTask.get(id);
  if (focused && !focused.priorityFinal) return null;
  const selected = snapshotTask(lastSnapshot, id);
  const current = readyFinal(selected);
  if (readMarker.finalIdentity(current) !== readMarker.finalIdentity(final)) return null;
  // Only canonical opened history proves the exact final, never snapshot arrival.
  if (!displayedFinalAcknowledgement({ messages: displayedHistory(id), final,
    selectedTaskId, taskId: id })) return null;
  const pane = document.querySelector("[data-chat-pane]");
  if (pane?.dataset.streamChatTaskId !== id || !pane.getClientRects().length) return null;
  const card = [...pane.querySelectorAll("[data-role='agent'][data-turn-id]")].findLast((node) => (
    node.dataset.provider === final.provider && node.dataset.threadId === final.threadId
    && node.dataset.turnId === final.turnId && Number(node.dataset.terminalRevision) === Number(final.revision)
    && node.getClientRects().length
  )) ?? null;
  if (card && (focused?.priorityFinal || selected?.priorityFinal)) {
    const viewport = document.querySelector("[data-chat-scroll]")?.getBoundingClientRect();
    const rect = card.getBoundingClientRect();
    if (!viewport || rect.top >= viewport.bottom || rect.bottom <= viewport.top) return null;
  }
  return card;
}

function projectReadReceipt(id, entry, tracePaint = true) {
  const current = snapshotTask(lastSnapshot, id);
  if (!current) return;
  const model = modelTask(current, lastSnapshot, selectedTaskId, selectedTaskId);
  agentHub.patchTask(id, { unread: model.unread, readyAnswers: model.readyAnswers, readyFinal: model.readyFinal,
    readyAnswerTail: model.readyAnswerTail, readyAnswerFailure: model.readyAnswerFailure,
    readyAnswerPage: model.readyAnswerPage, status: model.status, statusLabel: model.statusLabel });
  if (!tracePaint) return;
  commandTrace.afterPaint("ui-render", "read-marker-clear", entry.viewedAt, entry.commandId,
    readMarkerMetadata(id, entry.final), () => {
      if (readMarker.finalIdentity(snapshotTask(lastSnapshot, id)?.latestFinal) !== entry.identity) {
        return { outcome: "cancelled", metadata: { render: "superseded" } };
      }
      const surfaces = readMarkerSurfaces(id);
      const cleared = !surfaces.tabReady && !surfaces.cardReady;
      return { outcome: cleared && surfaces.tabPresent ? "succeeded" : "cancelled",
        metadata: { ...surfaces, render: cleared ? "cleared" : "pending" } };
    });
}

async function acknowledgeTaskFinal(id, entry) {
  const final = entry.final;
  const result = await control("mark-task-read", { final, streamId: id, clientTraceId: entry.commandId,
    ...(entry.scope ? { scope: entry.scope } : {}) });
  const confirmed = result?.marked === true
    && readMarker.finalIdentity(result.final) === entry.identity
    && readMarker.cursorCovers(entry.final, result);
  commandTrace.record("ui-render", "read-marker-receipt", commandTrace.now() - entry.viewedAt,
    entry.commandId, { ...readMarkerMetadata(id, final), render: confirmed ? "confirmed" : "unconfirmed" });
  entry.phase = confirmed ? "confirmed" : "retry";
  if (confirmed) {
    const key = readMarker.threadIdentity(final);
    if ((lastSnapshot?.tasks ?? []).some((task) => task.provider === final.provider && task.threadId === final.threadId)) {
      retainReadMarker(confirmedReadCursorByThread, key,
        readMarker.newerReceipt(confirmedReadCursorByThread.get(key), { final: result.final, cursor: result.cursor }));
    }
    projectReadReceipt(id, entry, !entry.locallyViewed);
  } else if (result?.reason === "stale-final") void refresh();
  return result;
}

agentHub.on("activity:clear-ready", ({ interstreamOnly }) => runAction(async () => {
  const targets = (lastSnapshot?.tasks ?? []).flatMap(task => {
    if (!task.unread || !task.latestFinal) return [];
    const summary = task.readyAnswerQueue;
    const queue = unreadAnswerQueue(task);
    const preferred = readyFinal(task, queue);
    const final = summary ? readyQueueEntry(summary.tail) : queue ? queue.at(-1) : readyQueueEntry(task.latestFinal);
    const failed = summary ? readyQueueEntry(summary.failed) : queue
      ? queue.some(answer => answer.status === "failed") : readyQueueEntry(preferred)?.status === "failed";
    if (!final || (interstreamOnly && (!preferred?.interstreamOnly || final.status === "failed" || failed))) return [];
    return [{ id: taskId(task.provider, task.threadId, task.streamId), final }];
  });
  const results = await Promise.allSettled(targets.map(({ id, final }) =>
    acknowledgeTaskFinal(id, {
      final, scope: interstreamOnly ? "interstream" : "all", identity: readMarker.finalIdentity(final),
      commandId: commandTrace.newId(), viewedAt: commandTrace.now(),
    })));
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
}));

function considerDisplayedFinal(id) {
  const task = snapshotTask(lastSnapshot, id);
  if (task?.readyAnswerQueue || Array.isArray(task?.readyAnswers)) return; // Queue entries use their exact read action.
  const final = readyFinal(task);
  const identity = readMarker.finalIdentity(final);
  if (!identity || task.unread !== true || !displayedReadCard(id, final)
    || readMarker.cursorCovers(final, confirmedReadCursorByThread.get(readMarker.threadIdentity(final)))) return;
  let entry = acknowledgedFinalByTask.get(id);
  if (entry?.identity === identity && ["paint", "pending", "confirmed"].includes(entry.phase)) return;
  if (entry?.identity !== identity) {
    entry = { identity, final: { ...final }, commandId: commandTrace.newId(), phase: "retry" };
    retainReadMarker(acknowledgedFinalByTask, id, entry);
  }
  entry.phase = "paint";
  entry.paintStarted = commandTrace.now();
  commandTrace.record("ui-render", "read-marker-view", 0, entry.commandId,
    readMarkerMetadata(id, final), Date.now(), "started");
  // Read admission is independent of the diagnostic queue/paint cap.
  entry.paintFrame = window.requestAnimationFrame(() => {
    entry.paintFrame = window.requestAnimationFrame(() => {
      entry.paintFrame = null;
      const card = displayedReadCard(id, final);
      if (!card || acknowledgedFinalByTask.get(id) !== entry || entry.phase !== "paint") {
        cancelReadPaint(id, entry, "superseded");
        return;
      }
      entry.phase = "pending";
      entry.viewedAt = commandTrace.now();
      const firstLocalView = !entry.locallyViewed;
      entry.locallyViewed = true;
      const rect = card.getBoundingClientRect();
      if (firstLocalView) projectReadReceipt(id, entry);
      void acknowledgeTaskFinal(id, entry).catch(() => { entry.phase = "retry"; });
      commandTrace.record("ui-render", "read-marker-view", commandTrace.now() - entry.paintStarted,
        entry.commandId, { ...readMarkerMetadata(id, final), render: "viewed",
          viewport: rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth });
    });
  });
}

document.querySelector("[data-chat-scroll]")?.addEventListener("scroll", (event) => {
  selectedFinalPaint?.resume();
  resumeFirstResponsePaint(selectedTaskId, event.currentTarget);
  if (focusedHistoryWindowByTask.get(selectedTaskId)?.priorityFinal) considerDisplayedFinal(selectedTaskId);
}, { passive: true });

function cancelReadPaint(id, entry, render) {
  if (entry.paintFrame != null) window.cancelAnimationFrame(entry.paintFrame);
  entry.paintFrame = null;
  entry.phase = "retry";
  commandTrace.record("ui-render", "read-marker-view", commandTrace.now() - entry.paintStarted,
    entry.commandId, { ...readMarkerMetadata(id, entry.final), render }, Date.now(), "cancelled");
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") {
    selectedFinalPaint?.pause();
    for (const [id, entry] of acknowledgedFinalByTask) if (entry.phase === "paint") cancelReadPaint(id, entry, "hidden");
    return;
  }
  if (resumeAddressedContext) {
    const resume = resumeAddressedContext;
    resumeAddressedContext = null;
    requestAnimationFrame(resume);
  }
  considerDisplayedFinal(selectedTaskId);
  selectedFinalPaint?.resume();
  resumeFirstResponsePaint(selectedTaskId);
  const task = snapshotTask(lastSnapshot, selectedTaskId);
  if (document.documentElement.dataset.view === "chat" && task
    && projectedActiveUserRun(selectedTaskId, task) && !liveCardsByTask.get(selectedTaskId)?.finalItemCompleted) {
    void refresh();
  }
});

function dataUrlBody(dataUrl) {
  const match = String(dataUrl ?? "").match(/^data:([^;,]+);base64,(.+)$/u);
  if (!match) throw new Error("Файл имеет неподдерживаемый формат");
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return { type: match[1], body: bytes };
}

const attachmentUploader = window.AgentHubAttachmentUpload.create({
  request: async (path, init) => {
    const { traceUploadId, traceAttemptId, traceRequestId, traceHttpRequestId, traceChunkIndex, ...wireInit } = init ?? {};
    const identity = { traceUploadId, traceAttemptId, traceRequestId, traceHttpRequestId, traceChunkIndex };
    await commandTrace.upload("local-session", () => localSessionReady,
      { uploadId: traceUploadId, uploadAttemptId: traceAttemptId, messageRequestId: traceRequestId,
        httpRequestId: traceHttpRequestId, chunkIndex: traceChunkIndex });
    const signal = AbortSignal.any([...(wireInit.signal ? [wireInit.signal] : []), AbortSignal.timeout(30_000)]);
    return hubFetch(path, { ...wireInit, signal, headers: { ...authorizationHeaders(), ...wireInit.headers } }, true, identity);
  },
  trace: (action, operation, { traceUploadId, traceAttemptId, traceRequestId, traceHttpRequestId, traceChunkIndex } = {}) =>
    commandTrace.upload(action, operation, { uploadId: traceUploadId, uploadAttemptId: traceAttemptId,
      messageRequestId: traceRequestId, httpRequestId: traceHttpRequestId, chunkIndex: traceChunkIndex }),
});
window.AgentHubAttachmentCapabilities = () => attachmentUploader.capabilities();

async function uploadAttachment(attachment, options) {
  if (attachment?.blobId) return attachmentUploader.upload(attachment, options);
  if (Number(attachment?.size) > 20 * 1024 * 1024
    || String(attachment?.dataUrl ?? "").length > 28 * 1024 * 1024) {
    throw new Error("Устаревший формат вложения ограничен 20 МБ. Выбери файл снова.");
  }
  if (vscode) {
    return bridgeCall("upload-attachment", {
      name: attachment.name ?? "attachment.bin",
      type: attachment.type ?? "application/octet-stream",
      dataUrl: attachment.dataUrl,
    });
  }
  await localSessionReady;
  const file = dataUrlBody(attachment.dataUrl);
  const response = await hubFetch("/api/attachment", {
    method: "POST",
    headers: {
      ...authorizationHeaders(),
      "Content-Type": file.type,
      "X-Agent-Hub-File-Name": encodeURIComponent(String(attachment.name ?? "attachment.bin")),
    },
    body: file.body,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.path) {
    throw new Error(String(payload.error ?? "Не удалось загрузить файл"));
  }
  return payload.path;
}

async function runAction(operation, onError = null, commandId, traceMetadata) {
  try {
    return await commandTrace.measure("ui-interaction", "intent-handler", operation, commandId, undefined, traceMetadata);
  } catch (error) {
    onError?.(error);
    agentHub.toast(error?.agentHubComposerRecoveryFailed === true
      ? clientCopy("chat.inputs.recoveryAttachmentsFailed", "Сообщение отклонено. Браузер не сохранил вложения; повтори отправку до перезагрузки страницы.")
      : hubErrorMessage(error));
    return null;
  }
}

function replaceRoute(hash) {
  history.replaceState(history.state, "", hash);
}

async function readStreamSelectionTurn(identity, turnId, revision, signal, onDispatch) {
  try {
    const opened = await control("open-turn", {
      ...identity, taskThreadId: identity.threadId, turnThreadId: identity.threadId,
      turnId, answerRevision: revision, historyOnly: true,
    }, { signal, onDispatch });
    verifiedTaskHistory(opened.history, identity);
    const turn = opened.focusedTurn;
    if (turn?.provider === identity.provider && focusedTurnTaskThreadId(turn) === identity.threadId
      && turn.turnThreadId === identity.threadId && turn.turnId === turnId
      && (!revision || turn.terminalRevision === revision)) return opened;
  } catch (error) {
    if (!String(error.message).includes("Ход не найден в журнале")) throw error;
  }
  return null;
}

async function readStreamSelectionAnchor(identity, saved, signal, onDispatch) {
  if (Number.isSafeInteger(saved.historyOrder)) {
    const history = verifiedTaskHistory(await control("task-history", {
      ...identity, before: Math.floor(saved.historyOrder / 1000) + 1, limit: 20, refreshSource: false,
    }, { signal, onDispatch }), identity);
    return historyMessages(history).some(message => message.id === saved.anchor.id) ? { history } : null;
  }
  const opened = saved.turnId
    ? await readStreamSelectionTurn(identity, saved.turnId, undefined, signal, onDispatch) : null;
  if (!opened) return null;
  const focus = opened.history.focusedItem;
  const canonical = focus?.id === saved.turnId && focus.provider === identity.provider && focus.threadId === identity.threadId;
  const messages = canonical ? historyMessages({ ...opened.history, items: [focus] })
    : focusedHistoryMessages(opened.focusedTurn);
  return messages.some(message => message.id === saved.anchor.id) ? opened : null;
}

function firstHistoryPaint(started, traceId, metadata, isCurrent) {
  return new Promise(resolve => {
    if (!commandTrace.afterPaint("ui-render", "history-page-paint", started, traceId, metadata,
      null, isCurrent, resolve)) resolve();
  });
}

function retainedSelectionPage(id, identity, saved) {
  const page = historyPageByTask.get(id);
  return page && sameIdentity(page.identity, identity) && historyWindowByTask.has(id)
    && (!focusedHistoryWindowByTask.has(id) || saved) ? page : null;
}

agentHub.setColdHistorySelection((id, saved) => {
  const identity = taskIdentity(id);
  return Boolean(identity && !retainedSelectionPage(id, identity, saved));
});

function selectChatTask({ id, selectionStarted, selectionTraceId, selectionSource, reuseActiveChat,
  presentAfterDispatch = false, presentLocalTail = false, preservePane = false, retainedPresentation = null }) {
  const identity = taskIdentity(id);
  const streamRoute = `#/chat/stream/${encodeURIComponent(id)}`;
  const canReuseActiveChat = reuseActiveChat && selectedTaskId === id
    && (!pendingSelectionId || pendingSelectionId === id)
    && (!location.hash || location.hash === streamRoute);
  if (!identity) {
    const draft = emptyStreamModels(lastSnapshot ?? {}, id).find((task) => task.id === id);
    if (!draft || canReuseActiveChat) return null;
    beginNavigation();
    pendingSelectionId = id;
    rememberSelectedTaskId(id);
    replaceRoute(streamRoute);
    agentHub.selectTask(id);
    return null;
  }
  const page = historyPageByTask.get(id);
  const task = snapshotTask(lastSnapshot, id);
  const priority = priorityOnOpen(task);
  const saved = agentHub.savedChatPosition(id);
  const focusedTurn = focusedHistoryWindowByTask.get(id)?.turnTarget;
  const selectionConfirmed = () => sameIdentity(chatSelectionAttempt?.identity, identity)
    ? chatSelectionAttempt.confirmed
    : sameIdentity(lastSnapshot?.tasks?.find(task => task.selected), identity);
  if (canReuseActiveChat && !priority && !focusedTurn
    && page && sameIdentity(page.identity, identity) && historyWindowByTask.has(id)
    && selectionConfirmed()
    && (!saved?.anchor.id || saved.pinned || displayedHistory(id).some(message => message.id === saved.anchor.id))) return null;
  // Painting history can succeed even when the independently ordered selection
  // fails. Only the current navigation's committed response confirms it.
  const attempt = { identity, confirmed: false };
  chatSelectionAttempt = attempt;
  pendingSelectionId = id;
  rememberSelectedTaskId(id);
  if (!saved && focusedTurn) clearFocusedHistoryWindow(id);
  const retained = retainedSelectionPage(id, identity, saved);
  const traceId = selectionTraceId || commandTrace.newId();
  const started = Number.isFinite(selectionStarted) ? selectionStarted : performance.now();
  const tracedIdentity = { ...identity, clientTraceId: traceId };
  const finishCatalog = () => commandTrace.measure("ui-render", "history-catalog-selection",
    () => agentHub.finishHistoryCatalogSelection(id), traceId);
  const openHistory = () => control("open-task", taskOpenParams(tracedIdentity, { limit: 30 }));
  const selectOnServer = (deferSnapshot = true, onDispatch) => control("select-task", taskOpenParams(tracedIdentity, {
    ...(deferSnapshot && { deferSnapshot: true }),
  }), { onDispatch });
  let routeTraced = false;
  const traceSelectionRoute = () => {
    if (!selectionTraceId || routeTraced) return;
    routeTraced = true;
    commandTrace.record("ui-navigation", selectionSource === "stream" ? "stream-route" : "workspace-route",
      performance.now() - started, traceId, identity);
  };
  const replaceSelectionRoute = () => {
    replaceRoute(streamRoute);
    traceSelectionRoute();
  };
  selectionTail = runNavigation(
    identity,
    async () => {
      const readPriority = priority && (retained || readMarker.finalIdentity(priority) !== readMarker.finalIdentity(task?.latestFinal))
        && !(retained && displayedFinalAcknowledgement({
          messages: displayedHistory(id), final: priority, selectedTaskId: id, taskId: id,
        }));
      const missingAnchor = saved?.anchor.id && !saved.pinned
        && !displayedHistory(id).some(message => message.id === saved.anchor.id);
      const independentFocus = lastSnapshot?.openTurnHistoryOnly === true && (readPriority || missingAnchor);
      const stageRetained = retainedPresentation && retained && !independentFocus && !priority;
      if (retainedPresentation && !stageRetained) agentHub.selectTask(id, retainedPresentation);
      if (readPriority && !independentFocus) return loadPriorityTurn(tracedIdentity, priority);
      if (missingAnchor && !independentFocus) {
        const fallback = unreadAnswerQueue(task)?.[0];
        if (!Number.isSafeInteger(saved.historyOrder)) {
          if (saved.turnId) {
            const opened = await loadAddressedTurn({ ...tracedIdentity, taskThreadId: identity.threadId,
              turnThreadId: identity.threadId, turnId: saved.turnId });
            if (opened.focusedTurn && focusedHistoryMessages(opened.focusedTurn).some(m => m.id === saved.anchor.id)) {
              return Object.assign(opened, { restoreTurnPosition: true });
            }
          }
          if (fallback) return Object.assign(await loadPriorityTurn(tracedIdentity, fallback), { fallbackAnswer: fallback });
          return Object.assign(await openHistory(), { missingTurn: true });
        }
        const [opened, around] = await Promise.all([
          openHistory(),
          control("task-history", { ...tracedIdentity, before: Math.floor(saved.historyOrder / 1000) + 1, limit: 20 }),
        ]);
        const aroundMessages = historyMessages(verifiedTaskHistory(around, identity));
        if (!aroundMessages.some(m => m.id === saved.anchor.id) && fallback) {
          return Object.assign(await loadPriorityTurn(tracedIdentity, fallback), { fallbackAnswer: fallback });
        }
        return Object.assign(opened, { aroundMessages });
      }
      if (retained && !independentFocus) {
        replaceSelectionRoute();
        const generation = navigationIntents.capture();
        const presentAndRefresh = async () => {
          if (!navigationIntents.current(generation) || selectedTaskId !== id) return;
          if (stageRetained) {
            // Prepare changed inputs while the outgoing chat still owns the DOM.
            if (!reusePreparedConversation(id)) renderTaskMessagesNow(id, { stageForSelection: true });
            syncHistoryPagination(id);
            agentHub.selectTask(id, retainedPresentation);
            considerDisplayedFinal(id);
          } else {
            agentHub.selectTask(id);
            syncHistoryPagination(id);
            if (!priority && reusePreparedConversation(id)) {
              considerDisplayedFinal(id);
            } else {
              renderTaskMessages(id, { preserveScroll: true, ...(priority ? { exactNavigation: {
                turnId: priority.turnId, turnTarget: priority, streamId: id } } : {}) });
            }
          }
          await firstHistoryPaint(started, traceId,
            { ...identity, clientAssetRevision: "hub414.history.1", trigger: "retained-page",
              count: historyWindowByTask.get(id)?.length ?? 0 },
            () => navigationIntents.current(generation) && selectedTaskId === id
              && sameIdentity(taskIdentity(id), identity) && historyPageByTask.get(id) === page
              && !document.hidden && document.documentElement.dataset.view === "chat");
          if (navigationIntents.current(generation) && selectedTaskId === id) {
            finishCatalog();
            void enqueueTaskHistoryLoad(id, identity, { preserveScroll: true, traceId });
          }
        };
        // Apply the server result only after the current local page has painted.
        // On ordinary warm selection, start the ordered request before rendering.
        if (stageRetained) {
          const presented = Promise.withResolvers();
          const scroller = document.querySelector("[data-chat-scroll]");
          let presenting = false;
          const show = () => {
            if (presenting) return;
            presenting = true;
            window.cancelAnimationFrame(fallback);
            scroller?.removeEventListener("wheel", show, true);
            presented.resolve(presentAndRefresh());
          };
          // Display the local page on the next frame if the session is slow.
          // An incoming wheel gesture needs the target viewport immediately.
          const fallback = window.requestAnimationFrame(show);
          scroller?.addEventListener("wheel", show, { capture: true, passive: true });
          const selection = selectOnServer(!vscode, show);
          void selection.then(show, show);
          const [snapshot] = await Promise.all([selection, presented.promise]);
          return { retainedHistory: true, snapshot };
        }
        const [, snapshot] = await Promise.all([presentAndRefresh(), selectOnServer(!vscode)]);
        return { retainedHistory: true, snapshot };
      }
      const generation = navigationIntents.capture();
      // A cold local page can paint and acknowledge its exact final while the
      // independently ordered selection is still waiting for persistence.
      const stillOpening = () => navigationIntents.current(generation) && sameIdentity(taskIdentity(id), identity);
      const currentFocusFinal = () => {
        if (!stillOpening()) return null;
        const current = snapshotTask(lastSnapshot, id);
        if (!current?.unread) return null;
        const queue = unreadAnswerQueue(current);
        if (queue) return queue[0] ?? null;
        return !missingAnchor && current.priorityFinal === readyFinal(current) ? current.priorityFinal : null;
      };
      const currentOpeningPriority = () => stillOpening() && selectedTaskId === id
        ? priorityOnOpen(snapshotTask(lastSnapshot, id)) : null;
      const focusPriority = answer => {
        const target = answerTarget(displayedHistory(id), answer);
        if (!target) return;
        agentHub.showSelectedTask();
        const exact = { streamId: id, turnId: answer.turnId, turnTarget: answer };
        if (!agentHub.focusLoadedAnswer(exact, target.itemId)) renderTaskMessages(id, { exactNavigation: exact });
      };
      const historyRead = { id, identity, controller: new AbortController() };
      coldSelectionRead = historyRead;
      syncHistoryPagination(id);
      replaceSelectionRoute();
      let shellShown = false;
      let shellFrame = null;
      const showShell = () => {
        if (shellFrame !== null) window.cancelAnimationFrame(shellFrame);
        shellFrame = null;
        if (shellShown || !stillOpening()) return;
        shellShown = true;
        agentHub.selectTask(id, { afterHistory: presentAfterDispatch,
          presentPane: presentAfterDispatch && !preservePane });
        commandTrace.afterPaint("ui-render", "stream-shell-paint", started, traceId, identity, null,
          () => stillOpening() && selectedTaskId === id && !document.hidden
            && document.documentElement.dataset.view === "chat");
      };
      const onDispatch = presentAfterDispatch ? () => {
        // Let the browser send the exact history request before preparing DOM.
        if (presentLocalTail) {
          showShell();
        } else if (shellFrame === null && !shellShown && stillOpening()) {
          shellFrame = window.requestAnimationFrame(showShell);
        }
      } : undefined;
      if (!presentAfterDispatch) showShell();
      else if (presentLocalTail) {
        // Keep local messages available if dispatch waits for the connection.
        shellFrame = window.requestAnimationFrame(showShell);
      }
      const knownFinal = snapshotTask(lastSnapshot, id)?.latestFinal;
      const signal = historyRead.controller.signal;
      const readLatest = () => control("task-history", {
        ...tracedIdentity, limit: 30, coldHistory: true,
        ...(knownFinal && { knownFinal: { provider: knownFinal.provider, threadId: knownFinal.threadId,
          turnId: knownFinal.turnId, revision: knownFinal.revision } }),
      }, { signal, onDispatch });
      const readFirstPage = async () => {
        let opened = independentFocus && missingAnchor
          ? await readStreamSelectionAnchor(tracedIdentity, saved, signal, onDispatch) : null;
        const restore = opened ? saved : null;
        let final = null;
        if (independentFocus && !opened) {
          // A replacement revision is a new read target under the same click.
          // Keep the original selection and follow only a changed unread target.
          let target = currentFocusFinal();
          while (target) {
            const result = await readStreamSelectionTurn(tracedIdentity, target.turnId, target.revision, signal, onDispatch);
            const current = currentFocusFinal();
            if (readMarker.finalIdentity(current) === readMarker.finalIdentity(target)) {
              opened = result;
              final = result ? target : null;
              break;
            }
            target = current;
          }
        }
        if (!opened) {
          signal.throwIfAborted();
          if (!stillOpening()) return null;
          const history = await readLatest();
          opened = bindSnapshotBaseline(commandTrace.associate({ history, snapshot: null }, traceId),
            responseSnapshotBaselines.get(history));
        }
        const history = verifiedTaskHistory(opened.history, identity);
        if (stillOpening()) {
          showShell();
          const options = { skipSnapshot: true, settleHistory: false };
          if (opened.focusedTurn) presentOpenedTurn(opened, final, options);
          else applyOpened(opened, options);
          if (restore) agentHub.restoreChatPosition(restore);
          const localPriority = independentFocus ? currentFocusFinal() : priority;
          if (!final && !restore && localPriority && historyPageByTask.has(id)) focusPriority(localPriority);
          const paintedPage = historyPageByTask.get(id);
          const firstPageVisible = () => {
            if (final) return agentHub.hasVisibleAnswer(final);
            if (restore) {
              const card = document.querySelector(`[data-chat-log] [data-message-id="${CSS.escape(restore.anchor.id)}"]`);
              const viewport = card?.closest("[data-chat-scroll]");
              return Boolean(viewport && liveContentIntersectsViewport(card, viewport));
            }
            return historyPageByTask.get(id) === paintedPage && paintedPage?.version === history.version;
          };
          await firstHistoryPaint(started, traceId,
            { ...identity, clientAssetRevision, trigger: restore ? "saved-anchor" : final ? "unread-final" : "cold-page",
              count: displayedHistory(id).length },
            () => stillOpening() && selectedTaskId === id
              && !document.hidden && document.documentElement.dataset.view === "chat" && firstPageVisible());
          const settle = () => {
            if (!paintedPage || historyPageByTask.get(id) !== paintedPage || paintedPage.version !== history.version) return;
            // Automatic older-page loading must not start during the first
            // paint just because the initial viewport is underfilled.
            if (paintedPage.loading) {
              paintedPage.loading = false;
              syncHistoryPagination(id);
            }
            if (stillOpening() && selectedTaskId === id) {
              void settleOpenedTaskHistory(id, identity, { preserveScroll: true, traceId });
            }
          };
          settle();
        }
        return history;
      };
      const read = readFirstPage().finally(() => {
        if (coldSelectionRead === historyRead) coldSelectionRead = null;
        if (stillOpening()) syncHistoryPagination(id);
        showShell();
        if (presentAfterDispatch && stillOpening()) {
          finishCatalog();
        }
      });
      const [history, selection] = await Promise.allSettled([read, selectOnServer()]);
      if (history.status === "rejected") throw history.reason;
      if (selection.status === "rejected") throw selection.reason;
      if (independentFocus) return {
        retainedHistory: true, openedEarly: true, history: history.value, snapshot: selection.value,
      };
      let selectionStateHandled = false;
      if (!priority && stillOpening() && selectedTaskId === id) {
        // A final can arrive while ordered selection is pending. Read the
        // selection's snapshot before deciding which exact answer to open.
        if (selection.value?.snapshotDeferred === true) await refresh({ afterCurrent: true });
        else applySnapshot(selection.value);
        selectionStateHandled = true;
      }
      const openingPriority = priority ?? currentOpeningPriority();
      if (openingPriority) {
        const stillOpeningPriority = () => readMarker.finalIdentity(currentOpeningPriority())
          === readMarker.finalIdentity(openingPriority);
        // The local page has already painted. Open the exact missing answer
        // after the ordered selection, since open-turn also selects a Stream.
        if (stillOpeningPriority()) {
          if (!answerTarget(displayedHistory(id), openingPriority)) {
            const opened = await loadPriorityTurn(tracedIdentity, openingPriority);
            if (stillOpeningPriority() && (opened.missingTurn || opened.focusedTurn?.turnId === openingPriority.turnId)) {
              return Object.assign(opened, { openingPriority });
            }
          } else if (!priority) focusPriority(openingPriority);
        }
      }
      return { retainedHistory: true, openedEarly: true, history: history.value, snapshot: selection.value, selectionStateHandled };
    },
    (result) => {
      if (!sameIdentity(taskIdentity(id), identity)) return;
      const traceAsyncOpen = selectionTraceId && !routeTraced && result.history;
      const previousPage = traceAsyncOpen ? historyPageByTask.get(id) : null;
      if (result.retainedHistory) {
        if (!result.selectionStateHandled) {
          if (result.snapshot?.snapshotDeferred === true) void refresh();
          else applySnapshot(result.snapshot);
        }
        if (result.openedEarly) agentHub.selectTask(id);
      }
      else if (result.aroundMessages) {
        const messages = result.aroundMessages;
        if (messages.some(message => message.id === saved.anchor.id)) {
          focusedHistoryWindowByTask.set(id, { savedAnchor: saved.anchor.id, messages });
        }
        applyOpened(result);
        agentHub.restoreChatPosition(saved);
      }
      else if (result.restoreTurnPosition) {
        presentOpenedTurn(result);
        agentHub.restoreChatPosition(saved);
      }
      else if (result.fallbackAnswer) presentOpenedTurn(result, result.fallbackAnswer);
      else if (result.openingPriority || (priority && result.focusedTurn?.turnId === priority.turnId)) {
        presentOpenedTurn(result, result.openingPriority ?? priority);
      } else if (result.missingTurn) presentOpenedTurn(result);
      else applyOpened(result);
      if (chatSelectionAttempt === attempt && sameIdentity(taskIdentity(id), identity)) {
        attempt.confirmed = true;
      }
      pendingSelectionId = "";
      const route = window.AgentHubNavigationTabs.resolvedChatRoute(result, identity);
      if (route.hash) {
        replaceRoute(route.hash);
        traceSelectionRoute();
      }
      if (traceAsyncOpen) {
        const generation = navigationIntents.capture();
        const canPaint = () => navigationIntents.current(generation) && selectedTaskId === id
          && sameIdentity(taskIdentity(id), identity) && !document.hidden
          && document.documentElement.dataset.view === "chat";
        commandTrace.afterPaint("ui-render", "stream-shell-paint", started, traceId, identity, null, canPaint);
        const page = historyPageByTask.get(id);
        if (page && page !== previousPage) {
          commandTrace.afterPaint("ui-render", "history-page-paint", started, traceId,
            { ...identity, trigger: result.missingTurn ? "missing-turn-fallback" : "addressed-page",
              count: historyWindowByTask.get(id)?.length ?? 0 }, null,
            () => canPaint() && historyPageByTask.get(id) === page);
        }
      }
    },
  ).finally(() => {
    if (chatSelectionAttempt !== attempt) return;
    if (pendingSelectionId === id) pendingSelectionId = "";
    agentHub.finishHistoryCatalogSelection();
  });
  return selectionTail;
}

agentHub.on("task:select", selectChatTask);

async function settleOpenedTaskHistory(id, identity, { preserveScroll = false, traceId } = {}) {
  await enqueueTaskHistoryLoad(id, identity, {
    traceId,
    refreshSource: true,
    onlyWhenSelected: true,
    preserveScroll,
    traceId,
  });
}

function mergeHistoryLoadRequest(previous, next) {
  if (!previous || !sameIdentity(previous.identity, next.identity)
    || previous.generation !== next.generation) return next;
  return {
    ...next,
    traceId: previous.traceId,
    queuedAt: previous.queuedAt,
    snapshotTraceId: previous.snapshotTraceId || next.snapshotTraceId,
    terminalSnapshotTraceId: next.terminalSnapshotTraceId || previous.terminalSnapshotTraceId,
    knownFinal: next.knownFinal ?? previous.knownFinal,
    refreshSource: previous.refreshSource || next.refreshSource,
    recoveryReadback: previous.recoveryReadback || next.recoveryReadback,
    preserveScroll: previous.preserveScroll || next.preserveScroll,
    onlyWhenSelected: previous.onlyWhenSelected && next.onlyWhenSelected,
    addressedNavigation: next.addressedNavigation ?? previous.addressedNavigation,
  };
}

function addressedHistoryIsCurrent(navigation) {
  return navigation?.hash === location.hash && currentNavigation(navigation);
}

function watchHistoryRecovery(id, { identity, traceId, knownFinal, addressedNavigation }) {
  const existing = historyRecoveryWaits.get(id);
  if (existing && !existing.controller.signal.aborted && sameIdentity(existing.identity, identity)
    && existing.addressedNavigation === addressedNavigation) {
    return existing.operation;
  }
  existing?.controller.abort();
  const controller = new AbortController();
  const { signal } = controller;
  const wait = { identity, controller, addressedNavigation };
  const current = () => !signal.aborted && selectedTaskId === id
    && (!directChatRoute() || addressedHistoryIsCurrent(addressedNavigation))
    && sameIdentity(taskIdentity(id), identity) && historyPageByTask.get(id)?.recoveryDeferred === true;
  wait.operation = (async () => {
    try {
      // The waiter never occupies the history read scheduler or owns a page.
      // Only a fresh, normally fenced readback can replace the visible range.
      while (current()) {
        const settled = await settleOptionalRead(() => control("task-history", {
          ...identity, clientTraceId: traceId, waitForHistoryRecovery: true,
        }, { signal }));
        if (settled.status === "rejected" || !current() || !sameIdentity(settled.value, identity)) return;
        if (settled.value.recoveryPending === true) continue;
        if (settled.value.recoveryPending !== false) return;
        if (historyRecoveryWaits.get(id) === wait) historyRecoveryWaits.delete(id);
        return await enqueueTaskHistoryLoad(id, identity, {
          traceId, knownFinal, recoveryReadback: true, preserveScroll: true, onlyWhenSelected: true, addressedNavigation,
        });
      }
    } finally {
      if (historyRecoveryWaits.get(id) === wait) historyRecoveryWaits.delete(id);
    }
  })();
  historyRecoveryWaits.set(id, wait);
  return wait.operation;
}

async function extendSettledHistoryToReadingAnchor(id, identity, history, { traceId, signal }) {
  const page = historyPageByTask.get(id);
  if (!page?.recoveryDeferred || history.recoveryDeferred || !sameIdentity(page.identity, identity)
    || !Number.isSafeInteger(history.start) || history.start < 1 || !Number.isSafeInteger(history.end)
    || !Array.isArray(history.items) || history.items.length !== history.end - history.start) return history;
  const anchorId = agentHub.currentChatReadingAnchor(id);
  const anchor = anchorId && historyWindowByTask.get(id)?.find(message => message.id === anchorId);
  if (!anchor?.turnId) return history;
  const isAnchorTurn = item => item.id === anchor.turnId
    && (item.provider ?? identity.provider) === anchor.provider
    && (item.threadId ?? identity.threadId) === anchor.threadId;
  if (history.items.some(isAnchorTurn)) return history;

  // Recovery moved the window past the reader. Read the adjacent canonical
  // range before swapping pages so the render can keep its existing anchor.
  // The byte budget can shorten text without invalidating either range.
  const settled = await settleOptionalRead(() => backgroundHttpScheduler.run(() =>
    control("task-history", {
      ...identity, before: history.start, limit: 30, clientTraceId: traceId,
    }, { signal })));
  const older = settled.value;
  if (!historyMatchesIdentity(older, identity)
    || historyPageByTask.get(id) !== page || older.total !== history.total
    || older.end !== history.start || !Number.isSafeInteger(older.start) || older.start < 0
    || !Array.isArray(older.items)
    || older.items.length !== older.end - older.start) return history;
  const anchorIndex = older.items.findIndex(isAnchorTurn);
  if (anchorIndex < 0) return history;
  const start = older.start + anchorIndex;
  return { ...history, start, nextBefore: start || null, itemsVersion: "",
    ...(older.transportTruncated ? { transportTruncated: true } : {}),
    items: [...older.items.slice(anchorIndex), ...history.items] };
}

function enqueueTaskHistoryLoad(id, identity, {
  refreshSource = false,
  recoveryReadback = false,
  preserveScroll = true,
  onlyWhenSelected = false,
  traceId = commandTrace.newId(),
  snapshotTraceId = "",
  terminalSnapshotTraceId = "",
  knownFinal = null,
  addressedNavigation = null,
} = {}) {
  let state = historyLoadStates.get(id);
  if (!state) {
    state = { pending: null, running: null };
    historyLoadStates.set(id, state);
  }
  state.pending = mergeHistoryLoadRequest(state.pending, {
    identity: stableIdentity(identity),
    generation: historyRequestGenerationByTask.get(id) ?? 0,
    traceId,
    queuedAt: performance.now(),
    snapshotTraceId,
    terminalSnapshotTraceId,
    knownFinal,
    refreshSource,
    recoveryReadback,
    preserveScroll,
    onlyWhenSelected,
    addressedNavigation,
  });
  if (state.running) return state.running;
  state.running = (async () => {
    visibleHistoryLoads.add(id);
    syncHistoryPagination(id);
    try {
      while (state.pending) {
        const pending = state.pending;
        state.pending = null;
        const addressAllowsHistory = () => id !== selectedTaskId || !directChatRoute()
          || addressedHistoryIsCurrent(pending.addressedNavigation);
        // Dispatch order cannot override a later explicit navigation/page
        // intent. Notifications during an older-page read also leave it owned
        // by that user request rather than cancelling it with a latest read.
        if ((historyRequestGenerationByTask.get(id) ?? 0) !== pending.generation
          || !sameIdentity(taskIdentity(id), pending.identity)
          || historyPageByTask.get(id)?.loading === true || !addressAllowsHistory()) continue;
        // Coalesced notifications for this identity request a later read, not
        // cancellation of the page already being read. Fence only dispatched
        // reads; explicit pagination and a changed Thread still supersede it.
        const request = beginHistoryRequest(id, pending.identity);
        // A late binding/layout read for another visible column still has an
        // owner. Only a selected-chat follow-up expires with the navigation.
        const controller = pending.onlyWhenSelected ? new AbortController() : null;
        if (controller) state.selectionRead = {
          identity: pending.identity, controller, addressedNavigation: pending.addressedNavigation,
        };
        const settled = await settleOptionalRead(() => backgroundHttpScheduler.run(
          () => {
            controller?.signal.throwIfAborted();
            commandTrace.record("ui-control", "history-queue", performance.now() - pending.queuedAt,
              pending.traceId, { ...pending.identity,
                requestTraceId: pending.terminalSnapshotTraceId || pending.snapshotTraceId,
                clientAssetRevision: "hub333.history.1" });
             const page = historyPageByTask.get(id);
             const sourceRefreshId = sameIdentity(page?.identity, pending.identity) ? page.sourceRefreshId : undefined;
             const refreshSource = pending.refreshSource || Boolean(sourceRefreshId);
             // A follow-up page can still precede indexing even after the
             // complete final has painted and ended browser catch-up.
             const latest = pending.identity.provider === "opencode" ? snapshotTask(lastSnapshot, id)?.latestFinal : null;
             const knownFinal = latest?.provider === pending.identity.provider
               && latest.threadId === pending.identity.threadId && readMarker.finalIdentity(latest)
               ? { provider: latest.provider, threadId: latest.threadId, turnId: latest.turnId, revision: latest.revision }
               : pending.knownFinal;
             return control("task-history", {
              ...pending.identity,
              clientTraceId: pending.traceId,
              limit: 30,
              includeActive: true,
              refreshSource,
               ...(knownFinal ? { knownFinal } : {}),
              ...(pending.recoveryReadback ? { recoveryReadback: true } : {}),
              ...(refreshSource ? { preferLocalHistory: true, sourceRefreshId } : {}),
              knownVersion: page?.version ?? "",
            }, { signal: controller?.signal });
          },
        ));
        if (controller) state.selectionRead = null;
        if (controller?.signal.aborted) continue;
        if (!addressAllowsHistory()) continue;
        const current = currentHistoryRequest(request);
        commandTrace.record("ui-control", "history-page-decision", 0, pending.traceId,
          { ...pending.identity, clientAssetRevision: "hub333.history.1",
            decision: settled.status === "rejected" ? "failed" : current ? "current" : "superseded",
            count: settled.value?.items?.length ?? 0 });
        if (settled.status === "rejected" || !current) continue;
        let history = verifiedTaskHistory(settled.value, pending.identity);
        const sameBinding = sameIdentity(taskIdentity(id), history);
        commandTrace.record("ui-control", "history-binding-decision", 0, pending.traceId,
          { ...stableIdentity(history), clientAssetRevision: "hub333.history.1",
            decision: sameBinding ? "current" : "changed", count: history.items?.length ?? 0 });
        if (!sameBinding) continue;
        if (pending.onlyWhenSelected && selectedTaskId !== id) continue;
        if (history?.notModified === true) {
          const page = historyPageByTask.get(id);
          if (page) page.version = history.version;
          if (selectedTaskId === id && page?.recoveryDeferred) void watchHistoryRecovery(id, pending);
          agentHub.settleChatReadingPosition(id, history);
          continue;
        }
        if (historyPageByTask.get(id)?.recoveryDeferred) {
          if (controller) state.selectionRead = { identity: pending.identity, controller };
          history = await extendSettledHistoryToReadingAnchor(id, pending.identity, history,
            { traceId: pending.traceId, signal: controller?.signal });
          if (controller) state.selectionRead = null;
          if (controller?.signal.aborted || !currentHistoryRequest(request)
            || !sameIdentity(taskIdentity(id), history)
            || (pending.onlyWhenSelected && selectedTaskId !== id)
            || !addressAllowsHistory()) continue;
        }
        let preparedHistory = null;
        const pageBeforeProof = historyPageByTask.get(id);
        const retained = historyWindowByTask.get(id);
        if (retained?.length && pageBeforeProof && sameIdentity(pageBeforeProof.identity, history)
          && history.transportTruncated === true && history.items?.some(item => (
            item.transportOriginalAnswerSha256 || item.messages?.some(message => message.transportOriginalTextSha256)
          ))) {
          const receivedAtMs = Date.now();
          const projectionStarted = commandTrace.now();
          const final = snapshotTask(lastSnapshot, id)?.latestFinal;
          const finalIdentity = readMarker.finalIdentity(final);
          const legacyFinal = finalIdentity && pageBeforeProof.snapshotFinalIdentity === finalIdentity ? final : null;
          const messages = await retainCompleteHistoryFinals(retained, historyMessages(history), legacyFinal);
          if (!currentHistoryRequest(request) || !sameIdentity(taskIdentity(id), history)
            || (pending.onlyWhenSelected && selectedTaskId !== id)
            || !addressAllowsHistory()) continue;
          if (historyPageByTask.get(id) === pageBeforeProof && historyWindowByTask.get(id) === retained
            && readMarker.finalIdentity(snapshotTask(lastSnapshot, id)?.latestFinal) === finalIdentity) {
            preparedHistory = { messages, receivedAtMs, projectionStarted };
          }
        }
        const applied = applyOpened({ history }, {
          preserveScroll: pending.preserveScroll,
          skipSnapshot: true,
          selectTask: false,
          preparedHistory,
        });
        if (applied === false) continue;
        agentHub.settleChatReadingPosition(id, history);
        const paintedPage = historyPageByTask.get(id);
        if (paintedPage && sameIdentity(paintedPage.identity, history)) {
          paintedPage.sourceRefreshId = history.sourceRefreshId;
          if (selectedTaskId === id && paintedPage.recoveryDeferred) void watchHistoryRecovery(id, pending);
        }
        if (applied === "metadata-only") continue;
        commandTrace.afterPaint("ui-render", "history-page-paint", pending.queuedAt, pending.traceId,
          { ...pending.identity, clientAssetRevision: "hub333.history.1", count: history.items?.length ?? 0 },
          () => {
            const pane = document.querySelector("[data-chat-pane]");
            const visible = selectedTaskId === id && pane?.dataset.streamChatTaskId === id
              && pane.getClientRects().length > 0 && document.documentElement.dataset.view === "chat";
            const superseded = !sameIdentity(taskIdentity(id), pending.identity)
              || historyPageByTask.get(id) !== paintedPage;
            return { outcome: visible && !superseded ? "succeeded" : "cancelled",
              metadata: { render: superseded ? "superseded" : visible ? "viewport" : "hidden" } };
          });
      }
    } finally {
      visibleHistoryLoads.delete(id);
      if (historyLoadStates.get(id) === state) historyLoadStates.delete(id);
      syncHistoryPagination(id);
    }
  })();
  return state.running;
}

function releaseClosedTaskHistories() {
  if (!retainedHistoryTaskIds) return;
  const recent = new Set([...historyPageByTask]
    .filter(([id, page]) => page.reusable && sameIdentity(page.identity, taskIdentity(id)))
    .slice(-RECENT_HISTORY_PAGE_COUNT).map(([id]) => id));
  for (const id of historyWindowByTask.keys()) {
    if (id === selectedTaskId || retainedHistoryTaskIds.has(id) || recent.has(id)) continue;
    if (!agentHub.releaseTaskHistory(id)) continue;
    // Canonical pages are disposable. Durable history, receipt/read cursors,
    // outgoing sends and active-turn ownership remain with their existing owners.
    historyRequestGenerationByTask.set(id, (historyRequestGenerationByTask.get(id) ?? 0) + 1);
    const load = historyLoadStates.get(id);
    if (load) load.pending = null;
    historyByTask.delete(id);
    historyWindowByTask.delete(id);
    answersByTask.delete(id);
    historyPageByTask.delete(id);
    focusedHistoryWindowByTask.delete(id);
    historyRefreshAtByTask.delete(id);
  }
}

async function loadVisibleTaskHistories(taskIds, retainedTaskIds = retainedHistoryTaskIds) {
  const ids = [...new Set((Array.isArray(taskIds) ? taskIds : [])
    .map((id) => String(id ?? "").trim())
    .filter(Boolean))];
  visibleStreamTaskIds = new Set(ids);
  retainedHistoryTaskIds = retainedTaskIds == null ? null : new Set(retainedTaskIds);
  releaseClosedTaskHistories();
  if (initialRouteOpening) return;
  // Layout is published before its synchronous task:select intent. Let that
  // handler own the cold open instead of starting a duplicate history read.
  await Promise.resolve();
  await Promise.all(ids.map(async (id) => {
    // История выбранного Thread уже загружается open-task. Остальные колонки
    // подгружаются только после того, как пользователь открыл их Stream.
    if (id === selectedTaskId || historyPageByTask.has(id)) return;
    const identity = taskIdentity(id);
    if (!identity) return;
    await enqueueTaskHistoryLoad(id, identity, { preserveScroll: false });
  }));
}

agentHub.on("workspace:visible-streams", ({ taskIds, retainedTaskIds }) =>
  void loadVisibleTaskHistories(taskIds, retainedTaskIds));

agentHub.on("history:close", ({ id }) => {
  const page = historyPageByTask.get(id);
  if (page) page.reusable = false;
  releaseClosedTaskHistories();
});

agentHub.on("devices:refresh", () => void runAction(async () => {
  agentHub.setTrustedDevices({ loading: true });
  const result = await control("trusted-devices", {});
  agentHub.setTrustedDevices(result);
}));

agentHub.on("devices:create", () => void runAction(async () => {
  const pairing = await control("create-device-pairing", {});
  const result = await control("trusted-devices", {});
  agentHub.setTrustedDevices({ ...result, pairing });
}));

agentHub.on("devices:revoke", ({ deviceId }) => void runAction(async () => {
  await control("revoke-device", { deviceId });
  agentHub.setTrustedDevices(await control("trusted-devices", {}));
}));

agentHub.on("bug-report:open-issue", ({ href }) => void runAction(() => openExternalHttpsPage(href)));

agentHub.on("bug-report:submit", ({ title, text, accountId, reportId, confirmed, attachments = [] }) => void (async () => {
  const paths = [];
  try {
    for (const item of attachments) {
      item.prepared ??= await window.AgentHubComposerFiles.prepare(item.file, {
        name: item.name, type: item.type, size: item.size,
      }, { uploadId: item.uploadId });
      paths.push(await uploadAttachment(item.prepared, { messageRequestId: reportId }));
    }
  } catch (error) {
    agentHub.completeBugReport({ error: "Не удалось загрузить вложение. " + hubErrorMessage(error) },
      { beforeReportRequest: true });
    return;
  }
  try {
    const result = await control("submit-bug-report", { title, text, accountId, reportId, confirmed, clientTraceId: reportId,
      ...(paths.length ? { attachments: paths } : {}),
    });
    agentHub.completeBugReport(result ?? { unknown: true });
  } catch (error) {
    if (isConnectionFailure(error)) recordTransientConnectionFailure();
    agentHub.completeBugReport({ error: "Не удалось подтвердить публикацию. " + hubErrorMessage(error), unknown: true });
  }
})());

// Cache only frozen projections, scoped to the retained history. A Stream's
// retained turns can belong to different providers and Threads.
const answersByTask = new Map();
function answerKey({ provider, threadId, streamId, clientUserMessageId }) {
  return JSON.stringify([provider, threadId, streamId ?? "", clientUserMessageId]);
}
function cachedLiveAnswerKeys() {
  const keys = new Set();
  if (!answersByTask.size) return [];
  for (const { run, provider, threadId, streamId } of lastSnapshot?.tasks ?? []) {
    if (!run) continue;
    const target = { provider: run.provider ?? provider, threadId: run.threadId ?? threadId, streamId };
    const forms = answersByTask.get(taskId(target.provider, target.threadId, streamId));
    if (!forms) continue;
    const remember = clientUserMessageId => {
      if (!clientUserMessageId) return;
      const key = answerKey({ ...target, clientUserMessageId });
      if (forms.has(key)) keys.add(key);
    };
    remember(run.clientUserMessageId);
    for (const item of run.userMessages ?? []) {
      if (item.role === "user") remember(item.clientUserMessageId);
    }
  }
  return [...keys];
}
function rememberAnswer(identity, answer) {
  if (!answer) return;
  const id = taskId(identity.provider, identity.threadId, identity.streamId);
  let forms = answersByTask.get(id);
  if (!forms) answersByTask.set(id, forms = new Map());
  const key = answerKey(identity);
  forms.set(key, answer);
  const pending = pendingAnswerReads.get(key);
  if (pending) {
    pendingAnswerReads.delete(key);
    for (const apply of pending.resolvers.splice(0)) apply(answer);
  }
}

// Group visible answer messages into bounded reads and join rerenders of the
// same exact answer until its lookup completes.
const answerReads = [];
const pendingAnswerReads = new Map();
agentHub.on("history:question-answer", ({ identity, resolve }) => {
  const key = answerKey(identity);
  const id = taskId(identity.provider, identity.threadId, identity.streamId);
  const known = answersByTask.get(id)?.get(key);
  if (known) {
    resolve(known);
    return;
  }
  const pending = pendingAnswerReads.get(key);
  if (pending) {
    pending.resolvers.push(resolve);
    return;
  }
  const entry = { key, identity, resolvers: [resolve] };
  pendingAnswerReads.set(key, entry);
  answerReads.push(entry);
  if (answerReads.length !== 1) return;
  queueMicrotask(() => {
    while (answerReads.length) {
      const batch = answerReads.splice(0, 8).filter(item => item.resolvers.length);
      if (!batch.length) continue;
      const messages = batch.map(item => item.identity);
      const clientTraceId = commandTrace.newId();
      const started = performance.now();
      void control("read-question-answers", { messages, clientTraceId }).catch(() => []).then(results => {
        let painted;
        batch.forEach((item, index) => {
          if (pendingAnswerReads.get(item.key) !== item) return;
          pendingAnswerReads.delete(item.key);
          rememberAnswer(item.identity, results?.[index]);
          for (const apply of item.resolvers) {
            const node = apply(results?.[index]);
            if (node?.isConnected) painted = node;
          }
        });
        if (painted) commandTrace.afterPaint("ui-render", "question-answer-card-paint", started, clientTraceId,
          {}, null, () => painted.isConnected && !painted.closest("[hidden]"));
      });
    }
  });
});
agentHub.on("history:trace-page", ({ identity, tracePage, commandId, resolve, reject }) => {
  void control("task-history", {
    provider: identity.provider, threadId: identity.threadId,
    ...(identity.streamId ? { streamId: identity.streamId } : {}), tracePage,
    ...(commandId ? { clientTraceId: commandId } : {}),
  }).then((result) => {
    if (result.provider !== identity.provider || result.threadId !== identity.threadId
      || result.tracePage?.turnId !== tracePage.turnId) throw new Error("Trace identity mismatch");
    resolve(result.tracePage);
  }).catch(reject);
});

agentHub.on("history:annotation-source", ({ source, streamId, commandId, resolve, reject }) => {
  void control("task-history", {
    provider: source.provider, threadId: source.threadId, streamId, annotationSource: source,
    ...(commandId ? { clientTraceId: commandId } : {}),
  }).then(result => {
    if (result?.provider !== source.provider || result.threadId !== source.threadId
      || result.streamId !== streamId || result.messageKey !== source.messageKey) {
      throw new Error("Annotation source identity mismatch");
    }
    resolve(result.annotationSource);
  }).catch(reject);
});

agentHub.on("history:activity-page", ({ identity, activityPage, commandId, resolve, reject }) => {
  const { provider, threadId, streamId } = identity;
  void control("task-history", { provider, threadId, streamId, activityPage,
    ...(commandId ? { clientTraceId: commandId } : {}),
  }).then(result => {
    const page = result?.activityPage;
    if (result?.provider !== provider || result.threadId !== threadId || result.streamId !== streamId
      || page?.turnId !== activityPage.turnId || page.scope !== activityPage.scope
      || page.groupId !== (activityPage.groupId ?? "") || page.offset !== activityPage.offset
      || typeof page.generation !== "string" || (activityPage.generation && page.generation !== activityPage.generation)
      || !Array.isArray(page.entries) || (page.nextOffset != null
        && (!page.entries.length || page.nextOffset !== page.offset + page.entries.length))
      || (activityPage.activityId !== undefined && (page.activityId !== activityPage.activityId
        || page.entries.length !== 1 || page.entries[0]?.id !== activityPage.activityId))) {
      throw new Error("Сервер вернул другую страницу действий");
    }
    resolve(page);
  }).catch(reject);
});

agentHub.on("history:open-annotation-turn", ({ source, retainedItemId, streamId, commandId, current, resolve, reject }) => {
  const id = selectedTaskId;
  const navigation = navigationIntents.capture();
  const turnTarget = { provider: source.provider, threadId: source.threadId, turnId: source.turnId };
  void control("task-history", {
    provider: turnTarget.provider, threadId: turnTarget.threadId, streamId,
    focusTurnId: turnTarget.turnId, limit: 1, refreshSource: false, includeActive: false,
    ...(commandId ? { clientTraceId: commandId } : {}),
  }).then(async history => {
    const turn = history?.focusedItem;
    if (!current() || !navigationIntents.current(navigation) || id !== selectedTaskId) { resolve(false); return; }
    let itemId = source.itemId;
    if (retainedItemId && retainedItemId !== itemId) {
      if (source.version !== 3 || source.role !== "agent") { resolve(false); return; }
      const proof = await control("task-history", { provider: source.provider, threadId: source.threadId,
        streamId, annotationSource: source });
      if (!current() || !navigationIntents.current(navigation) || id !== selectedTaskId) { resolve(false); return; }
      if (proof?.provider !== source.provider || proof.threadId !== source.threadId || proof.streamId !== streamId
        || proof.messageKey !== source.messageKey || proof.annotationSource?.retainedItemId !== retainedItemId
        || !await window.AgentHubMessageReply.verifySource(source, proof.annotationSource,
          { workspaceId: source.workspaceId, streamId })) { resolve(false); return; }
      itemId = retainedItemId;
    }
    if (!current() || !navigationIntents.current(navigation) || id !== selectedTaskId || history?.streamId !== streamId
      || turn?.id !== turnTarget.turnId || turn?.provider !== turnTarget.provider
      || turn.threadId !== turnTarget.threadId
      || turn.messages?.filter(message => message.itemId === itemId && message.role === source.role).length !== 1) {
      resolve(false);
      return;
    }
    const messages = historyMessages({ items: [turn] }).map(({ historyOrder, ...message }) => message);
    if (source.version === 3) {
      const lookup = { ...source, itemId, messageKey: window.AgentHubMessageDisclosure.responseAnnotationSourceMessageKey({ ...source, itemId }) };
      const projection = window.AgentHubMessageDisclosure.responseAnnotationSourceProjection(messages, lookup);
      if (!projection || !await window.AgentHubMessageReply.verifySource(source, { ...projection.message, itemId: source.itemId },
        { workspaceId: source.workspaceId, streamId }) || !current()
        || !navigationIntents.current(navigation) || id !== selectedTaskId) {
        resolve(false); return;
      }
    } else if (source.role === "user") {
      const { responseAnnotationSourceProjection, responseAnnotationSourceContent, responseAnnotationSha256 } =
        window.AgentHubMessageDisclosure;
      const projection = responseAnnotationSourceProjection(messages, source);
      if (!projection || await responseAnnotationSha256(responseAnnotationSourceContent(projection.message, source)) !== source.contentHash
        || !current() || !navigationIntents.current(navigation) || id !== selectedTaskId) {
        resolve(false); return;
      }
    }
    focusedHistoryWindowByTask.set(id, { streamId, turnId: turnTarget.turnId, turnTarget,
      citationItem: { itemId, role: source.role }, messages });
    historyByTask.set(id, displayedHistory(id));
    renderTaskMessages(id, { preserveScroll: true });
    resolve(true);
  }).catch(reject);
});

agentHub.on("history:visualization", ({ provider, threadId, streamId, turnId, itemId, markerHash, clientTraceId, resolve, reject }) => {
  void control("task-history", { provider, threadId, streamId, clientTraceId, visualization: { turnId, itemId, markerHash } })
    .then((result) => {
      if (result?.provider !== provider || result.threadId !== threadId || result.streamId !== streamId
        || result.turnId !== turnId || result.itemId !== itemId || result.markerHash !== markerHash) {
        throw new Error("Visualization identity mismatch");
      }
      resolve(result.html);
    }).catch(reject);
});

agentHub.on("history:results-page", ({ identity, before, signal, resolve, reject, resultsTraceId }) => {
  const clientTraceId = commandTrace.newId();
  commandTrace.record("ui-control", "chat-result-page-request", 0, resultsTraceId, { requestTraceId: clientTraceId });
  void control("task-history", { ...identity, before, clientTraceId, resultSources: true }, { signal })
    .then(page => {
      if (page?.provider !== identity.provider || page.threadId !== identity.threadId || page.streamId !== identity.streamId
        || !Array.isArray(page.links) || (page.nextBefore !== null
          && (typeof page.nextBefore !== "string" || page.nextBefore === before))) {
        throw new Error("Agent Hub вернул не ту страницу результатов.");
      }
      resolve({ ...page, links: page.links.map(link => ({ ...link, attachments: attachmentViews(link.attachments) })) });
    }).catch(reject);
});

agentHub.on("history:load-older", ({ taskId: id }) => runAction(async () => {
  const identity = historyRequestIdentity(id);
  let page = historyPageByTask.get(id);
  if (!identity || !page || page.nextBefore == null || page.loading) return;
  if (page.recoveryDeferred) {
    // Successful recovery may insert turns before this provisional cursor.
    // Page only from the refreshed canonical range for the selected Thread.
    await (historyLoadStates.get(id)?.running ?? settleOpenedTaskHistory(id, identity, { preserveScroll: true }));
    await historyRecoveryWaits.get(id)?.operation;
    page = historyPageByTask.get(id);
    if (selectedTaskId !== id || !sameIdentity(page?.identity, identity)
      || page.recoveryDeferred || page.nextBefore == null || page.loading) return;
  }
  const requestedBefore = Number(page.nextBefore);
  if (!Number.isSafeInteger(requestedBefore) || requestedBefore < 1) return;
  const request = beginHistoryRequest(id, identity);
  page.loading = true;
  syncHistoryPagination(id);
  try {
    const history = verifiedTaskHistory(await control("task-history", {
      ...identity,
      before: requestedBefore,
      limit: 30,
    }), identity);
    if (!currentHistoryRequest(request) || !sameIdentity(historyRequestIdentity(id), history)) {
      page.loading = false;
      syncHistoryPagination(id);
      return;
    }
    // The Worker queue may redeliver an old response after a reconnect.  Do
    // not silently replace the visible page with its duplicate: it looks like
    // the button did nothing and can loop forever on the same cursor.
    const returnedStart = Number(history?.start);
    const returnedEnd = Number(history?.end);
    if (
      history?.provider !== identity.provider
      || history?.threadId !== identity.threadId
      || !Number.isSafeInteger(returnedStart)
      || !Number.isSafeInteger(returnedEnd)
      || returnedStart < 0
      || returnedEnd > requestedBefore
      || returnedStart >= requestedBefore
    ) {
      throw new Error("Agent Hub вернул не ту страницу истории. Повторите загрузку.");
    }
    // A task switch can finish while the remote command was in flight.  Its
    // old result must not alter the pagination and scroll of the new task.
    if (historyPageByTask.get(id) !== page) return;
    const nextBefore = history.nextBefore;
    const focused = focusedHistoryWindowByTask.get(id);
    const ranges = refreshHistoryRanges(page.ranges.slice(0, -1), {
      ...history,
      nextBefore: Number.isSafeInteger(nextBefore) && nextBefore >= 0 && nextBefore < requestedBefore
        ? nextBefore : (returnedStart > 0 ? returnedStart : null),
    }, historyMessages(history), { addressedMessages: focused?.addressedCanonical ? focused.messages : [] });
    const newest = page.ranges.at(-1);
    const loaded = ranges.at(-1);
    if (loaded.end >= newest.start) {
      loaded.end = newest.end;
      loaded.messages = prependOlderHistory(newest.messages, loaded.messages);
    } else if (newest.start < history.total) {
      throw new Error("Agent Hub вернул не ту страницу истории. Повторите загрузку.");
    }
    displayHistoryRanges(id, ranges);
    Object.assign(page, {
      ranges,
      total: history.total,
      messageTotal: history.messageTotal,
      nextBefore: loaded.nextBefore,
      loading: false,
    });
    syncHistoryPagination(id);
    renderTaskMessages(id, { preserveScroll: true });
  } catch (error) {
    page.loading = false;
    syncHistoryPagination(id);
    throw error;
  }
}));

const attachmentSendSessions = new Map();
agentHub.on("message:upload-resume", ({ clientUserMessageId }) => {
  attachmentSendSessions.get(clientUserMessageId)?.resume?.();
});
agentHub.on("message:upload-cancel", ({ clientUserMessageId }) => {
  const session = attachmentSendSessions.get(clientUserMessageId);
  if (!session) return;
  session.controller.abort();
  session.resume?.();
});

function sendReplyCheckedCommand(request, operation, params, { retry = false, onSubmit = () => {} } = {}) {
  const R = window.AgentHubMessageReply;
  if (!(request.annotations ?? []).some(R.isReply)) { onSubmit(); return control("send-message", params); }
  const scope = { workspaceId: request.annotations.find(R.isReply).source.workspaceId, streamId: operation?.identity.streamId };
  const available = () => request.annotations.filter(R.isReply).every(item => R.bindingAvailable(item, scope, reconciledMessages(request.taskId)));
  return R.guardSend(request.annotations, scope, {
    current: () => currentSendTaskOperation(operation), available,
    readCurrent: source => window.AgentHubMessageDisclosure.responseAnnotationSourceProjection(reconciledMessages(request.taskId), source)?.message,
    resolve: async source => {
      const result = await control("task-history", { provider: source.provider, threadId: source.threadId,
        streamId: scope.streamId, annotationSource: source });
      if (result?.provider !== source.provider || result.threadId !== source.threadId
        || result.streamId !== scope.streamId || result.messageKey !== source.messageKey) return null;
      return result.annotationSource;
    },
    commit: () => { onSubmit(); return control("send-message", params); },
  }).then(result => {
    if (result !== false) return result;
    const error = new Error(clientCopy("chat.inputs.replyUnavailable", "Источник ответа недоступен. Отмените ответ или выберите сообщение заново."));
    // A frozen retry already has an uncertain command outcome. A failed new
    // proof must never rewrite that original outcome as a definite rejection.
    if (!retry) error.agentHubMessagePreparationCancelled = true;
    throw error;
  });
}

function sendUserMessage(request, frozenParams = null) {
  const sendTransaction = window.AgentHubMessageSendTransaction;
  const optimisticId = `local:${request.requestId}`;
  let identity = taskIdentity(request.taskId);
  let sendTaskOperation = captureSendTaskOperation(request.taskId, identity);
  const previousAttempt = outgoingMessages(request.taskId).get(request.requestId);
  let submittedParams = frozenParams;
  const requestAttachments = request.attachments ?? [];
  const requestTaskReferences = (request.taskReferences ?? [])
    .map((reference) => window.AgentHubTaskReferences.normalize(reference))
    .filter(Boolean);
  const visibleAttachments = [...requestAttachments, ...requestTaskReferences];
  const queuesOptimistically = request.followUpMode === "queue"
    || request.deferWhileRunning === true;
  const currentTask = snapshotTask(lastSnapshot, request.taskId);
  const steersOptimistically = request.followUpMode === "steer" && !queuesOptimistically
    && currentTask?.running === true;
  const knownBusy = currentTask?.running === true || currentTask?.canStop === true;
  const usesQueueOptimistically = optimisticSubmissionUsesQueue(request, {
    knownIdle: currentTask?.running === false && !knownBusy,
    knownBusy,
  });
  const clientProjectionIntent = usesQueueOptimistically ? "queue" : "conversation";
  const typedText = String(request.text ?? "").trim();
  const attachmentCaption = !typedText && !request.annotations?.length
    && visibleAttachments.some(attachment => attachment?.kind !== "task");
  const visibleText = typedText
    || ((request.annotations ?? []).length
      ? `Аннотации к ответу: ${(request.annotations ?? []).length}`
      : window.AgentHubMessageLifecycle.attachmentOnlyText(visibleAttachments));
  const submittedAt = previousAttempt?.submittedAt ?? new Date().toISOString();
  const optimistic = {
    id: optimisticId,
    provider: identity?.provider ?? request.settings?.provider ?? "",
    threadId: identity?.threadId ?? "",
    turnId: "",
    itemId: request.requestId,
    clientUserMessageId: request.requestId,
    submissionId: request.requestId,
    operationKind: "user-turn",
    projectionAuthority: "optimistic",
    projectionState: usesQueueOptimistically ? "queued" : "optimistic",
    providerAccepted: false,
    clientProjectionIntent,
    role: "user",
    author: "Вы",
    text: visibleText,
    ...(attachmentCaption ? { attachmentCaption: true } : {}),
    responseAnnotations: normalizedResponseAnnotations(request.annotations),
    responseAnnotationRequest: String(request.text ?? "").trim(),
    submittedAt,
    time: submittedAt,
    attachments: visibleAttachments,
    uploadedPaths: previousAttempt?.uploadedPaths ?? [],
    ...deliveryPatch(queuesOptimistically ? "sending" : steersOptimistically ? "steering" : "preparing"),
  };
  rememberOutgoing(request.taskId, optimistic);
  if (usesQueueOptimistically) {
    optimisticDeferredClientUserMessageIds.add(request.requestId);
    deferredClientUserMessageIds.add(request.requestId);
  }
  const queueOnlyUpload = usesQueueOptimistically && requestAttachments.length > 0;
  const directSend = !frozenParams && !request.draftStream && !requestAttachments.length;
  if (!directSend) renderOutgoingWithoutBlockingSend(request.taskId, { queue: usesQueueOptimistically,
    conversation: !queueOnlyUpload || previousAttempt?.clientProjectionIntent === "conversation",
    commandId: request.requestId });
  if (queueOnlyUpload) {
    const showing = () => selectedTaskId === request.taskId && document.documentElement.dataset.view === "chat";
    if (showing()) commandTrace.afterPaint("ui-render", "message-upload-queue-paint",
      Number.isFinite(request.submittedMonotonicMs) ? request.submittedMonotonicMs : commandTrace.now(),
      request.requestId, { clientAssetRevision, documentInstanceId }, () => ({
        outcome: [...document.querySelectorAll(".queue-item[data-queue-id]")].some(row =>
          row.dataset.queueId === optimisticId && row.getClientRects().length) ? "succeeded" : "failed",
      }), showing);
  }
  return runAction(() => sendTransaction.run({
    send: async () => {
      if (frozenParams) {
        assertCurrentSendTaskOperation(sendTaskOperation);
        return sendReplyCheckedCommand(request, sendTaskOperation, structuredClone(frozenParams), { retry: true });
      }
      const annotated = responseAnnotationSubmission(request.text, request.annotations, request.requestId);
      updateOutgoing(request.taskId, request.requestId, { responseAnnotations: annotated.annotations });
      if (request.draftStream) {
        const ownerBeforeCreation = snapshotServerKey(observedServerIdentity);
        const createdSnapshot = await control("new-task", {
          streamId: request.streamId,
          provider: request.settings?.provider,
          settings: request.settings,
        });
        const created = createdSnapshot?.createdTask;
        if (!created?.provider) throw new Error("Агент не подготовил Thread");
        identity = {
          streamId: created.streamId ?? request.streamId,
          provider: created.provider,
          threadId: created.threadId,
        };
        const createdOwner = snapshotServerKey(serverIdentity(createdSnapshot)) || ownerBeforeCreation;
        if (ownerBeforeCreation && createdOwner !== ownerBeforeCreation) assertCurrentSendTaskOperation(null);
        if (snapshotResponseIsStale(createdSnapshot)) {
          // A poll can overtake successful creation. Keep its projection and
          // read the exact new binding before attempting the first send.
          if (!sameIdentity(taskIdentity(request.taskId), identity)
            && createdOwner === snapshotServerKey(observedServerIdentity)) {
            await commandTrace.measure("ui-interaction", "message-draft-thread-readback",
              () => refresh({ afterCurrent: true }), request.requestId);
          }
        } else {
          pendingSelectionId = request.taskId;
          rememberSelectedTaskId(request.taskId);
          applySnapshot(createdSnapshot);
          pendingSelectionId = "";
        }
        sendTaskOperation = createdOwner === snapshotServerKey(observedServerIdentity)
          ? captureSendTaskOperation(request.taskId, identity)
          : null;
        assertCurrentSendTaskOperation(sendTaskOperation);
        const route = window.AgentHubNavigationTabs.resolvedChatRoute(
          { history: identity },
          identity,
        );
        if (route.hash && selectedTaskId === request.taskId) replaceRoute(route.hash);
      }
      // Worker attachments are deleted after their command finishes. A retry
      // must upload the image again instead of reusing an expired reference.
      const paths = reusableAttachmentPaths(
        optimistic.uploadedPaths,
        (request.attachments ?? []).length,
        { remote: !vscode },
      );
      if (requestAttachments.length && !paths.length) {
        const session = { controller: new AbortController(), resume: null, operation: sendTaskOperation };
        const total = requestAttachments.reduce((sum, file) => sum + Number(file.size || 0), 0);
        let uploaded = 0;
        const project = (uploadState, delivery) => {
          updateOutgoing(request.taskId, request.requestId, { uploadState, delivery });
          renderOutgoingWithoutBlockingSend(request.taskId, { queue: true, conversation: !queueOnlyUpload });
        };
        attachmentSendSessions.set(request.requestId, session);
        try {
          // Draft preparation is local; negotiate server limits once here,
          // before the first upload or provider command can have an effect.
          if (requestAttachments.length) project("uploading", "Проверка лимитов вложений…");
          await attachmentUploader.validateBatch(requestAttachments, {
            signal: session.controller.signal, traceRequestId: request.requestId,
          });
          session.controller.signal.throwIfAborted();
          assertCurrentSendTaskOperation(sendTaskOperation);
          for (const attachment of requestAttachments) {
            let path;
            while (!path) {
              session.controller.signal.throwIfAborted();
              assertCurrentSendTaskOperation(sendTaskOperation);
              try {
                project("uploading", `Загрузка ${attachment.name}…`);
                path = await uploadAttachment(attachment, {
                  signal: session.controller.signal,
                  traceRequestId: request.requestId,
                  progress: (bytes, _total, recovery) => project("uploading", recovery?.restarted
                    ? recovery.reason === "expired" ? "Срок прежней загрузки истёк. Загружаю сохранённый файл заново…"
                      : "Восстанавливаю загрузку сохранённого файла…"
                    : `Загрузка файлов: ${Math.floor((uploaded + bytes) / Math.max(1, total) * 100)}%`),
                });
                session.controller.signal.throwIfAborted();
              } catch (error) {
                if (session.controller.signal.aborted || error?.attachmentUploadTerminal
                  || error?.agentHubMessagePreparationCancelled || !attachment.blobId) throw error;
                await commandTrace.upload("pause-wait", () => new Promise((resolve, reject) => {
                  session.resume = () => session.controller.signal.aborted
                    ? reject(new DOMException("Upload cancelled", "AbortError")) : resolve();
                  project("paused", `Загрузка приостановлена: ${hubErrorMessage(error)}`);
                }), { uploadId: attachment.uploadId, messageRequestId: request.requestId });
                session.resume = null;
              }
            }
            assertCurrentSendTaskOperation(sendTaskOperation);
            paths.push(path);
            uploaded += Number(attachment.size || 0);
          }
          session.controller.signal.throwIfAborted();
        } catch (error) {
          // No send-message command exists yet: recovery is an exact rejected
          // preparation, never an unknown provider admission or a new identity.
          const failure = new Error(session.cancellationError ? hubErrorMessage(session.cancellationError)
            : session.controller.signal.aborted ? "Отправка отменена. Вложения сохранены для повтора." : hubErrorMessage(error));
          failure.agentHubMessagePreparationCancelled = true;
          throw failure;
        } finally {
          attachmentSendSessions.delete(request.requestId);
          updateOutgoing(request.taskId, request.requestId, { uploadState: "" });
        }
        assertCurrentSendTaskOperation(sendTaskOperation);
        updateOutgoing(request.taskId, request.requestId, { uploadedPaths: paths.slice() });
        if (requestAttachments.length && Number.isFinite(request.submittedMonotonicMs)) {
          commandTrace.record("ui-interaction", "message-upload-bytes-ready",
            commandTrace.now() - request.submittedMonotonicMs, request.requestId, { render: clientProjectionIntent });
        }
      }
      assertCurrentSendTaskOperation(sendTaskOperation);
      const delivery = queuesOptimistically ? "sending" : steersOptimistically ? "steering" : "sending";
      updateOutgoing(
        request.taskId,
        request.requestId,
        deliveryPatch(delivery),
      );
      const renderSubmission = () => renderOutgoingWithoutBlockingSend(request.taskId, {
        queue: usesQueueOptimistically, commandId: request.requestId,
      });
      if (directSend) window.requestAnimationFrame(() => {
        // An ACK or rejection that reaches the next frame already projects
        // the newer state. A pending card can paint while transport is in flight.
        const pending = outgoingByTask.get(request.taskId)?.get(request.requestId);
        if (pending?.projectionAuthority === "optimistic" && pending.deliveryState === delivery) renderSubmission();
      });
      else renderSubmission();
      const params = {
        text: annotated.text,
        displayText: visibleText,
        responseAnnotations: annotated.annotations,
        responseAnnotationRequest: String(request.text ?? "").trim(),
        streamId: identity?.streamId ?? request.streamId,
        provider: identity?.provider,
        threadId: identity?.threadId,
        clientUserMessageId: request.requestId,
        clientProjectionIntent,
        followUpMode: request.followUpMode,
        ...(request.composerTransfer ? { composerTransfer: request.composerTransfer } : {}),
        clientTiming: {
          submittedAtMs: request.submittedAtMs,
          submittedMonotonicMs: request.submittedMonotonicMs,
          controlStartedAtMs: Date.now(),
          controlStartedMonotonicMs: performance.now(),
          surface: clientTraceSurface(),
        },
      };
      if (paths.length) params.attachments = paths;
      if (requestTaskReferences.length) {
        params.taskReferences = requestTaskReferences.map((reference) => ({
          taskId: reference.taskId,
          intent: reference.intent,
        }));
      }
      assertCurrentSendTaskOperation(sendTaskOperation);
      return sendReplyCheckedCommand(request, sendTaskOperation, params, {
        onSubmit: () => { submittedParams = structuredClone(params); },
      });
    },
    receive: (result) => {
      const projection = queueHistoryReceiptProjection(result);
      const projectionStarted = commandTrace.now();
      const admitted = result?.queueAdmission;
      const exactQueuedAdmission = projection.ownsDeferredQueue && result?.queued === true
        && result?.duplicate !== true && result?.remoteQueued !== true
        && result?.clientUserMessageId === request.requestId
        && result.provider === identity?.provider && result.threadId === identity?.threadId
        && (result.streamId ?? "") === (identity?.streamId ?? "")
        && typeof admitted?.id === "string" && admitted.id && admitted.id === result.id
        && !admitted.id.startsWith("local:");
      agentHub.completeSend(request.requestId, { outcome: "accepted", taskId: request.taskId });
      updateOutgoing(request.taskId, request.requestId, {
        provider: identity?.provider ?? "",
        threadId: result?.threadId ?? identity?.threadId ?? "",
        streamId: result?.streamId ?? identity?.streamId ?? request.streamId,
        turnId: result?.turnId ?? "",
        itemId: exactQueuedAdmission ? admitted.id : result?.itemId ?? request.requestId,
        ...(exactQueuedAdmission ? { queueAdmission: { ...admitted, observedAt: performance.now() } } : {}),
        remoteQueued: result?.remoteQueued === true,
        remoteCommandId: result?.remoteCommandId ?? "",
        projectionAuthority: "canonical",
        projectionState: projection.projectionState,
        providerAccepted: projection.providerAccepted,
        ...(result?.accepted === true && !result.remoteQueued
          && result.clientUserMessageId === request.requestId && projection.ownsOptimisticConversation
          && projection.deliveryState === "accepted"
          ? { startObservationDeadline: commandTrace.now() + MESSAGE_START_OBSERVATION_MS } : {}),
        ...(projection.submittedAt ? {
          submittedAt: projection.submittedAt,
          time: projection.submittedAt,
        } : {}),
        ...(projection.startedAt ? { startedAt: projection.startedAt } : {}),
        ...nonEmptyAttachmentPatch(result?.attachments),
        ...(result?.accepted && !result?.steered ? { turnUserSlot: "root" } : {}),
        ...(result?.remoteQueued
          ? deliveryPatch("relaying")
          : deliveryPatch(projection.deliveryState ?? "rejected", projection)),
      });
      // Snapshot/history may confirm this exact command before its original
      // intake ACK arrives. Queue membership follows the reduced entity too:
      // a late ACK cannot revive a wait already absorbed by provider acceptance.
      const ownsDeferredQueue = projection.ownsDeferredQueue && messageAwaitsProviderAcceptance(
        outgoingMessages(request.taskId).get(request.requestId),
      );
      if (ownsDeferredQueue) {
        optimisticDeferredClientUserMessageIds.add(request.requestId);
        deferredClientUserMessageIds.add(request.requestId);
      } else {
        optimisticDeferredClientUserMessageIds.delete(request.requestId);
        deferredClientUserMessageIds.delete(request.requestId);
      }
      renderOutgoingWithoutBlockingSend(request.taskId, { queue: true, commandId: request.requestId });
      const showing = () => selectedTaskId === request.taskId && document.documentElement.dataset.view === "chat";
      commandTrace.afterPaint("ui-render", "message-ack-projection",
        Number.isFinite(request.submittedMonotonicMs) ? request.submittedMonotonicMs : projectionStarted, request.requestId, {
        render: ownsDeferredQueue ? "queued" : "conversation",
      }, () => visibleMessageAcknowledgement({
        clientUserMessageId: request.requestId,
        queueItemId: ownsDeferredQueue ? admitted?.id || result?.id || optimisticId : null,
      }), showing);
    },
    synchronize: async (result) => {
      if (result?.snapshot) applySnapshot(result.snapshot);
      else if (result?.accepted || result?.deferred) await refresh({ afterSend: true });
      if (result?.threadId && (
        String(result.threadId) !== String(identity?.threadId ?? "")
        || String(result?.provider ?? identity?.provider ?? "") !== String(identity?.provider ?? "")
      )) {
        identity = {
          ...identity,
          streamId: result?.streamId ?? identity?.streamId ?? request.streamId,
          provider: result?.provider ?? identity?.provider,
          threadId: result.threadId,
        };
        const opened = await control("open-task", taskOpenParams(identity, { limit: 30 }));
        applyOpened(opened);
        const route = window.AgentHubNavigationTabs.resolvedChatRoute(
          { history: identity },
          identity,
        );
        if (route.hash) replaceRoute(route.hash);
        agentHub.showSelectedTask();
      }
      renderTaskQueue(request.taskId, result?.snapshot ?? lastSnapshot);
      renderTaskMessages(request.taskId);
    },
    reject: (error) => {
      if (outgoingMessages(request.taskId).get(request.requestId)?.projectionAuthority === "canonical") return;
      // A remote command may finish after its HTTP result is lost. Preserve
      // its request id for an idempotent retry instead of creating a second
      // optimistic card for the same user action.
      const rejected = messageSendDefinitelyRejected(error)
        || (!submittedParams && error?.agentHubMessagePreparationCancelled === true);
      const completion = agentHub.completeSend(request.requestId, {
        outcome: rejected ? "rejected" : "unknown",
        taskId: request.taskId,
      });
      if (rejected && completion?.durable === false && error && typeof error === "object") {
        Object.defineProperty(error, "agentHubComposerRecoveryFailed", {
          configurable: true,
          enumerable: false,
          value: true,
        });
      }
      if (rejected) {
        if (completion?.restored) outgoingMessages(request.taskId).delete(request.requestId);
        else updateOutgoing(request.taskId, request.requestId, {
          ...deliveryPatch("rejected"),
          projectionState: "failed",
          providerAccepted: false,
          intakeRejected: !submittedParams,
        });
        optimisticDeferredClientUserMessageIds.delete(request.requestId);
        deferredClientUserMessageIds.delete(request.requestId);
      } else {
        optimisticDeferredClientUserMessageIds.delete(request.requestId);
        deferredClientUserMessageIds.delete(request.requestId);
        updateOutgoing(request.taskId, request.requestId, {
          ...deliveryPatch("unconfirmed"),
          projectionState: "unknown",
          providerAccepted: false,
          admissionUnconfirmed: true,
          retryRequest: submittedParams ? { request, identity, params: submittedParams } : null,
        });
      }
      renderOutgoingWithoutBlockingSend(request.taskId, { queue: true });
      if (!rejected) void refresh();
    },
    synchronizationFailed: (error) => {
      console.error("Agent Hub accepted a message but could not refresh its card", error);
    },
  }));
}

agentHub.on("message:send", (request) => {
  if (request.draftStream) beginNavigation();
  return sendUserMessage(request);
});
agentHub.on("message:dismiss-rejected", ({ provider, threadId, streamId, clientUserMessageId }) => {
  const id = taskId(provider, threadId, streamId);
  const message = outgoingByTask.get(id)?.get(clientUserMessageId);
  const storageKey = rejectedCardStorageKey(message);
  if (!storageKey || message.provider !== provider || message.threadId !== threadId || message.streamId !== streamId
    || deferredClientUserMessageIds.has(clientUserMessageId) || optimisticDeferredClientUserMessageIds.has(clientUserMessageId)) return;
  try {
    localStorage.setItem(storageKey, "1");
  } catch {
    agentHub.toast(clientCopy("client.notice.messageHideFailed", "Не удалось сохранить скрытие сообщения"));
    return;
  }
  renderTaskMessages(id, { preserveScroll: true });
});

agentHub.on("message:retry-unconfirmed", ({ taskId: requestTaskId, clientUserMessageId }) => {
  const message = outgoingMessages(requestTaskId).get(clientUserMessageId);
  const retained = message?.retryRequest;
  const current = taskIdentity(requestTaskId);
  if (!retained || message.deliveryState !== "unconfirmed"
    || message.projectionAuthority !== "optimistic" || message.projectionState !== "unknown"
    || retained.request.requestId !== clientUserMessageId
    || !current || !retained.identity
    || current.provider !== retained.identity.provider || current.threadId !== retained.identity.threadId
    || current.streamId !== retained.identity.streamId) return;
  return sendUserMessage(retained.request, retained.params);
});

agentHub.on("task:new", ({ title, provider }) => runAction(async () => {
  beginNavigation();
  const selectedProvider = ["codex", "claude", "opencode"].includes(provider)
    ? provider
    : (lastSnapshot?.settings?.provider ?? "codex");
  const snapshot = await control("new-task", {
    provider: selectedProvider,
    workspaceName: title || undefined,
  });
  const created = (snapshot.tasks ?? []).find((task) => task.selected);
  if (created) {
    pendingSelectionId = taskId(created.provider, created.threadId, created.streamId);
    rememberSelectedTaskId(pendingSelectionId);
  }
  applySnapshot(snapshot);
  pendingSelectionId = "";
  agentHub.showSelectedTask();
  const identity = taskIdentity(selectedTaskId);
  if (identity) {
    const route = window.AgentHubNavigationTabs.resolvedChatRoute({ history: identity }, identity);
    if (route.hash) replaceRoute(route.hash);
  }
}));

agentHub.on("message-pin:set", ({ mutationId, ...params }) => runAction(async () => {
  try {
    const result = await control("message-pin-set", params);
    agentHub.completeMessagePinMutation(mutationId, result);
  } catch (error) {
    agentHub.completeMessagePinMutation(mutationId, { error: error.message });
  }
}));
agentHub.on("message-pins:clear", ({ mutationId, ...params }) => runAction(async () => {
  try {
    const result = await control("message-pins-clear", params);
    agentHub.completeMessagePinMutation(mutationId, result);
  } catch (error) {
    agentHub.completeMessagePinMutation(mutationId, { error: error.message });
  }
}));
agentHub.on("message-pin:open", ({ pin }) => runAction(async () => {
  const id = taskId(pin.provider, pin.taskThreadId, pin.streamId);
  invalidateHistoryRequests(id);
  const result = await control("open-turn", {
    streamId: pin.streamId,
    provider: pin.provider,
    threadId: pin.taskThreadId,
    taskThreadId: pin.taskThreadId,
    turnThreadId: pin.turnThreadId,
    turnId: pin.turnId,
    itemId: pin.itemId,
    role: pin.role,
  });
  applyOpened(result, {
    exactNavigation: {
      streamId: pin.streamId,
      pinId: pin.id,
      messageKey: pin.messageKey,
      turnId: result?.focusedMessage?.turnId ?? pin.turnId,
      itemId: result?.focusedMessage?.itemId ?? pin.itemId,
      role: result?.focusedMessage?.role ?? pin.role,
    },
  });
}));

function acknowledgeQueueThrough(id, final, trigger = "explicit") {
  const identity = readMarker.finalIdentity(final);
  let entry = explicitReadRequests.get(identity);
  if (!entry) {
    entry = { id, final, identity, scope: "queue", commandId: commandTrace.newId(), viewedAt: commandTrace.now() };
    explicitReadRequests.set(identity, entry);
  }
  if (entry.pending) return entry.pending;
  commandTrace.record("ui-render", "read-marker-view", 0, entry.commandId,
    { ...readMarkerMetadata(id, final), render: trigger });
  entry.pending = acknowledgeTaskFinal(id, entry).then(result => {
    if (entry.phase === "confirmed" && explicitReadRequests.get(identity) === entry) explicitReadRequests.delete(identity);
    return result;
  }).finally(() => { entry.pending = null; });
  return entry.pending;
}

agentHub.on("answer:seen", ({ id, final }) => {
  if (id !== selectedTaskId && !(visibleStreamTaskIds.size > 1
    && visibleStreamTaskIds.has(id) && visibleStreamTaskIds.has(selectedTaskId))) return;
  const current = snapshotTask(lastSnapshot, id);
  if (!current || final.provider !== current.provider || final.threadId !== current.threadId
    || !readyQueueEntry(final)) return;
  if (!current.readyAnswerQueue
    && !unreadAnswerQueue(current)?.some(answer => readMarker.finalIdentity(answer) === readMarker.finalIdentity(final))) return;
  void acknowledgeQueueThrough(id, final, "visible-end").catch(() => {});
});

agentHub.on("answer:page", ({ id, version, settle }) => runAction(async () => {
  try {
    const task = snapshotTask(lastSnapshot, id);
    const page = readyQueuePage(task);
    if (page?.version !== version || !page.next) return;
    const after = readyQueueEntry(page.next);
    const result = await loadReadyAnswersPage(task, after);
    const current = snapshotTask(lastSnapshot, id);
    const next = readyQueuePage(current);
    if (next?.version !== version || readMarker.finalIdentity(next.next) !== readMarker.finalIdentity(page.next)) return;
    if (result?.reset) {
      readyAnswerPages.delete(id);
      void refresh();
      return;
    }
    if (!Array.isArray(result?.answers)) return;
    readyAnswerPages.set(id, { version, answers: after ? [...page.answers, ...result.answers] : result.answers, next: result.next });
    projectReadReceipt(id, null, false);
  } finally { settle(); }
}));

agentHub.on("answer:open", ({ id, final }) => runAction(async () => {
  const task = snapshotTask(lastSnapshot, id);
  const identity = taskIdentity(id);
  if (!identity || !unreadAnswerQueue(task)?.some(answer => readMarker.finalIdentity(answer) === readMarker.finalIdentity(final))) return;
  const exact = { streamId: id, turnId: final.turnId, turnTarget: final };
  const locallyRendered = id === selectedTaskId && answerTarget(displayedHistory(id), final);
  if (locallyRendered) {
    beginNavigation(identity);
    if (!agentHub.focusLoadedAnswer(exact, locallyRendered.itemId)) renderTaskMessages(id, { exactNavigation: exact });
  } else {
    const result = await runNavigation(identity, () => loadPriorityTurn(identity, final),
      opened => presentOpenedTurn(opened, final));
    if (!result || result.missingTurn) return;
    replaceRoute(`#/chat/stream/${encodeURIComponent(id)}`);
  }
  if (selectedTaskId === id && agentHub.hasVisibleAnswer(final)) await acknowledgeQueueThrough(id, final);
}));

agentHub.on("history:return-bottom", ({ taskId: id }) => runAction(async () => {
  const task = snapshotTask(lastSnapshot, id);
  const final = readyQueueEntry(task?.readyAnswerQueue?.tail) ?? unreadAnswerQueue(task)?.at(-1);
  if (id === selectedTaskId) beginNavigation(taskIdentity(id));
  if (clearFocusedHistoryWindow(id)) renderTaskMessages(id);
  if (final) await acknowledgeQueueThrough(id, final);
}));

agentHub.on("task:rename", ({ id, title }) => runAction(async () => {
  const targetId = id || selectedTaskId;
  const identity = exactTaskParams(targetId);
  const task = (lastSnapshot?.tasks ?? []).find((candidate) => (
    taskId(candidate.provider, candidate.threadId, candidate.streamId) === targetId
  ));
  const action = task?.workspaceId ? "rename-workspace" : "rename-task";
  const params = task?.workspaceId ? { workspaceId: task.workspaceId, name: title } : { ...identity, title };
  if (action === "rename-workspace") await commitCatalogChange(action, params);
  else applySnapshot(await control(action, params));
}));
agentHub.on("workspace:rename", ({ workspaceId, name }) => runAction(
  () => commitCatalogChange("rename-workspace", { workspaceId, name }),
));
function applyWorkspaceOrderSnapshot(snapshot) {
  applySnapshot(snapshot);
  const revision = snapshot?.workspaceFolders?.revision;
  if (!revision || !lastSnapshot?.workspaceFolders) return false;
  if (revision === lastSnapshot.workspaceFolders.revision) return true;
  const serverKey = snapshotServerKey(serverIdentity(snapshot));
  return Boolean(serverKey && serverKey === snapshotServerKey(serverIdentity(lastSnapshot))
    && snapshot.catalogRevision && lastSnapshot.catalogRevision
    && catalogRevisionCovers(lastSnapshot.catalogRevision, snapshot.catalogRevision));
}

agentHub.workspaceFolders.configure({ control, applySnapshot, applyOrderSnapshot: applyWorkspaceOrderSnapshot,
  onImported: () => agentHub.acknowledgeWorkspaceFolderImport() });
let folderImportStarted = false;
function maybeImportLegacyWorkspaceFolders(snapshot) {
  if (folderImportStarted || snapshot.workspaceFolders?.version !== 1 || agentHub.workspaceFolders.hasPendingAction("import")) return;
  const names = agentHub.legacyWorkspaceFolderNames();
  if (!names.length) return;
  folderImportStarted = true;
  void agentHub.workspaceFolders.importLegacy(names);
}
agentHub.on("workspace:archive", ({ workspaceId }) => runAction(async () => {
  applySnapshot(await control("archive-workspace", { workspaceId }));
  agentHub.toast(clientCopy("client.notice.workspaceArchived", "Workspace перемещён в бессрочный архив"));
}));
agentHub.on("workspace:restore", ({ workspaceId }) => runAction(async () => {
  applySnapshot(await control("restore-workspace", { workspaceId }));
  agentHub.toast(clientCopy("client.notice.workspaceRestored", "Workspace восстановлен"));
}));
agentHub.on("workspace:delete-permanently", ({ workspaceId, confirmationName }) => runAction(async () => {
  try {
    applySnapshot(await control("delete-archived-workspace", { workspaceId, confirmationName }));
    agentHub.toast(clientCopy("client.notice.workspaceDeleted", "Workspace удалён окончательно"));
  } catch (error) {
    document.dispatchEvent(new CustomEvent("agenthub:workspace-delete-rejected", {
      detail: {
        workspaceId,
        error: String(error?.message ?? error),
      },
    }));
    throw error;
  }
}));
agentHub.on("workspace:create", ({
  name, folderName, folderTarget, comment, workingDirectory, taskPrefix, rules, releaseWorkflowEnabled, autoReviewEnabled, beforeColumnId,
  created, committed, resolve, reject,
}) => runAction(async () => {
  let snapshot = await control("create-workspace", {
    name,
    comment,
    folderTarget,
    settings: window.AgentHubStreamTabs.workspaceCreationSettings({
      workingDirectory,
      taskPrefix,
      releaseWorkflowEnabled,
      autoReviewEnabled,
      folderName,
    }),
  });
  const workspaceId = snapshot.createdWorkspace?.workspace?.id;
  if (workspaceId) {
    applySnapshot(snapshot);
    created?.(snapshot.createdWorkspace.workspace);
    if (String(rules ?? "")) {
      snapshot = await control("update-workspace-rules", { workspaceId, content: String(rules) });
      applySnapshot(snapshot);
      committed?.("rules");
    }
    snapshot = await control("board-column-move", {
      columnId: `workspace:${workspaceId}`,
      beforeColumnId: beforeColumnId ?? null,
    });
  }
  applySnapshot(snapshot);
  resolve?.();
}, reject));
async function saveCardRuleLinks(scopeType, scopeId, links = [], linkCommitted) {
  for (const { ruleId, enabled } of links) {
    await control("save-context-rules", { kind: "link", scopeType, scopeId, ruleId, enabled });
    linkCommitted?.(ruleId, enabled);
  }
}

agentHub.on("workspace:update", ({
  workspaceId, name, folderName, folderTarget, sourceFolderId, folderChangedByUser, comment, workingDirectory, taskPrefix, rules, releaseWorkflowEnabled, autoReviewEnabled,
  changed, ruleLinks, linkCommitted, committed, resolve, reject, clientTraceId,
}) => runAction(async () => {
  if (!lastSnapshot?.boardLayout) {
    throw new Error("Agent Hub завершает обновление runtime. Повторите действие через минуту.");
  }
  const workspace = (lastSnapshot.workspaces ?? []).find((item) => item.id === workspaceId);
  if (!workspace) throw new Error("Workspace больше не доступен.");
  const edited = (key) => !changed || changed.includes(key);
  const settings = {
    ...(edited("workingDirectory") && workingDirectory !== undefined ? { workingDirectory: String(workingDirectory ?? "").trim() } : {}),
    ...(edited("taskPrefix") && taskPrefix !== undefined ? { taskPrefix: String(taskPrefix ?? "").trim() } : {}),
    ...(edited("releaseWorkflowEnabled") && releaseWorkflowEnabled !== undefined ? { releaseWorkflowEnabled: releaseWorkflowEnabled === true } : {}),
    ...(edited("autoReviewEnabled") && autoReviewEnabled !== undefined ? { autoReviewEnabled: autoReviewEnabled === true } : {}),
  };
  const moveTarget = folderTarget;
  const folderChanged = folderChangedByUser === true;
  const changedSettings = Object.keys(settings);
  if (changedSettings.length) {
    applySnapshot(await control("update-workspace-settings", { workspaceId, settings, mergeSettings: true }));
    committed?.(...changedSettings);
  }
  if (edited("name") && workspace.kind !== "system" && name !== workspace.name) {
    await commitCatalogChange("rename-workspace", { workspaceId, name, clientTraceId });
    committed?.("name");
  }
  if (edited("comment") && comment !== String(workspace.comment ?? "")) {
    applySnapshot(await control("board-column-comment", { columnId: `workspace:${workspaceId}`, comment }));
    committed?.("comment");
  }
  const currentRuleValue = workspace?.developerRules ?? workspace?.rules;
  const currentRules = typeof currentRuleValue === "string"
    ? currentRuleValue
    : String(currentRuleValue?.content ?? "");
  if (edited("rules") && String(rules ?? "") !== currentRules) {
    applySnapshot(await control("update-workspace-rules", { workspaceId, content: String(rules ?? "") }));
    committed?.("rules");
  }
  await saveCardRuleLinks("workspace", workspaceId, ruleLinks, linkCommitted);
  if (folderChanged && (!folderName || moveTarget)) {
    const receipt = await agentHub.workspaceFolders.submit("move", {
      workspaceId, sourceFolderId,
      target: moveTarget ? { id: moveTarget.id, revision: moveTarget.revision } : null,
    }, { workspaceId, workspaceName: name, targetId: moveTarget?.id ?? null, targetName: String(folderName ?? ""), keyboard: true });
    if (receipt?.status !== "succeeded") return reject?.(receipt?.error?.message);
  }
  resolve?.();
}, reject));
function browseHostDirectory(initialPath) {
  return new Promise(resolve => {
    const dialog = document.createElement("dialog");
    dialog.className = "hub-host-directory-picker";
    dialog.setAttribute("aria-label", clientCopy("client.folder.hub", "Папка на машине Hub"));
    const address = document.createElement("input");
    address.type = "text";
    address.setAttribute("aria-label", clientCopy("client.folder.hubPath", "Путь к папке на машине Hub"));
    address.value = initialPath;
    const files = document.createElement("div");
    files.className = "hub-host-directory-list";
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    let requested = 0;
    let current = null;
    const button = (label, action) => {
      const element = document.createElement("button");
      element.type = "button";
      element.textContent = label;
      element.addEventListener("click", action);
      return element;
    };
    const close = button("Отмена", () => dialog.close());
    const select = button("Выбрать папку", () => {
      if (current) { resolve({ path: current }); dialog.close(); }
    });
    async function readDirectory(directory, offset = 0) {
      const request = ++requested;
      select.disabled = true;
      status.textContent = (window.AgentHubInterfaceLanguage?.text("common.loading") ?? "Загрузка…");
      try {
        const result = await control("browse-directory", { list: true, initialPath: directory, offset });
        if (request !== requested || !dialog.open) return;
        current = result.current;
        address.value = current;
        select.disabled = false;
        status.textContent = "";
        const folders = result.directories.map(folder => button(folder.name, () => readDirectory(folder.path)));
        if (result.parent) folders.unshift(button("На уровень выше", () => readDirectory(result.parent)));
        if (offset > 0) folders.push(button("Предыдущие папки", () => readDirectory(current, Math.max(0, offset - 100))));
        if (result.nextOffset != null) folders.push(button("Следующие папки", () => readDirectory(current, result.nextOffset)));
        files.replaceChildren(...folders);
      } catch {
        if (request !== requested || !dialog.open) return;
        files.replaceChildren();
        status.textContent = clientCopy("client.folder.openFailed", "Не удалось открыть папку. Проверьте путь на машине Hub.");
      }
    }
    const form = document.createElement("form");
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.textContent = (window.AgentHubInterfaceLanguage?.text("common.open") ?? "Открыть");
    form.append(address, submit);
    form.addEventListener("submit", event => {
      event.preventDefault();
      void readDirectory(address.value);
    });
    dialog.addEventListener("close", () => { resolve(null); dialog.remove(); }, { once: true });
    dialog.append(form, files, status, select, close);
    document.body.append(dialog);
    dialog.showModal();
    void readDirectory(initialPath);
  });
}

agentHub.on("directory:browse", ({ initialPath, resolve, reject }) => {
  async function browse() {
    if (lastSnapshot?.ownerAccess === true && !await hasLocalWorkspaceFileAccess()) {
      return browseHostDirectory(initialPath);
    }
    return control("browse-directory", { initialPath });
  }
  void browse().then(resolve, reject);
});
document.addEventListener("agenthub:board-action", (event) => {
  const detail = event.detail ?? {};
  if (detail.type === "read") {
    void control("board-task-read", { id: detail.id, clientTraceId: detail.clientTraceId }).then(
      result => window.AgentHubTaskBoard.showDetails({ ...detail, result }),
      error => window.AgentHubTaskBoard.showDetails({ ...detail, error: String(error?.message ?? error) }),
    );
    return;
  }
  if (detail.type === "operation-read") {
    void control("board-task-read", { id: detail.id }).then(result =>
      window.AgentHubTaskBoard.showOperations({ id: detail.id, result }),
      error => agentHub.toast(String(error?.message ?? error)));
    return;
  }
  if (detail.type === "rebase") {
    const { type, ...params } = detail;
    void control("board-task-rebase", params).then(
      () => undefined, error => agentHub.toast(String(error?.message ?? error)),
    ).then(() => control("board-task-read", { id: detail.id })).then(
      result => window.AgentHubTaskBoard.showOperations({ id: detail.id, result }),
      error => agentHub.toast(String(error?.message ?? error)),
    );
    return;
  }
  if (detail.type === "operation-cancel") {
    // Stop must reach the backend while the original board command is waiting.
    const { type, ...params } = detail;
    void control("board-task-operation-cancel", params).then(result => {
      window.AgentHubTaskBoard.showOperations({ id: detail.id, result });
      agentHub.toast(result.cancellation?.phase === "stopped"
        ? "Операция прервана. Незавершённая работа сохранена."
        : result.cancellation?.phase === "already_terminal" ? "Операция уже завершена."
          : "Остановка запрошена; прежние эффекты пока неизвестны.");
    }, error => agentHub.toast(String(error?.message ?? error)));
    return;
  }
  if (detail.type === "diff") {
    void control("board-task-diff", { id: detail.id }).then(
      (result) => window.AgentHubTaskBoard.showDiff({ ...detail, result }),
      (error) => window.AgentHubTaskBoard.showDiff({ ...detail, error: error.message }),
    );
    return;
  }
  let succeeded = false;
  let actionError = "";
  let cancelled = false;
  const moveTraceId = detail.type === "move" ? detail.requestId : undefined;
  const traceMetadata = moveTraceId ? boardMoveTrace : undefined;
  void runAction(async () => {
    if (!lastSnapshot?.boardLayout && ["move-column", "update-comment"].includes(detail.type)) {
      agentHub.toast(clientCopy("client.notice.updating", "Agent Hub завершает обновление runtime. Повторите действие через минуту."));
      return;
    }
    const actions = {
      create: "board-task-create",
      update: "board-task-update",
      checklist: "board-task-checklist",
      "checklist-linked-task-action": "board-task-checklist-linked-action",
      status: "board-task-status",
      move: "board-task-move",
      complete: "board-task-complete",
      remove: "board-task-remove",
      start: "board-task-start",
      "move-column": "board-column-move",
      "update-comment": "board-column-comment",
    };
    if (detail.type === "attachment-add") {
      const attachments = [];
      for (const attachment of detail.attachments ?? []) attachments.push(await uploadAttachment(attachment));
      const result = await control("board-task-attachment-add", { id: detail.id, attachments });
      succeeded = true;
      applySnapshot(result);
      agentHub.toast(clientCopy("client.notice.attachmentsAdded", "Вложения добавлены"));
      return;
    }
    const action = actions[detail.type];
    if (!action) return;
    const { type: _type, ...params } = detail;
    if (moveTraceId) params.clientTraceId = moveTraceId;
    if (detail.type === "status") params.statusMode ??= "manual";
    if (lastSnapshot && ["move", "status"].includes(detail.type)) params.responseView = "task-board";
    let result = await control(action, params);
    while (["complete", "remove"].includes(detail.type) && result.lifecycleResult?.confirmationRequired) {
      const decision = await window.AgentHubTaskCleanupConfirmation.confirm({
        confirmation: result.lifecycleResult,
        action,
        params,
        request: control,
      });
      if (!decision.confirmed) { cancelled = true; return; }
      result = decision.result;
    }
    succeeded = true;
    applySnapshot(result, { traceMetadata });
    if (detail.type === "start" && result.startedBoardTask) agentHub.showSelectedTask();
    if (result.taskAssignment?.launchStatus === "separate-start") {
      agentHub.toast(clientCopy("board.task.executorChanged", "Исполнитель изменён. Запуск в новом Stream выполняется отдельно."));
    } else if (result.taskAssignment?.launchStatus === "unconfirmed") {
      agentHub.toast(clientCopy("board.task.executorLaunchUnconfirmed", "Исполнитель изменён. Запуск в новом Stream не подтверждён."));
    }
    if (detail.type === "update") agentHub.toast(clientCopy("client.notice.taskUpdated", "Изменения сохранены"));
    if (detail.type === "status") agentHub.toast(clientCopy("client.notice.taskStatusChanged", "Статус задачи изменён"));
    if (detail.type === "remove") agentHub.toast(clientCopy("client.notice.taskDeleted", "Задача удалена"));
  }, error => { actionError = String(error?.message ?? error); }, moveTraceId, traceMetadata).finally(() => {
    window.AgentHubTaskBoard?.finishAction?.({
      type: detail.type,
      id: detail.id,
      succeeded,
      error: actionError,
      cancelled,
      requestId: detail.requestId,
      operation: detail.operation,
      itemId: detail.itemId,
    });
  });
});
agentHub.on("workspace:create-from-stream", ({ streamId, name }) => runAction(async () => applySnapshot(
  await control("create-workspace-from-stream", { streamId, name }),
)));
const pendingCatalogReadbacks = new Map();
let catalogWriteQueue = Promise.resolve();

function catalogStreamOrder(workspace) {
  return [...(workspace.streams ?? [])].sort((a, b) => a.ordinal - b.ordinal).map(stream => stream.id);
}

function expectedCatalogMove(snapshot, previous, { streamId, workspaceId, beforeStreamId }) {
  if (previous && !previous.moveOrders) return null;
  const orders = new Map(previous?.moveOrders);
  const workspaces = snapshot?.workspaces ?? [];
  const destination = workspaces.find(workspace => workspace.id === workspaceId);
  const orderFor = workspace => orders.get(workspace.id) ?? catalogStreamOrder(workspace);
  const source = workspaces.find(workspace => orderFor(workspace).includes(streamId));
  if (!source || !destination) return null;

  const targetOrder = orderFor(destination).filter(id => id !== streamId);
  const index = beforeStreamId == null ? targetOrder.length : targetOrder.indexOf(beforeStreamId);
  if (index < 0) return null;
  targetOrder.splice(index, 0, streamId);
  if (source !== destination) orders.set(source.id, orderFor(source).filter(id => id !== streamId));
  orders.set(destination.id, targetOrder);
  return orders;
}

function catalogMatchesMoveOrders(snapshot, orders) {
  return orders && [...orders].every(([id, expected]) => {
    const workspace = snapshot?.workspaces?.find(workspace => workspace.id === id);
    if (!workspace) return false;
    const actual = catalogStreamOrder(workspace);
    return actual.length === expected.length && actual.every((id, index) => id === expected[index]);
  });
}

function catalogContainsChange(snapshot, action, params, catalogName) {
  const workspaces = snapshot?.workspaces ?? [];
  if (action === "rename-workspace") {
    return workspaces.some(workspace => workspace.id === params.workspaceId
      && workspace.name === (catalogName?.name ?? params.name));
  }
  if (action === "rename-stream") {
    return workspaces.some(workspace => workspace.streams?.some(stream =>
      stream.id === params.streamId && stream.name === (catalogName?.name ?? params.name)));
  }
  const workspace = workspaces.find(item => item.id === params.workspaceId);
  if (!workspace) return false;
  const streams = catalogStreamOrder(workspace);
  const position = streams.indexOf(params.streamId);
  return position >= 0 && (streams[position + 1] ?? null) === (params.beforeStreamId ?? null);
}

function settleCatalogReadbacks(snapshot, notModified = false) {
  if (!pendingCatalogReadbacks.size) return;
  const serverKey = snapshotServerKey(serverIdentity(snapshot));
  const entries = [...pendingCatalogReadbacks].filter(([, entry]) => !entry.owner || entry.owner === serverKey);
  const legacyMoves = entries.filter(([, entry]) => entry.action === "move-stream" && !entry.revision);
  // A later move can move an earlier insertion anchor. Only a snapshot
  // matching the resulting order proves the whole acknowledged prefix.
  const confirmedMovePrefix = legacyMoves.findLastIndex(([, entry]) =>
    (!notModified || appliedSnapshotGeneration > entry.moveSnapshotGeneration)
    && (catalogMatchesMoveOrders(snapshot, entry.moveOrders)
      || (legacyMoves.length === 1 && catalogContainsChange(snapshot, entry.action, entry.params))));
  const confirmedMoves = new Set(legacyMoves.slice(0, confirmedMovePrefix + 1).map(([traceId]) => traceId));
  const covered = new Set();
  const completed = [];
  // A confirmed rename also covers older names of the same entity.
  for (const [traceId, { action, params, catalogName, revision, finish }] of entries.reverse()) {
    const key = `${action}:${params.streamId || params.workspaceId}`;
    const confirmed = revision
      ? catalogRevisionCovers(snapshot?.catalogRevision, revision)
      : action === "move-stream" ? confirmedMoves.has(traceId)
        : covered.has(key) || catalogContainsChange(snapshot, action, params, catalogName);
    if (!confirmed) continue;
    covered.add(key);
    pendingCatalogReadbacks.delete(traceId);
    completed.push(finish);
  }
  // Release older projections first, so an unchanged snapshot cannot reveal one.
  for (const finish of completed.reverse()) finish(notModified);
}

async function commitCatalogChange(action, params, finishMove, started = commandTrace.now()) {
  const clientTraceId = params.clientTraceId || commandTrace.currentId() || commandTrace.newId();
  const kind = action === "rename-workspace" ? "workspace" : action === "rename-stream" ? "stream" : "";
  const releaseName = kind ? agentHub.projectCatalogName(kind, {
    id: params.workspaceId || params.streamId, name: params.name,
  }) : null;
  if (kind) commandTrace.afterPaint("ui-render", "catalog-name-optimistic-paint", started, clientTraceId);
  const owner = snapshotServerKey(observedServerIdentity);
  const queuedAt = commandTrace.now();
  let moveSnapshot;
  let moveSnapshotGeneration;
  let previousMove;
  const write = catalogWriteQueue.then(() => {
    if (action === "move-stream") {
      moveSnapshot = lastSnapshot;
      moveSnapshotGeneration = appliedSnapshotGeneration;
      previousMove = [...pendingCatalogReadbacks.values()].findLast(entry =>
        entry.action === action && entry.owner === owner && !entry.revision);
    }
    commandTrace.record("ui-control", "catalog-write-client-wait", commandTrace.now() - queuedAt, clientTraceId);
    return control(action, { ...params, clientTraceId, catalogReceipt: true });
  });
  catalogWriteQueue = write.catch(() => {});
  let response;
  try {
    response = await write;
  } catch (error) {
    if (releaseName) {
      releaseName();
      commandTrace.afterPaint("ui-render", "catalog-name-rollback-paint", started, clientTraceId);
    }
    throw error;
  }
  commandTrace.record("ui-control", "catalog-commit-received", commandTrace.now() - started, clientTraceId);
  if (response?.catalogName) releaseName?.update(response.catalogName);
  pendingCatalogReadbacks.set(clientTraceId, {
    action, params, owner, revision: response?.catalogRevision, catalogName: response?.catalogName,
    moveSnapshotGeneration,
    moveOrders: action === "move-stream" && !response?.catalogRevision
      ? expectedCatalogMove(moveSnapshot, previousMove, params) : null,
    finish: (render) => {
      releaseName?.(render);
      finishMove?.(false, render);
      commandTrace.afterPaint("ui-render", "catalog-change-painted", started, clientTraceId);
    },
  });
  if (response?.catalogCommitted !== true) applySnapshot(response);
  // A read can be served by an older cache even when requested after ACK.
  if (pendingCatalogReadbacks.has(clientTraceId)) void refresh();
}

agentHub.on("stream:rename", ({ streamId, name }) => runAction(
  () => commitCatalogChange("rename-stream", { streamId, name }),
));
agentHub.on("stream:archive", ({ streamId }) => runAction(async () => applySnapshot(
  await control("archive-stream", { streamId }),
)));
agentHub.on("stream:move", ({ streamId, workspaceId, beforeStreamId, clientTraceId, finish, started }) => runAction(
  () => commitCatalogChange("move-stream", { streamId, workspaceId, beforeStreamId, clientTraceId }, finish, started),
  () => finish?.(true), clientTraceId,
));
agentHub.on("stream:rebirth", ({ streamId, provider, taskId: targetTaskId }) => runAction(async () => {
  beginNavigation();
  const identity = exactTaskParams(targetTaskId || selectedTaskId);
  const snapshot = await control("rotate-stream", {
    ...identity,
    provider: ["codex", "claude"].includes(provider) ? provider : identity.provider,
    streamId,
  });
  const rotatedThreadId = String(snapshot.rotation?.threadId ?? "").trim();
  const created = (snapshot.tasks ?? []).find((task) => (
    task.streamId === streamId
    && String(task.threadId ?? "").trim() === rotatedThreadId
  ));
  if (created) {
    pendingSelectionId = taskId(created.provider, created.threadId, created.streamId);
    rememberSelectedTaskId(pendingSelectionId);
  }
  applySnapshot(snapshot);
  pendingSelectionId = "";
  if (created) replaceRoute(`#/chat/${encodeURIComponent(created.provider)}/${encodeURIComponent(created.threadId)}`);
  agentHub.showSelectedTask();
}));
agentHub.on("stream:continue-provider", ({ streamId, provider }) => runAction(async () => {
  beginNavigation();
  const selectedProvider = ["codex", "claude"].includes(provider) ? provider : "codex";
  const snapshot = await control("new-task", {
    provider: selectedProvider,
    streamId,
  });
  const created = (snapshot.tasks ?? []).find((task) => task.selected && task.streamId === streamId);
  if (created) {
    pendingSelectionId = taskId(created.provider, created.threadId, created.streamId);
    rememberSelectedTaskId(pendingSelectionId);
  }
  applySnapshot(snapshot);
  pendingSelectionId = "";
  if (created) replaceRoute(`#/chat/${encodeURIComponent(created.provider)}/${encodeURIComponent(created.threadId)}`);
  agentHub.showSelectedTask();
}));
agentHub.on("stream:create-card", ({
  workspaceId, creationId, name, settings, automaticModel, rules, clientTraceId, resolve, reject,
}) => {
  beginNavigation();
  return runAction(async () => {
    const pendingDefault = automaticModel && pendingProviderModelDefaults.get(settings.provider);
    if (pendingDefault) await pendingDefault.saved;
    if (automaticModel) {
      const readback = reconcileProviderModelDefault(settings.provider);
      if (readback) await readback;
    }
    const streamSettings = automaticModel ? { ...settings, model: automaticModel() } : settings;
    const result = await control("create-stream", {
      workspaceId, creationId, name, settings: streamSettings, rules, clientTraceId,
    });
    const streamId = String(result?.createdStream?.id ?? "");
    if (!streamId) throw new Error("Agent Hub не создал Stream");
    resolve?.();
    pendingSelectionId = streamId;
    rememberSelectedTaskId(streamId);
    applySnapshot(result);
    pendingSelectionId = "";
    replaceRoute(`#/chat/stream/${encodeURIComponent(streamId)}`);
    agentHub.selectTask(streamId);
    agentHub.showSelectedTask();
  }, reject, clientTraceId);
});
agentHub.on("stream:save-card", ({
  streamId, name, settings, rules, ruleLinks, linkCommitted, committed, resolve, reject, clientTraceId,
}) => runAction(async () => {
  if (settings) {
    applySnapshot(await control("update-stream-settings", { streamId, settings, mergeSettings: true }));
    committed?.("settings");
  }
  if (rules !== undefined) {
    applySnapshot(await control("update-stream-rules", { streamId, content: rules }));
    committed?.("rules");
  }
  if (name !== undefined) {
    await commitCatalogChange("rename-stream", { streamId, name, clientTraceId });
    committed?.("name");
  }
  await saveCardRuleLinks("stream", streamId, ruleLinks, linkCommitted);
  resolve?.();
}, reject));

function confirmProviderModelDefault(provider, saved) {
  const confirmed = confirmedProviderModelDefaults.get(provider);
  if ((confirmed?.revision ?? 0) < saved?.revision) {
    confirmedProviderModelDefaults.set(provider, saved);
  }
}

function projectedProviderModelDefaults() {
  return Object.fromEntries([
    ...[...confirmedProviderModelDefaults].map(([provider, saved]) => [provider, saved.model]),
    ...[...pendingProviderModelDefaults].map(([provider, pending]) => [provider, pending.model]),
  ]);
}

function reconcileProviderModelDefault(provider) {
  const unresolved = unresolvedProviderModelDefaults.get(provider);
  if (!unresolved) return null;
  unresolved.readback ??= control("provider-model-default-outcome", {
    provider, operationId: unresolved.clientTraceId, clientTraceId: unresolved.clientTraceId,
  }, {
    signal: AbortSignal.timeout(DEFAULT_CONTROL_TIMEOUT_MS),
  }).then(outcome => {
    const receipt = outcome?.receipt;
    const current = outcome?.current;
    if (receipt?.provider !== provider || receipt.model !== unresolved.model
      || !Number.isSafeInteger(receipt.revision) || !Number.isSafeInteger(current?.revision)
      || current.revision < receipt.revision || typeof current.model !== "string") {
      throw new Error("Сервер ещё не подтвердил запись модели агента");
    }
    if (unresolvedProviderModelDefaults.get(provider) !== unresolved) return;
    confirmProviderModelDefault(provider, current);
    unresolvedProviderModelDefaults.delete(provider);
    agentHub.setDefaultModelsByProvider(projectedProviderModelDefaults());
  }).finally(() => { unresolved.readback = null; });
  return unresolved.readback;
}

agentHub.on("provider-model-default:set", ({ provider, model, isDisplayed }) => {
  const clientTraceId = commandTrace.currentId() || commandTrace.newId();
  const started = commandTrace.now();
  const previous = pendingProviderModelDefaults.get(provider);
  const pending = { model, saved: null };
  pendingProviderModelDefaults.set(provider, pending);
  agentHub.setDefaultModelsByProvider(projectedProviderModelDefaults());
  commandTrace.afterPaint("ui-render", "provider-model-default-paint", started, clientTraceId,
    { serverReleaseId: lastSnapshot?.server?.process?.releaseId }, null, isDisplayed);
  pending.saved = runAction(async () => {
    if (previous) {
      await commandTrace.measure("ui-control", "provider-model-default-queued", () => previous.saved, clientTraceId);
    }
    const saved = await control("save-provider-model-default", { provider, model, clientTraceId });
    if (saved?.outcome === "not-applied" && saved.operationId === clientTraceId
      && saved.provider === provider && saved.model === model) {
      throw Object.assign(new Error(saved.message || "Сервер отклонил запись модели"), { providerModelDefaultNotApplied: true });
    }
    if (saved?.provider !== provider || saved.model !== model || !Number.isSafeInteger(saved.revision)) {
      throw new Error("Сервер не подтвердил модель по умолчанию");
    }
    confirmProviderModelDefault(provider, saved);
    unresolvedProviderModelDefaults.delete(provider);
  }, (error) => {
    if (!error?.providerModelDefaultNotApplied) {
      unresolvedProviderModelDefaults.set(provider, { clientTraceId, model, readback: null });
    } else if (pendingProviderModelDefaults.get(provider) === pending) {
      void refresh();
    }
  }, clientTraceId).finally(() => {
    if (pendingProviderModelDefaults.get(provider) === pending) {
      pendingProviderModelDefaults.delete(provider);
      agentHub.setDefaultModelsByProvider(projectedProviderModelDefaults());
      // Automatic creation joins the original receipt read. A snapshot can
      // pass a write waiting for SQLite and does not settle that command.
      void reconcileProviderModelDefault(provider)?.catch(() => {});
    }
  });
});

let modelCatalogRefresh = null;
agentHub.on("model-catalog:refresh", ({ manual = false } = {}) => {
  if (modelCatalogRefresh) return;
  agentHub.setModelCatalogRefreshing(true);
  modelCatalogRefresh = runAction(async () => {
    const result = await control("refresh-model-catalog");
    if (result?.snapshot) applySnapshot(result.snapshot);
    if (manual) agentHub.toast(result?.refreshed
      ? "Список доступных моделей обновлён"
      : "Каталог пока недоступен; прежний список сохранён");
  }).finally(() => {
    modelCatalogRefresh = null;
    agentHub.setModelCatalogRefreshing(false);
  });
});
agentHub.on("task:archive", ({ id } = {}) => runAction(async () => applySnapshot(
  await control("archive-task", id ? exactTaskParams(id) : exactSelectedTaskParams()),
)));
agentHub.on("task:stop", ({ id } = {}) => runAction(async () => {
  const traceId = commandTrace.currentId() || commandTrace.newId();
  const targetId = id || selectedTaskId;
  const target = targetId ? exactTaskParams(targetId) : exactSelectedTaskParams();
  const queued = (lastSnapshot?.deferredInputs ?? []).filter((item) => (
    item.state === "queued"
    && taskId(item.provider, item.threadId, item.streamId) === targetId
  ));
  const stopped = await window.AgentHubMessageLifecycle.stopTaskControls({
    cancel: () => control("cancel-run", { ...target, clientTraceId: traceId }),
    pause: (item) => control("deferred-input", { id: item.id, action: "pause", clientTraceId: traceId }),
    queued,
  });
  const stoppedMessage = stopped.result?.message ?? "Остановка запрошена";
  agentHub.toast(stopped.pauseFailures
    ? `${stoppedMessage}. Сообщений очереди, которые не удалось приостановить: ${stopped.pauseFailures}.`
    : queued.length
      ? `${stoppedMessage}. Очередь приостановлена.`
      : stoppedMessage);
  void refresh();
}));
agentHub.on("task:diff", ({ id }) => runAction(async () => {
  const targetId = id || selectedTaskId;
  const identity = taskIdentity(targetId);
  if (!identity) throw new Error("Сначала выберите задачу");
  const diff = await control("task-diff", identity);
  agentHub.setTaskDiff(targetId, diff?.text || "В выбранной задаче изменений файлов нет.");
}));
agentHub.on("status:open", () => runAction(async () => {
  const status = await control("status-details");
  const rows = Object.entries(status ?? {}).map(([name, value]) => ({
    name,
    value: typeof value === "string" ? value : JSON.stringify(value),
  }));
  agentHub.setStatus({ rows });
}));

function trimHistoryToFifteenDays(payload) {
  if (!payload || typeof payload !== "object" || payload.error) return payload;
  const toMs = Date.parse(payload.to ?? "");
  const endMs = Number.isFinite(toMs) ? toMs : Date.now();
  const start = new Date(endMs);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - 14);
  const fromMs = start.getTime();
  const keepPoint = (point) => {
    const at = Date.parse(point?.at ?? "");
    return Number.isFinite(at) && at >= fromMs && at <= endMs;
  };
  const result = {
    ...payload,
    range: "15d",
    from: new Date(fromMs).toISOString(),
    to: new Date(endMs).toISOString(),
  };
  if (Array.isArray(payload.series)) {
    result.series = payload.series.map((series) => ({
      ...series,
      points: Array.isArray(series.points) ? series.points.filter(keepPoint) : [],
    }));
  }
  if (Array.isArray(payload.points)) {
    result.points = payload.points.filter(keepPoint);
    result.totalCredits = result.points.reduce(
      (total, point) => total + Math.max(0, Number(point?.credits) || 0),
      0,
    );
    result.bucket = "day";
    result.bucketMs = 24 * 60 * 60_000;
    result.axisTo = result.to;
  }
  if (Array.isArray(payload.accountActivity)) {
    result.accountActivity = payload.accountActivity.map((entry) => ({
      ...entry,
      intervals: (Array.isArray(entry?.intervals) ? entry.intervals : []).flatMap((interval) => {
        const intervalFrom = Math.max(fromMs, Date.parse(interval?.from ?? ""));
        const intervalTo = Math.min(endMs, Date.parse(interval?.to ?? ""));
        return Number.isFinite(intervalFrom) && Number.isFinite(intervalTo) && intervalTo > intervalFrom
          ? [{ from: new Date(intervalFrom).toISOString(), to: new Date(intervalTo).toISOString() }]
          : [];
      }),
    }));
  }
  return result;
}

async function readHistoryWithRangeCompatibility(action, range, params = {}, firstPayload) {
  const requestedRange = String(range || "24h");
  let payload = firstPayload ?? await control(action, { ...params, range: requestedRange });
  if (requestedRange !== "15d" || payload?.range === "15d") return payload;
  // Runtime до поддержки 15d нормализует неизвестный диапазон в 24h.
  // Берём уже поддерживаемые 30d и оставляем 15 календарных дней включая сегодня.
  payload = await control(action, { ...params, range: "30d" });
  return trimHistoryToFifteenDays(payload);
}

async function refreshCurrentRateLimits() {
  if (rateLimitRefreshInFlight) return;
  rateLimitRefreshInFlight = true;
  try {
    agentHub.setCurrentRateLimits(await control("rate-limit-history", {
      range: "24h", currentOnly: true, includeOpenCodeLimit: true,
    }));
  } catch (error) {
    agentHub.setCurrentRateLimits({ error: String(error?.message ?? error) });
  } finally {
    rateLimitRefreshInFlight = false;
  }
}

agentHub.on("limits:open", ({ range, clientTraceId }) => runAction(async () => {
  try {
    agentHub.setRateLimitHistory(await readHistoryWithRangeCompatibility("rate-limit-history", range, {
      maxPointsPerSeries: 600, clientTraceId,
    }), clientTraceId);
  } catch (error) {
    agentHub.setRateLimitHistory({ range, error: String(error?.message ?? error) }, clientTraceId);
  }
}, null, clientTraceId));
agentHub.on("usage:open", ({ range, turnTimeMode, clientTraceId }) => runAction(async () => {
  try {
    agentHub.setUsageHistory(await readHistoryWithRangeCompatibility("usage-history", range, {
      maxPoints: 600,
      turnTimeMode, clientTraceId,
    }), clientTraceId);
  } catch (error) {
    agentHub.setUsageHistory({
      range,
      accountKey: "",
      turnTimeMode,
      error: error?.message || "Не удалось загрузить учётный расход.",
    }, clientTraceId);
  }
}, null, clientTraceId));
agentHub.on("comparison:open", ({ range, seriesId, accountKey, turnTimeMode, clientTraceId }) => runAction(async () => {
  const requestedRange = String(range || "24h");
  const requestedSeriesId = String(seriesId || "codex:primary");
  const requestedAccountKey = String(accountKey || "");
  const apply = result => agentHub.setUsageComparison({
    ...result, range: requestedRange, seriesId: requestedSeriesId, turnTimeMode, clientTraceId,
  });
  const allAccounts = requestedAccountKey === "all";
  const query = { maxPoints: 600, provider: "codex", accountKey: allAccounts ? "" : requestedAccountKey,
    turnTimeMode, clientTraceId };
  let limits;
  let firstUsage;
  try {
    const result = await control("usage-history", {
      ...query, range: requestedRange, includeComparisonLimits: true, comparisonAllAccounts: allAccounts,
    });
    if (result?.limits && result?.usage) {
      apply(result);
      return;
    }
    firstUsage = result;
    // Older runtimes return the ordinary usage DTO. Keep the existing separate
    // reads for that protocol, including the 15-day range compatibility path.
    limits = await readHistoryWithRangeCompatibility("rate-limit-history", requestedRange, {
      maxPointsPerSeries: 600, clientTraceId,
    });
  } catch (error) {
    apply({
      accountKey: requestedAccountKey,
      limits: { range: requestedRange, error: String(error?.message ?? error) },
      usage: { range: requestedRange, error: "История лимитов недоступна." },
    });
    return;
  }
  const resolvedAccountKey = allAccounts
    ? "all"
    : requestedAccountKey || String(limits?.currentAccount?.key ?? "");
  const usageQuery = { ...query, accountKey: allAccounts ? "" : resolvedAccountKey };
  let usage = firstUsage;
  if (usage?.range !== requestedRange || usageQuery.accountKey !== query.accountKey) {
    try { usage = await readHistoryWithRangeCompatibility("usage-history", requestedRange, usageQuery,
      usageQuery.accountKey === query.accountKey ? firstUsage : undefined); }
    catch (error) { usage = { range: requestedRange, error: String(error?.message ?? error) }; }
  }
  apply({
    accountKey: resolvedAccountKey,
    limits,
    usage,
  });
}, null, clientTraceId));
function applyTextPreviewWordWrapSave(result, value) {
  if (result?.setting?.name !== "textPreviewWordWrap" || result.setting.value !== String(value)) {
    throw new Error("Hub не подтвердил сохранение режима переноса");
  }
  const responseOwner = snapshotServerKey(serverIdentity(result));
  const currentOwner = snapshotServerKey(observedServerIdentity);
  if (responseOwner && currentOwner && responseOwner !== currentOwner) {
    applySnapshot(result);
    return;
  }
  const acceptSnapshot = !snapshotResponseIsStale(result);
  if (acceptSnapshot) applySnapshot(result);
  // A poll can overtake the full reply without invalidating the saved setting.
  // Fence reads started before the acknowledgement, even if the version stayed the same.
  appliedSnapshotGeneration += 1;
  if (acceptSnapshot && result.settings?.textPreviewWordWrap === value) return;
  agentHub.setSelection({ textPreviewWordWrap: value });
  // The current snapshot still describes the old settings. Force a full
  // readback so an intervening save from another window is visible as well.
  if (lastSnapshot) lastSnapshot = { ...lastSnapshot, version: "" };
  void refresh();
}

window.addEventListener("agenthub:interface-language-confirmed", ({ detail: language }) => {
  if (vscode) vscode.postMessage({ type: "agenthub:interface-language", language });
  window.AgentHubAndroid?.onInterfaceLanguageConfirmed?.();
});

window.addEventListener("agenthub:interface-language-request", ({ detail: { value, settled } }) => {
  void runAction(async () => {
    const result = await control("update-setting", { name: "interfaceLanguage", value });
    const saved = result?.setting?.interfaceLanguage;
    if (result?.setting?.name !== "interfaceLanguage" || saved?.value !== value) {
      throw new Error(window.AgentHubInterfaceLanguage.text("settings.interfaceLanguageUnconfirmed"));
    }
    const responseOwner = snapshotServerKey(serverIdentity(result));
    const currentOwner = snapshotServerKey(observedServerIdentity);
    if (responseOwner && currentOwner && responseOwner !== currentOwner) {
      applySnapshot(result);
      return;
    }
    if (!snapshotResponseIsStale(result)) {
      applySnapshot(result);
      appliedSnapshotGeneration += 1;
      window.AgentHubInterfaceLanguage.accept(saved);
    }
    if (lastSnapshot) lastSnapshot = { ...lastSnapshot, version: "" };
    void refresh();
  }).finally(settled);
});

agentHub.on("selection:set", async ({ key, value, mutationId = "", settled }) => {
  const names = {
    model: "model",
    reasoning: "reasoning",
    mode: "mode",
    project: "project",
    autoApprove: "approvalMode",
    includeClaudeUsage: "includeClaudeUsage",
    activityRecentMinutes: "activityRecentMinutes",
    streamOrderMode: "streamOrderMode",
    streamCardWidthMode: "streamCardWidthMode",
    streamCardFixedWidth: "streamCardFixedWidth",
    streamCardGapEnabled: "streamCardGapEnabled",
    pinnedWorkspaceStreams: "pinnedWorkspaceStreams",
    quickMessages: "quickMessages",
    quickMessageActionMode: "quickMessageActionMode",
    textPreviewWordWrap: "textPreviewWordWrap",
  };
  const name = names[key];
  if (!name) return;
  const tracksProjection = key === "includeClaudeUsage";
  const tracksPending = tracksProjection
    || ["pinnedWorkspaceStreams", "quickMessages", "quickMessageActionMode"].includes(key);
  if (tracksPending) agentHub.setSelectionPending(key, true, mutationId);
  const taskIdentity = ["provider", "project", "model", "reasoning", "mode"].includes(name)
    ? exactSelectedTaskParams()
    : {};
  try {
    await runAction(async () => {
      const result = await control("update-setting", {
        ...taskIdentity,
        name,
        value: key === "autoApprove"
          ? (value ? "auto" : "manual")
          : ["pinnedWorkspaceStreams", "quickMessages"].includes(key)
            ? JSON.stringify(value ?? {})
            : value,
      });
      if (key === "textPreviewWordWrap") applyTextPreviewWordWrapSave(result, value);
      else applySnapshot(result);
      if (tracksProjection) {
        requestUsageHistory(usageState.range, { force: true });
        await loadJournal({ force: true });
      }
      return true;
    }, () => agentHub.rejectSelection?.(key, mutationId));
  } finally {
    if (tracksPending) agentHub.setSelectionPending(key, false, mutationId);
    settled?.();
  }
});
agentHub.on("approval:respond", ({ id, decision, answers, clientTraceId }) => runAction(async () => {
  const question = decision === "submit" && lastSnapshot?.pendingApprovals?.find((approval) => (
    (approval.key ?? approval.id) === id && approval.kind === "async-user-input"
  ));
  if (question && (answeredAsyncQuestions.has(id) || answeringAsyncQuestions.has(id))) return;
  if (question) answeringAsyncQuestions.add(id);
  const traceId = clientTraceId || commandTrace.currentId() || commandTrace.newId();
  try {
    const receipt = await control("resolve-approval", {
      key: id, decision, clientTraceId: traceId, ...(answers ? { answers } : {}),
    });
    if (!question || receipt?.decision !== "submitted"
      || receipt.clientUserMessageId !== "question-answer:" + id.slice("question:".length)
      || !id.startsWith("question:")) {
      applySnapshot(await control("snapshot"));
      return;
    }
    const started = commandTrace.now();
    answeredAsyncQuestions.add(id);
    const target = receipt.replyTarget;
    if (target?.provider && target.threadId && target.streamId === question.streamId && receipt.answers) {
      const { dialog, text, questions } = question;
      rememberAnswer({ ...target, clientUserMessageId: receipt.clientUserMessageId },
        { dialog, text: dialog ? text : "", questions, answers: receipt.answers });
    }
    const task = snapshotTask(lastSnapshot, question.streamId);
    if (task) {
      const stableTaskId = taskId(task.provider, task.threadId, task.streamId);
      if (stableTaskId === selectedTaskId && !task.running && target && sameIdentity(target, task)) {
        answerStartObservation = {
          ...target, clientUserMessageId: receipt.clientUserMessageId,
          startObservationDeadline: commandTrace.now() + MESSAGE_START_OBSERVATION_MS,
        };
      }
      const approvals = projectedTaskApprovals(lastSnapshot, task, stableTaskId === snapshotServerSelectedId(lastSnapshot));
      commandTrace.measure("ui-render", "approval-close-form",
        () => agentHub.setApprovals(stableTaskId, approvals), traceId);
      commandTrace.measure("ui-render", "approval-indicators", () => agentHub.patchTask(stableTaskId, {
        openQuestion: approvals.some((approval) => approval.questions?.length && approval.state !== "dispatching"),
      }), traceId);
      commandTrace.afterPaint("ui-render", "approval-answer-paint", started, traceId,
        { streamId: question.streamId }, () => ({
          outcome: document.querySelector('[data-approvals] .approval[data-approval-id="' + CSS.escape(id) + '"]')
            ? "failed" : "succeeded",
        }), () => selectedTaskId === stableTaskId && document.documentElement.dataset.view === "chat");
    }
    // The exact durable ACK is authoritative for the question. The usual
    // refresh can reconcile the rest of the Stream after the card closes.
    void refresh();
  } finally {
    if (question) answeringAsyncQuestions.delete(id);
  }
}));
agentHub.on("queue:remove", ({ id, taskId: taskIdValue, clientTraceId = commandTrace.newId() }) => runAction(async () => {
  const displayId = String(id ?? "");
  const localAlias = displayId.startsWith("local:");
  const localMessages = outgoingByTask.get(taskIdValue);
  const matchesItem = (item) => item.itemId === id || item.id === id;
  const deferred = localAlias
    ? localMessages?.get(displayId.slice("local:".length))
    : (lastSnapshot?.deferredInputs ?? []).find((item) => item.id === id)
      ?? [...(localMessages?.values() ?? [])].find(matchesItem)
      ?? [...outgoingByTask.values()].flatMap(messages => [...messages.values()]).find(matchesItem);
  const cancellationTaskId = deferred
    ? taskId(deferred.provider, deferred.threadId, deferred.streamId) : taskIdValue;
  const cancellationClientId = String(deferred?.clientUserMessageId ?? "");
  const messages = outgoingByTask.get(cancellationTaskId);
  if (messages?.has(cancellationClientId)) {
    // An old queue projection may outlive its canonical transfer/cancellation.
    // Let the existing receipt owner settle it before another server command.
    applyMessageReceipts(lastSnapshot);
    if (!messages.has(cancellationClientId)) {
      renderTaskQueue(cancellationTaskId);
      renderTaskMessages(cancellationTaskId);
      agentHub.toast(clientCopy("client.notice.messageAlreadyCancelled", "Сообщение уже отменено"));
      return;
    }
  }
  // A receipt-only card displays a local alias, which is never an RPC address.
  const addressedId = localAlias ? deferred?.itemId : deferred?.itemId ?? deferred?.id ?? id;
  const key = String(addressedId ?? "").trim();
  if (!key || key.startsWith("local:") || queueActionsInFlight.has(key) || acknowledgedQueueRemovals.has(key)) return;
  queueActionsInFlight.add(key);
  try {
    const clientUserMessageId = String(deferred?.clientUserMessageId ?? "");
    // Keep this intent's diagnostic UUID through transport/ACK, independently
    // of the addressed message's opaque business idempotency identity.
    const result = await control("deferred-input", { id: addressedId, action: "cancel",
      clientTraceId,
      ...(clientUserMessageId ? { clientUserMessageId } : {}) });
    const cancelled = result?.accepted === true && result?.cancelled === true && result.id === addressedId
      && (!clientUserMessageId || result.clientUserMessageId === clientUserMessageId);
    if (cancelled) {
      // A failed readback does not undo an exact positive acknowledgement.
      acknowledgedQueueRemovals.add(key);
    }
    if (clientUserMessageId) {
      const deferredTaskId = taskId(deferred.provider, deferred.threadId, deferred.streamId);
      outgoingMessages(deferredTaskId).delete(clientUserMessageId);
      renderTaskMessages(deferredTaskId);
    }
    if (cancelled && localAlias) renderTaskQueue(cancellationTaskId);
    applySnapshot(await control("snapshot", { clientTraceId }));
    agentHub.toast(controlAcknowledgementCopy(result?.message, "chat.queue.deferredRemoved", "Отложенное сообщение удалено"));
  } finally {
    queueActionsInFlight.delete(key);
  }
}));
const settledQueueSteerRefusals = new Set([
  "Сообщение уже отправляется; изменить текущий ход нельзя",
  "Текущий ход уже нельзя изменить; сообщение осталось в очереди",
  "Текущий ход уже завершён; сообщение осталось в очереди",
]);

async function runQueueAction(id, taskIdValue, clientTraceId, operation, { settleSteerBeforeReadback = false } = {}) {
  const key = String(id ?? "").trim();
  if (!key || queueActionsInFlight.has(key) || acknowledgedQueueRemovals.has(key)) return null;
  queueActionsInFlight.add(key);
  let settled = false;
  try {
    const result = await operation();
    settled = settleSteerBeforeReadback;
    return result;
  } catch (error) {
    // A generic request failure can follow a provider effect. Only these
    // definite refusals confirm that this attempt did not move the message.
    settled = settleSteerBeforeReadback && messageSendDefinitelyRejected(error)
      && settledQueueSteerRefusals.has(error.message);
    throw error;
  } finally {
    try {
      if (settled) {
        pendingQueueReadbackTraces.add(clientTraceId);
        void refresh();
      } else {
        applySnapshot(await control("snapshot", { clientTraceId }));
      }
    } finally {
      queueActionsInFlight.delete(key);
      optimisticQueueSteerIds.delete(key);
      renderTaskQueue(taskIdValue);
      renderTaskMessages(taskIdValue);
    }
  }
}

function controlAcknowledgementCopy(message, key, fallback) {
  if (message == null || message === "" || message === fallback) return clientCopy(key, fallback);
  if (message === fallback + ".") return clientCopy(key, fallback) + ".";
  return message;
}

agentHub.on("queue:accept", ({ id, taskId: taskIdValue, clientTraceId = commandTrace.newId() }) => runAction(() => runQueueAction(id, taskIdValue, clientTraceId, async () => {
  const result = await control("deferred-input", { id, action: "queue", clientTraceId });
  agentHub.toast(controlAcknowledgementCopy(result?.message, "chat.queue.afterTurnAccepted", "Сообщение будет отправлено после текущего хода"));
})));
agentHub.on("queue:steer", ({ id, taskId: taskIdValue, clientTraceId = commandTrace.newId() }) => runAction(() => runQueueAction(id, taskIdValue, clientTraceId, async () => {
  const started = commandTrace.now();
  const deferred = (lastSnapshot?.deferredInputs ?? []).find((item) => item.id === id)
    ?? [...(outgoingByTask.get(taskIdValue)?.values() ?? [])].find((item) => item.queueAdmission?.id === id);
  const clientUserMessageId = String(deferred?.clientUserMessageId ?? "").trim();
  const deferredTaskId = deferred ? taskId(deferred.provider, deferred.threadId, deferred.streamId) : taskIdValue;
  optimisticQueueSteerIds.add(String(id ?? ""));
  if (clientUserMessageId) {
    optimisticDeferredClientUserMessageIds.delete(clientUserMessageId);
    deferredClientUserMessageIds.delete(clientUserMessageId);
    patchOutgoing(deferredTaskId, clientUserMessageId, {
      itemId: clientUserMessageId,
      turnUserSlot: "steer",
      ...deliveryPatch("steering"),
      delivery: "Добавляется в ход…",
      deliveryKey: "chat.delivery.adding",
    });
  }
  renderTaskQueue(taskIdValue);
  let result;
  try {
    result = await control("deferred-input", { id, action: "steer",
      clientTraceId,
      ...(clientUserMessageId ? { clientUserMessageId } : {}) });
    if (result?.accepted !== true || (result.steered !== true && result.steerPending !== true)
      || (result.id != null && result.id !== id)
      || (clientUserMessageId && result.clientUserMessageId !== clientUserMessageId)
      || (deferred?.threadId && result.threadId !== deferred.threadId)) {
      throw new Error(controlAcknowledgementCopy(result?.message,
        "chat.queue.steerNotConfirmed", "Перенос сообщения в текущий ход не подтверждён"));
    }
  } catch (error) {
    if (clientUserMessageId) {
      optimisticDeferredClientUserMessageIds.add(clientUserMessageId);
      deferredClientUserMessageIds.add(clientUserMessageId);
      patchOutgoing(deferredTaskId, clientUserMessageId, deliveryPatch("queued"));
    }
    throw error;
  }
  if (result.steerPending === true && result.steered !== true) {
    return result;
  }
  // A confirmed move retires this queue address even if snapshot readback fails.
  acknowledgedQueueRemovals.add(id);
  if (clientUserMessageId) {
    const projection = queueHistoryReceiptProjection({ ...result, clientProjectionIntent: "conversation" });
    patchOutgoing(deferredTaskId, clientUserMessageId, {
      turnId: String(result.turnId ?? ""),
      queueAdmission: null,
      projectionAuthority: "canonical",
      projectionState: projection.projectionState,
      providerAccepted: projection.providerAccepted,
      ...deliveryPatch(projection.deliveryState, projection),
    });
  }
  renderTaskQueue(taskIdValue);
  agentHub.toast(controlAcknowledgementCopy(result.message, "chat.queue.steerConfirmed", "Сообщение добавлено в текущий ход"));
  if (clientUserMessageId) commandTrace.afterPaint("ui-render", "queue-steer-ack-paint", started, clientTraceId,
    { targetClientUserMessageId: clientUserMessageId },
    () => visibleMessageAcknowledgement({ clientUserMessageId }),
    () => selectedTaskId === deferredTaskId && document.documentElement.dataset.view === "chat");
}, { settleSteerBeforeReadback: true })));
async function composerAttachmentFromQueue(attachment, clientTraceId) {
  const { blob, name, type } = await attachmentBlob(attachment, clientTraceId);
  return {
    name: String(name ?? attachment?.name ?? "attachment.bin"),
    type: String(type ?? blob.type ?? attachment?.type ?? "application/octet-stream"),
    size: blob.size,
    dataUrl: await blobDataUrl(blob),
  };
}

const queueComposerReturn = window.AgentHubQueueComposerReturn.create({
  prepare: (id, clientTraceId, clientUserMessageId) =>
    control("deferred-input", { id, action: "composer-prepare", clientTraceId, clientUserMessageId }),
  commit: (id, token, clientTraceId, clientUserMessageId) =>
    control("deferred-input", { id, action: "composer-commit", token, clientTraceId, clientUserMessageId }),
  release: (id, token, clientTraceId, clientUserMessageId) =>
    control("deferred-input", { id, action: "composer-release", token, clientTraceId, clientUserMessageId }),
  readSnapshot: (clientTraceId) => control("snapshot", { clientTraceId }),
  readOutcome: (snapshot, id, clientUserMessageId) => {
    if (snapshotResponseIsStale(snapshot)) return null;
    const current = materializeSnapshot(lastSnapshot, snapshot);
    const receipt = (current?.messageReceipts ?? []).find(value => value.id === id
      && (!clientUserMessageId || value.clientUserMessageId === clientUserMessageId));
    const projection = queueHistoryReceiptProjection(receipt);
    if (projection.providerAccepted) return "sent";
    if (receipt?.cancelled === true) return "cancelled";
    if (projection.ownsDeferredQueue || (current?.deferredInputs ?? []).some(item => item.id === id
      && (!clientUserMessageId || item.clientUserMessageId === clientUserMessageId))) return "queued";
    return null;
  },
  bindingTaskId: (binding) => taskId(binding?.provider, binding?.threadId, binding?.streamId),
  materializeAttachment: composerAttachmentFromQueue,
  applyDraft: (...args) => agentHub.applyQueueComposerTransfer(...args),
  draftApplied: ({ taskId, clientTraceId, clientUserMessageId }) => {
    commandTrace.afterPaint("ui-render", "queue-edit-draft-paint", commandTrace.now(), clientTraceId,
      { targetClientUserMessageId: clientUserMessageId }, null,
      () => selectedTaskId === taskId && document.documentElement.dataset.view === "chat");
  },
  committed: ({ id, taskId, clientTraceId, clientUserMessageId }) => {
    const started = commandTrace.now();
    acknowledgedQueueRemovals.add(id);
    if (clientUserMessageId) {
      const messages = outgoingByTask.get(taskId);
      if (messages?.get(clientUserMessageId)?.providerAccepted !== true) {
        messages?.delete(clientUserMessageId);
        optimisticDeferredClientUserMessageIds.delete(clientUserMessageId);
        deferredClientUserMessageIds.delete(clientUserMessageId);
      }
    }
    renderTaskQueue(taskId);
    if (clientUserMessageId) renderTaskMessages(taskId, { preserveScroll: true });
    commandTrace.afterPaint("ui-render", "queue-edit-retired-paint", started, clientTraceId,
      { targetClientUserMessageId: clientUserMessageId }, () => {
        const retained = [...document.querySelectorAll(".queue-item[data-queue-id]")]
          .some(row => row.dataset.queueId === id || row.dataset.queueId === `local:${clientUserMessageId}`);
        return { outcome: retained ? "failed" : "succeeded", metadata: { retained } };
      }, () => selectedTaskId === taskId && document.documentElement.dataset.view === "chat");
  },
  rollbackDraft: (...args) => agentHub.rollbackQueueComposerTransfer(...args),
  applySnapshot,
  notify: message => agentHub.toast(controlAcknowledgementCopy(message,
    "chat.queue.returnedToComposer", "Сообщение возвращено в композер")),
});

agentHub.on("queue:edit", ({ clientTraceId = commandTrace.newId(), ...request }) => runAction(
  () => queueComposerReturn.run({ ...request, clientTraceId }),
));
const queueControlNoticeKeys = new Map([
  ["Сообщение в очереди приостановлено", "chat.queue.pausedQueuedNotice"],
  ["Повторная проверка занятости запущена", "chat.queue.recheckStarted"],
  ["Сообщение поставлено в очередь", "chat.queue.addedNotice"],
]);
for (const [event, action, key, fallback] of [
  ["queue:pause", "pause", "chat.queue.pausedNotice", "Сообщение приостановлено"],
  ["queue:resume", "resume", "chat.queue.resumedNotice", "Очередь возобновлена"],
  ["queue:retry", "retry", "chat.queue.retryScheduled", "Повтор сообщения запланирован"],
]) {
  agentHub.on(event, ({ id, taskId: taskIdValue, clientTraceId = commandTrace.newId() }) => runAction(() => runQueueAction(
    id,
    taskIdValue,
    clientTraceId,
    async () => {
      const result = await control("deferred-input", { id, action, clientTraceId });
      const noticeKey = queueControlNoticeKeys.get(result?.message);
      agentHub.toast(noticeKey ? clientCopy(noticeKey, result.message)
        : controlAcknowledgementCopy(result?.message, key, fallback));
      return result;
    },
  )));
}
agentHub.on("queue:move", ({ id, direction, taskId: taskIdValue, clientTraceId = commandTrace.newId() }) => runAction(() => runQueueAction(
  id,
  taskIdValue,
  clientTraceId,
  () => control("deferred-input", { id, action: "move", direction, clientTraceId }),
)));
function downloadBlob(blob, name) {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = String(name || "attachment");
  link.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
}

async function saveBlob(blob, name) {
  if (window.AgentHubAndroid?.saveDataUrl) {
    window.AgentHubAndroid.saveDataUrl(String(name || "attachment"), await blobDataUrl(blob));
    return;
  }
  downloadBlob(blob, name);
}

function localAttachmentUrl(id) {
  return id && localWorkspaceFilesAvailable && !vscode && !telegramInitData && !window.AgentHubAndroid
    ? `/api/message-attachment/${encodeURIComponent(id)}` : "";
}

function previewHeaders(url, traceId) {
  return sameOriginResource(url) ? { ...authorizationHeaders(), "X-Agent-Hub-Trace-Id": traceId } : {};
}

async function attachmentBlob(attachment, clientTraceId, { signal, previewLimit, inlineImage } = {}) {
  const readBody = response => previewLimit
    ? commandTrace.measure("ui-control", "attachment-viewer-body",
      () => window.AgentHubDocumentPreview.boundedBlob(response, previewLimit), clientTraceId)
    : inlineImage ? commandTrace.measure("ui-control", "inline-image-body", () => response.blob(), clientTraceId,
      blob => ({ metadata: { decodedBodyBytes: blob.size } })) : response.blob();
  const id = String(attachment?.id ?? "").trim();
  const directDataUrl = String(attachment?.dataUrl ?? "").trim();
  if (directDataUrl) {
    const response = await fetch(directDataUrl, { signal });
    return { blob: await readBody(response), name: attachment?.name, type: attachment?.type };
  }
  const webviewPreview = Boolean(previewLimit && vscode && id);
  const localPreview = previewLimit && !String(attachment?.url ?? "").trim() ? localAttachmentUrl(id) : "";
  const access = !localPreview && !webviewPreview && id && !String(attachment?.url ?? "").trim()
    ? await control("open-attachment", { id, clientTraceId }, { signal })
    : attachment;
  const url = webviewPreview
    ? `/api/attachment-preview?${new URLSearchParams({ id, maxBytes: previewLimit })}`
    : localPreview || attachmentAccessUrl(access);
  if (!url || /id=$/u.test(url)) throw new Error(clientCopy("files.client.attachmentUnavailable", "Файл вложения недоступен"));
  await localSessionReady;
  const response = await hubFetch(url, {
    headers: webviewPreview ? {} : previewLimit || inlineImage ? previewHeaders(url, clientTraceId) : authorizationHeaders(),
    cache: "no-store",
    signal,
  }, true, clientTraceId);
  if (!response.ok) {
    throw Object.assign(new Error(`Файл вложения недоступен: HTTP ${response.status}`), {
      statusCode: response.status,
    });
  }
  return {
    blob: await readBody(response),
    name: access?.name ?? attachment?.name,
    type: access?.type ?? attachment?.type,
  };
}

function attachmentAccessUrl(access) {
  return String(access?.url ?? "").trim()
    || `/api/attachment/view?id=${encodeURIComponent(String(access?.id ?? ""))}`;
}

async function attachmentThumbnailUrl(attachment, clientTraceId) {
  const direct = window.AgentHubResourceInteractions.attachmentPreviewSource(attachment, Boolean(vscode));
  if (direct) return direct;
  const id = String(attachment?.id ?? "").trim();
  if (!id) throw new Error(clientCopy("files.client.thumbnailUnavailable", "Миниатюра вложения недоступна"));
  if (unavailableAttachmentThumbnailIds.has(id)) {
    const error = new Error(clientCopy("files.client.thumbnailUnavailable", "Миниатюра вложения недоступна"));
    error.attachmentUnavailable = true;
    throw error;
  }
  if (attachmentThumbnailUrls.has(id)) return attachmentThumbnailUrls.get(id);
  if (attachmentThumbnailLoads.has(id)) return attachmentThumbnailLoads.get(id);
  const operation = (async () => {
    const transport = window.__agentHubDirectTransport;
    if (vscode && (typeof transport?.ready === "function" ? !transport.ready() : !await transport?.available?.())) {
      transport?.warmup?.();
      const access = await bridgeCall("resolve-attachment", { id });
      if (!access?.url) throw new Error(clientCopy("files.client.previewMissing", "Ресурс превью не получен"));
      return access.url;
    }
    const access = await control("open-attachment", { id, preview: true, clientTraceId });
    const url = attachmentAccessUrl(access);
    if (!url || /id=$/u.test(url)) throw new Error(clientCopy("files.client.thumbnailUnavailable", "Миниатюра вложения недоступна"));
    await localSessionReady;
    const response = await hubFetch(url, {
      headers: previewHeaders(url, clientTraceId),
      cache: "no-store",
    }, true, clientTraceId);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`Миниатюра вложения недоступна: HTTP ${response.status}`), {
        statusCode: response.status,
      });
    }
    const blob = await commandTrace.measure("ui-control", "chat-thumbnail-body", () => response.blob(), clientTraceId,
      body => ({ metadata: { decodedBodyBytes: body.size } }));
    if (!String(blob.type).toLowerCase().startsWith("image/")) {
      throw new Error(clientCopy("files.client.badThumbnail", "Сервер вернул некорректную миниатюру"));
    }
    const objectUrl = URL.createObjectURL(blob);
    cacheAttachmentThumbnail(id, objectUrl);
    return objectUrl;
  })();
  attachmentThumbnailLoads.set(id, operation);
  try {
    return await operation;
  } finally {
    attachmentThumbnailLoads.delete(id);
  }
}

async function loadQueuedAttachmentThumbnail(entry, { id, commandId, record }) {
  const { signal } = entry.controller;
  const hasView = () => {
    for (const isCurrent of entry.viewers) if (isCurrent()) return true;
    return false;
  };
  const wait = delay => signal.aborted ? Promise.resolve() : new Promise(resolve => {
    const finish = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = window.setTimeout(finish, delay);
    signal.addEventListener("abort", finish, { once: true });
  });
  const phase = async (name, operation) => {
    const started = performance.now();
    try {
      signal.throwIfAborted();
      const value = await operation();
      signal.throwIfAborted();
      if (name === "headers" && !value.ok) {
        void value.body?.cancel().catch(() => {});
        const error = new Error();
        error.statusCode = value.status;
        const retryAfter = value.headers.get("Retry-After");
        if (retryAfter) {
          error.retryAfterMs = /^\d+$/u.test(retryAfter) ? Number(retryAfter) * 1_000 : Date.parse(retryAfter) - Date.now();
        }
        throw error;
      }
      record(name, performance.now() - started, "succeeded",
        name === "headers" ? { statusCode: value.status } : {});
      return value;
    } catch (error) {
      record(name, performance.now() - started, "failed", {
        failureKind: error?.name === "TimeoutError" ? "timeout"
          : signal.aborted ? "aborted" : "error",
        ...(Number.isInteger(error?.statusCode) ? { statusCode: error.statusCode } : {}),
      });
      throw error;
    }
  };
  const remote = entry.remote;
  const readPending = async (resultId) => {
    if (resultId !== remote.commandId) throw new Error("Unexpected preview access result ID");
    remote.pendingId = resultId;
    while (hasView()) {
      const payload = await phase("access-result", async () => {
        const response = await readRemoteResultResponse(resultId, { signal }, commandId);
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw httpControlError(response.status);
        }
        const result = await response.json().catch(error => { throw markConnectionFailure(error); });
        if (result?.id !== resultId || result.ok === false) throw new Error("Unexpected preview access result");
        return result;
      });
      if (!payload.pending) return payload.result;
      await wait(REMOTE_RESULT_FALLBACK_POLL_MS);
    }
    return null;
  };
  for (let retryDelayMs = 500; ; retryDelayMs = Math.min(30_000, retryDelayMs * 2)) {
    let objectUrl;
    try {
      if (!remote.url) {
        const viaBridge = !remote.commandId && vscode && window.__agentHubDirectTransport?.ready?.() !== true;
        const access = await phase("access", async () => {
          const params = { id, clientTraceId: commandId };
          // The VS Code open action opens the original file. Preview access
          // over its bridge must use the existing read-only resolver.
          if (viaBridge) return bridgeCall("resolve-attachment", params);
          if (!remote.commandId) remote.commandId = crypto.randomUUID();
          if (remote.pendingId) return readPending(remote.pendingId);
          return httpControl("open-attachment", { ...params, preview: true }, undefined, {
            previewAccess: { commandId: remote.commandId, readPending },
          });
        });
        if (!access && !hasView()) return null;
        const resolved = viaBridge ? access?.url : attachmentAccessUrl(access);
        if (!resolved || /id=$/u.test(resolved)) throw new Error();
        remote.url = resolved;
        if (!viaBridge && !access?.url && Number.isSafeInteger(access?.expiresAt) && access.expiresAt > 0) {
          remote.expiresAt = access.expiresAt;
        }
      }
      const url = remote.url;
      if (sameOriginResource(url) && !/^(?:blob|data):/iu.test(url)) {
        await phase("session", () => localSessionReady);
        const response = await phase("headers", () => hubFetch(url, {
          headers: authorizationHeaders(), cache: "no-store", signal,
        }, true, commandId));
        const timings = response.headers.get("Server-Timing") || "";
        for (const match of timings.matchAll(/(?:^|,)\s*(thumbnail-queue|thumbnail-generation);dur=(\d+(?:\.\d+)?)(?=\s*(?:,|$))/gu)) {
          record(match[1] === "thumbnail-queue" ? "generate-wait" : "generate", Number(match[2]), "succeeded");
        }
        const blob = await phase("body", async () => {
          const body = await response.blob().catch(error => { throw markConnectionFailure(error); });
          if (!body.type.toLowerCase().startsWith("image/")) throw new Error();
          return body;
        });
        objectUrl = URL.createObjectURL(blob);
      }
      const image = await phase("decode", async () => {
        const image = new Image();
        const retire = () => image.removeAttribute("src");
        signal.addEventListener("abort", retire, { once: true });
        image.src = objectUrl ?? url;
        try {
          await image.decode();
          return image;
        } finally {
          signal.removeEventListener("abort", retire);
        }
      });
      entry.objectUrl = objectUrl;
      return { source: objectUrl ?? url, image };
    } catch (error) {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (signal.aborted) return { source: "", failureKind: "aborted" };
      if (error?.statusCode === 404 && remote.expiresAt <= Date.now() && !remote.renewed) {
        // Only a previously issued, now expired view grants a new access load.
        // The original attachment identity remains the input of that load.
        if (!hasView()) return null;
        Object.assign(remote, { url: "", expiresAt: Infinity, pendingId: "", commandId: "", renewed: true });
        record("renew", 0, "succeeded");
        continue;
      }
      if (!isConnectionFailure(error) && ![408, 429, 500, 502, 503, 504].includes(error?.statusCode)) {
        return { source: "", failureKind: error?.name === "TimeoutError" ? "timeout" : "error" };
      }
      if (!hasView()) return null;
      const delay = Math.max(retryDelayMs, Math.min(2_147_483_647, error.retryAfterMs || 0));
      await wait(delay);
      if (signal.aborted || !hasView()) return null;
      record("retry", Math.min(delay, 86_400_000), "succeeded");
    }
  }
}

function releaseRetiredQueueThumbnailUrl(entry) {
  if (entry.retired && !entry.mounts && entry.objectUrl) {
    URL.revokeObjectURL(entry.objectUrl);
    entry.objectUrl = null;
  }
}

function trimQueuedAttachmentThumbnails() {
  // A suspended remote entry still owns its admission ID. Only disposable
  // results and suspensions without issued access belong to the image cache.
  const disposable = entry => entry.result || (entry.suspended && !entry.remote.commandId);
  let count = 0;
  for (const entry of queuedAttachmentThumbnails.values()) if (disposable(entry)) count += 1;
  for (const [key, entry] of queuedAttachmentThumbnails) {
    if (count <= MAX_CACHED_ATTACHMENT_THUMBNAILS) return;
    if (!disposable(entry) || entry.viewers.size) continue;
    queuedAttachmentThumbnails.delete(key);
    count -= 1;
    entry.retired = true;
    releaseRetiredQueueThumbnailUrl(entry);
  }
}

agentHub.on("attachment:queue-thumbnail", (detail) => void (async () => {
  const { attachment, attachmentIndex, source, queue, observedAfterMs, isCurrent, render } = detail;
  const commandId = boundedTraceIdentifier(queue.commandId);
  const id = String(attachment?.id ?? "").trim();
  const key = JSON.stringify([queue.taskId, queue.commandId || queue.itemId, attachmentIndex, id]);
  let entry = queuedAttachmentThumbnails.get(key);
  if (entry && entry.source !== source) {
    if (!entry.result) entry.controller.abort();
    entry.superseded = true;
    entry.retired = true;
    releaseRetiredQueueThumbnailUrl(entry);
    queuedAttachmentThumbnails.delete(key);
    entry = null;
  }
  if (!entry) {
    const operationSpanId = commandTrace.newId();
    const record = (phase, duration, outcome, metadata = {}) => {
      if (!commandId) return;
      commandTrace.record(phase === "render" || phase === "decode" || phase === "observe" ? "ui-render" : "ui-control",
        `queue-thumbnail-${phase}`, duration, commandId, {
          attachmentIndex, operationSpanId, trigger: phase === "retry" ? "retry" : "visible", ...metadata,
        }, Date.now(), outcome);
    };
    const started = performance.now();
    entry = { source, controller: new AbortController(), record, started, viewers: new Set(), mounts: 0,
      remote: { url: source, expiresAt: Infinity } };
    queuedAttachmentThumbnails.set(key, entry);
    const queueAgeMs = Date.now() - Date.parse(String(queue.createdAt ?? ""));
    record("observe", observedAfterMs, "succeeded",
      queueAgeMs >= 0 && queueAgeMs <= 86_400_000 ? { queueAgeMs } : {});
  }
  entry.viewers.add(isCurrent);
  if (!entry.promise || entry.suspended) {
    entry.suspended = false;
    entry.promise = loadQueuedAttachmentThumbnail(entry, { id, commandId, record: entry.record }).then((result) => {
      entry.result = result;
      entry.suspended = !result;
      releaseRetiredQueueThumbnailUrl(entry);
      return result;
    });
  }
  try {
    const result = await entry.promise;
    if (!result || entry.superseded) return;
    const retainUrl = entry.objectUrl ? () => {
      entry.mounts += 1;
      return () => {
        entry.mounts -= 1;
        releaseRetiredQueueThumbnailUrl(entry);
      };
    } : null;
    const afterImageLoad = (isImageCurrent) => {
      if (!commandId || entry.painted || entry.paintPending) return;
      entry.paintPending = true;
      if (!commandTrace.afterPaint("ui-render", "queue-thumbnail-paint", entry.started, commandId,
        { attachmentIndex, trigger: "visible" }, null, isImageCurrent, outcome => {
          entry.paintPending = false;
          entry.painted = outcome === "succeeded";
        })) entry.paintPending = false;
    };
    if (!render(result, retainUrl, afterImageLoad) || entry.rendered) return;
    entry.rendered = true;
    entry.record("render", performance.now() - entry.started, result.source ? "succeeded" : "failed",
      result.source ? {} : { failureKind: result.failureKind });
  } finally {
    entry.viewers.delete(isCurrent);
    trimQueuedAttachmentThumbnails();
  }
})());

function blobDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(clientCopy("files.client.attachmentReadFailed", "Не удалось прочитать файл вложения")));
    reader.readAsDataURL(blob);
  });
}

let attachmentViewerResource = null;

function attachmentViewerAuthority(generation, index) {
  const authority = agentHub.attachmentViewerLoadAuthority?.({ generation, index });
  return authority?.owned ? authority : null;
}

function disposeAttachmentViewerResource({ generation = null, index = null, resource = null } = {}) {
  const current = attachmentViewerResource;
  if (!current
    || (generation != null && current.generation !== generation)
    || (index != null && current.index !== index)
    || (resource && current !== resource)) return false;
  attachmentViewerResource = null;
  window.clearTimeout(current.timer);
  current.disposed = true;
  current.controller.abort();
  if (current.objectUrl) URL.revokeObjectURL(current.objectUrl);
  return true;
}

function beginAttachmentViewerLoad(generation, index) {
  let authority = attachmentViewerAuthority(generation, index);
  if (!authority) return null;
  const existing = attachmentViewerResource;
  if (existing) {
    if (existing.generation !== generation || existing.index !== index) return null;
    disposeAttachmentViewerResource({ generation, index, resource: existing });
    authority = attachmentViewerAuthority(generation, index);
    if (!authority) return null;
  }
  const controller = new AbortController();
  const current = {
    generation,
    index,
    clientTraceId: authority.clientTraceId,
    controller,
    timer: null,
    timedOut: false,
    disposed: false,
    objectUrl: "",
  };
  current.timer = window.setTimeout(() => {
    if (attachmentViewerResource !== current || current.disposed) return;
    current.timedOut = true;
    controller.abort();
  }, Math.max(1, authority.remainingMs));
  attachmentViewerResource = current;
  return current;
}

function ownsAttachmentViewerResource(resource) {
  return Boolean(
    resource
    && attachmentViewerResource === resource
    && !resource.disposed
    && attachmentViewerAuthority(resource.generation, resource.index),
  );
}

document.addEventListener("agenthub:attachment-viewer-dispose", (event) => {
  const generation = Number(event.detail?.generation);
  const index = Number(event.detail?.index);
  disposeAttachmentViewerResource({
    generation: Number.isSafeInteger(generation) ? generation : null,
    index: Number.isSafeInteger(index) ? index : null,
  });
});

function sameOriginResource(value) {
  try {
    return new URL(String(value), window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

async function loadAttachmentImage(attachment, index, generation) {
  const viewerResource = beginAttachmentViewerLoad(generation, index);
  if (!viewerResource) return false;
  const clientTraceId = viewerResource.clientTraceId || commandTrace.currentId() || commandTrace.newId();
  try {
    const directDataUrl = String(attachment?.dataUrl ?? "").trim();
    const directResourceUrl = String(attachment?.url ?? "").trim();
    const id = String(attachment?.id ?? "").trim();
    const sameOriginAttachment = localAttachmentUrl(id);
    const localPreview = !directDataUrl && (!directResourceUrl || directResourceUrl === sameOriginAttachment)
      ? sameOriginAttachment : "";
    const access = directDataUrl || directResourceUrl || localPreview
      ? localPreview ? { ...attachment, url: localPreview } : attachment
      : vscode && id
        ? await bridgeCall("resolve-attachment", { id })
        : id
          ? await control("open-attachment", { id, clientTraceId })
          : null;
    if (!ownsAttachmentViewerResource(viewerResource)) return false;
    const resourceUrl = directDataUrl || String(access?.url ?? directResourceUrl).trim();
    const authenticatedFetch = Boolean(telegramInitData || localPreview || attachment?.workspaceImagePreview)
      && (!resourceUrl || sameOriginResource(resourceUrl));
    if (!resourceUrl && !String(access?.id ?? "").trim()) {
      throw new Error(clientCopy("files.client.imageUnavailable", "Файл изображения недоступен"));
    }
    await localSessionReady;
    if (!ownsAttachmentViewerResource(viewerResource)) return false;
    if (!authenticatedFetch) {
      window.clearTimeout(viewerResource.timer);
      viewerResource.timer = null;
      const shown = agentHub.showAttachmentViewer({
        dataUrl: resourceUrl,
        name: access?.name ?? attachment?.name,
        index,
        generation,
      });
      if (!shown) disposeAttachmentViewerResource({ generation, index, resource: viewerResource });
      return shown;
    }
    const response = await commandTrace.http("attachment-viewer-headers",
      () => hubFetch(resourceUrl || attachmentAccessUrl(access), {
        headers: previewHeaders(resourceUrl || attachmentAccessUrl(access), clientTraceId),
        cache: localPreview ? "default" : "no-store",
        signal: viewerResource.controller.signal,
      }), clientTraceId);
    if (!ownsAttachmentViewerResource(viewerResource)) return false;
    if (!response.ok) throw new Error(`Файл изображения недоступен: HTTP ${response.status}`);
    const blob = await commandTrace.measure("ui-control", "attachment-viewer-body",
      () => response.blob(), clientTraceId);
    if (!ownsAttachmentViewerResource(viewerResource)) return false;
    if (!String(blob.type).toLowerCase().startsWith("image/")) {
      throw new Error(clientCopy("files.client.notImage", "Сервер вернул не изображение"));
    }
    window.clearTimeout(viewerResource.timer);
    viewerResource.timer = null;
    viewerResource.objectUrl = URL.createObjectURL(blob);
    const shown = agentHub.showAttachmentViewer({
      dataUrl: viewerResource.objectUrl,
      name: access?.name ?? attachment?.name,
      index,
      generation,
      transient: true,
    });
    if (!shown) disposeAttachmentViewerResource({ generation, index, resource: viewerResource });
    return shown;
  } catch (error) {
    if (!ownsAttachmentViewerResource(viewerResource)) return false;
    const message = viewerResource?.timedOut
      ? "Изображение не загрузилось вовремя"
      : attachment?.workspaceImagePreview
        ? "Не удалось открыть изображение: файл недоступен или формат не поддерживается"
        : hubErrorMessage(error);
    agentHub.failAttachmentViewer({
      message,
      index,
      generation,
      failureKind: viewerResource.timedOut ? "timeout" : "error",
    });
    disposeAttachmentViewerResource({ generation, index, resource: viewerResource });
    throw error;
  }
}

function workspaceImageUrl(localPath) {
  return `/api/workspace-file?path=${encodeURIComponent(localPath)}&preview=image`;
}

agentHub.on("resource:inline-image", async ({ localPath, render, commandId }) => {
  let source = null;
  try {
    await localSessionReady;
    if (!vscode || await window.__agentHubDirectTransport?.available()) {
      // Opening the viewer must revalidate access independently of this preview.
      const { blob } = await attachmentBlob({ url: workspaceImageUrl(localPath) }, commandId, { inlineImage: true });
      if (blob.type.startsWith("image/")) source = blob;
    }
  } catch {
    // The original link remains available. An explicit open reports viewer errors.
  }
  render(source);
});

agentHub.on("resource:image-preview", ({ localPath, name, generation }) => void (async () => {
  const index = 0;
  try {
    await localSessionReady;
    if (!attachmentViewerAuthority(generation, index)) return;
    const url = workspaceImageUrl(localPath);
    if (vscode ? await window.__agentHubDirectTransport?.available() : localWorkspaceFilesAvailable) {
      await loadAttachmentImage({ url, name, workspaceImagePreview: true }, index, generation);
      return;
    }
    if (!vscode) {
      agentHub.showAttachmentViewer({ dataUrl: url, name, generation, index });
      return;
    }
    agentHub.failAttachmentViewer({
      generation, index, message: clientCopy("files.client.previewRequiresLocal", "Для предпросмотра файла нужно локальное подключение к Hub"),
    });
  } catch {
    agentHub.failAttachmentViewer({ generation, index, message: clientCopy("files.client.imageUnavailable", "Файл изображения недоступен") });
  }
})());

async function loadAttachmentDocument({ attachment, localPath, location, format, resource, name, interaction, onUnsupported }) {
  const preview = window.AgentHubDocumentPreview;
  const file = { resource, openOriginal: Boolean(localPath || (vscode && attachment?.id)) };
  const generation = agentHub.openAttachmentViewer({ name, interaction, file, deferUntilDocument: !format });
  const index = 0;
  const attempt = beginAttachmentViewerLoad(generation, index);
  if (!attempt) return;
  const signal = attempt.controller.signal;
  const limit = preview.maxBytes(format);
  const traceId = attempt.clientTraceId;
  const useOriginalAction = (result) => {
    if (!ownsAttachmentViewerResource(attempt)) return;
    agentHub.closeAttachmentViewer();
    return onUnsupported?.(result);
  };
  try {
    let result;
    if (localPath) {
      await localSessionReady;
      if (vscode && !await window.__agentHubDirectTransport?.available()) {
        if (!format) return useOriginalAction();
        throw new Error(clientCopy("files.client.previewRequiresLocal", "Для предпросмотра файла нужно локальное подключение к Hub"));
      }
      if (!ownsAttachmentViewerResource(attempt)) return;
      const response = await hubFetch(`/api/workspace-file?path=${encodeURIComponent(localPath)}&preview=document`, {
        headers: { ...authorizationHeaders(), "X-Agent-Hub-Trace-Id": traceId }, cache: "no-store", signal,
      }, true, traceId);
      if (!response.ok) {
        if (!format && [404, 413, 415].includes(response.status)) return useOriginalAction();
        throw new Error(clientCopy("files.client.previewHttp", `Файл недоступен для предпросмотра: HTTP ${response.status}`, { status: String(response.status) }));
      }
      result = { blob: await commandTrace.measure("ui-control", "attachment-viewer-body",
        () => preview.boundedBlob(response, limit), traceId) };
    } else {
      result = await attachmentBlob(attachment, traceId, { signal, previewLimit: limit });
    }
    if (!ownsAttachmentViewerResource(attempt)) return;
    const rendered = await commandTrace.measure("ui-render", "attachment-viewer-source",
      () => preview.content(result.blob, format, location), traceId);
    if (!ownsAttachmentViewerResource(attempt)) return;
    if (!rendered) return useOriginalAction(result);
    window.clearTimeout(attempt.timer);
    attempt.timer = null;
    if (rendered.pdf) {
      attempt.objectUrl = URL.createObjectURL(rendered.pdf);
      rendered.pdfUrl = attempt.objectUrl;
    }
    if (!agentHub.showAttachmentViewerDocument({ content: rendered, generation, index })) {
      disposeAttachmentViewerResource({ generation, index, resource: attempt });
    }
  } catch (error) {
    if (!ownsAttachmentViewerResource(attempt)) return;
    if (!format && [413, 415].includes(error.statusCode)) return useOriginalAction();
    agentHub.failAttachmentViewer({ generation, index, message: hubErrorMessage(error) });
  }
}

async function openOriginalAttachment(attachment, loaded) {
  const id = String(attachment?.id ?? "").trim();
  if (vscode && id) {
    await bridgeCall("open-attachment", { id });
    return;
  }
  const result = loaded ?? await attachmentBlob(attachment);
  await saveBlob(result.blob, result.name);
}

agentHub.on("attachment:open", ({ attachment, gallery = [], index = 0, interaction, localPath, location, resource, name, onUnsupported }) => runAction(async () => {
  const preview = window.AgentHubDocumentPreview;
  if (localPath) {
    const format = preview.kind({ name });
    await loadAttachmentDocument({ localPath, location, format, resource, name, interaction, onUnsupported });
    return;
  }
  const image = String(attachment?.type ?? "").toLowerCase().startsWith("image/") || attachment?.isImage;
  if (image) {
    const viewerGallery = window.AgentHubResourceInteractions.viewerGallery(
      gallery.length ? gallery : [attachment],
      true,
    );
    const viewerAttachment = viewerGallery[index] ?? viewerGallery[0] ?? attachment;
    const generation = agentHub.openAttachmentViewer({
      gallery: viewerGallery,
      index,
      dataUrl: viewerAttachment?.dataUrl,
      name: viewerAttachment?.name,
      interaction,
    });
    if (!viewerAttachment?.dataUrl) await loadAttachmentImage(viewerAttachment, index, generation);
    return;
  }
  if (preview.canPreview(attachment)) {
    await loadAttachmentDocument({
      attachment, format: preview.kind(attachment), resource: { kind: "attachment", attachment },
      name: attachment.name || "Вложение", interaction,
      onUnsupported: (loaded) => openOriginalAttachment(attachment, loaded),
    });
    return;
  }
  agentHub.cancelPendingAttachmentViewer();
  await openOriginalAttachment(attachment);
}));

agentHub.on("attachment:open-original", ({ resource }) => runAction(async () => {
  const id = String(resource?.attachment?.id ?? "").trim();
  if (vscode && id) await bridgeCall("open-attachment", { id });
}));

agentHub.on("attachment:thumbnail", ({ attachment, render, fail, commandId }) => void (async () => {
  try {
    const url = await attachmentThumbnailUrl(attachment, commandId);
    if (typeof render === "function") render(url);
  } catch (error) {
    const unavailable = window.AgentHubResourceInteractions.unavailableAttachmentError(error);
    const id = String(attachment?.id ?? "").trim();
    if (unavailable && id) rememberUnavailableAttachmentThumbnail(id);
    if (typeof fail === "function") fail({ missing: unavailable });
    if (!unavailable) console.warn(`Cannot load attachment thumbnail: ${error.message}`);
  }
})());

agentHub.on("attachment:load", ({ attachment, index, generation }) => runAction(
  () => loadAttachmentImage(attachment, index, generation),
));

function resourceReference(resource) {
  if (resource?.kind === "attachment") {
    return String(resource.attachment?.url ?? resource.attachment?.name ?? resource.attachment?.id ?? "");
  }
  return String(resource?.localPath ?? resource?.href ?? "");
}

function resourceFileName(resource) {
  if (resource?.kind === "attachment") return String(resource.attachment?.name ?? "attachment");
  const localPath = window.AgentHubResourceInteractions.workspaceFilePath(resource?.localPath).replaceAll("\\", "/");
  if (localPath) return localPath.split("/").filter(Boolean).at(-1) || "download";
  try {
    const url = new URL(String(resource?.href ?? ""));
    return decodeURIComponent(url.pathname.split("/").filter(Boolean).at(-1) || "download");
  } catch {
    return String(resource?.name ?? "download");
  }
}

async function copyAttachmentResource(attachment) {
  if (vscode && attachment?.id) {
    await bridgeCall("copy-attachment", { id: attachment.id });
    return;
  }
  const { blob } = await attachmentBlob(attachment);
  try {
    if (!window.ClipboardItem || !navigator.clipboard?.write) throw new Error("binary clipboard unavailable");
    await navigator.clipboard.write([new ClipboardItem({
      [blob.type || "application/octet-stream"]: blob,
    })]);
  } catch {
    await navigator.clipboard.writeText(resourceReference({ kind: "attachment", attachment }));
  }
}

async function saveLinkResource(resource) {
  if (vscode) {
    await bridgeCall("save-link", {
      href: resource.href,
      localPath: resource.localPath,
      name: resource.name,
    });
    return;
  }
  if (String(resource?.localPath ?? "").trim()) {
    if (!await hasLocalWorkspaceFileAccess()) {
      // The native port selects how to save the bytes. The ticket endpoint
      // decides whether the WebView's HttpOnly session can access them.
      const androidSaveAvailable = typeof window.AgentHubAndroid?.saveDataUrl === "function";
      if (!androidSaveAvailable && !remoteWorkspaceFileBridgeAvailable()) {
        throw new Error(clientCopy("files.client.pairForDownload", "Чтобы скачать файл с компьютера Agent Hub, сначала сопряги это устройство"));
      }
      const ticket = await requestWorkspaceFileTransfer(resource.localPath);
      const name = ticket.name || resourceFileName(resource);
      if (androidSaveAvailable) {
        await saveAndroidWorkspaceFile(ticket, name);
        return;
      }
      startBrowserDownload(ticket.downloadPath, name);
      agentHub.toast(clientCopy("files.client.downloadStarted", "Скачивание файла началось"));
      return;
    }
    await localSessionReady;
    const response = await hubFetch(
      `/api/workspace-file?path=${encodeURIComponent(resource.localPath)}`,
      { headers: authorizationHeaders(), cache: "no-store" },
    );
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(String(payload.error ?? clientCopy("files.client.saveHttp", `Не удалось сохранить файл: HTTP ${response.status}`, { status: String(response.status) })));
    }
    await saveBlob(await response.blob(), resourceFileName(resource));
    return;
  }
  const target = new URL(String(resource.href ?? ""), window.location.href);
  const sameOrigin = target.origin === window.location.origin;
  const response = await hubFetch(target.href, {
    headers: sameOrigin ? authorizationHeaders() : {},
    cache: "no-store",
  });
  if (!response.ok) throw new Error(clientCopy("files.client.saveLinkHttp", `Не удалось сохранить ссылку: HTTP ${response.status}`, { status: String(response.status) }));
  await saveBlob(await response.blob(), resourceFileName(resource));
}

async function revealWorkspaceFileOnServer(target) {
  await localSessionReady;
  const response = await hubFetch("/api/workspace-file/reveal", {
    method: "POST",
    headers: { ...authorizationHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ path: target }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) {
    const error = new Error(String(payload.error ?? clientCopy("files.client.openHttp", `Не удалось показать файл: HTTP ${response.status}`, { status: String(response.status) })));
    error.code = String(payload.code ?? "");
    error.status = response.status;
    throw error;
  }
}

agentHub.on("resource:open", ({ resource }) => runAction(async () => {
  if (vscode) {
    await bridgeCall("open-link", { href: resource.localPath || resource.href });
    return;
  }
  window.open(String(resource.href ?? ""), "_blank", "noopener,noreferrer");
}));

agentHub.on("resource:open-editor", ({ resource }) => runAction(async () => {
  const target = String(resource?.localPath ?? "").trim();
  if (!target) throw new Error(clientCopy("vscode.pathMissing", "Локальный путь не указан"));
  if (vscode) await bridgeCall("open-link", { href: target });
  else window.open(window.AgentHubResourceInteractions.vscodeFileHref(target), "_blank", "noopener,noreferrer");
}));

agentHub.on("resource:reveal", ({ resource }) => runAction(async () => {
  const target = String(resource?.localPath ?? "").trim();
  await window.AgentHubResourceInteractions.revealWorkspaceFileResource({
    target,
    vscode: Boolean(vscode),
    localWorkspaceFilesAvailable,
    remoteWorkspaceFileBridgeAvailable: remoteWorkspaceFileBridgeAvailable(),
    bridgeCall,
    revealOnServer: revealWorkspaceFileOnServer,
    launchWorkspaceFileBridge,
  });
}));

agentHub.on("resource:copy", ({ resource }) => runAction(async () => {
  if (resource?.kind === "attachment") await copyAttachmentResource(resource.attachment);
  else if (vscode) await bridgeCall("copy-link", { href: resource.localPath || resource.href });
  else await navigator.clipboard.writeText(resourceReference(resource));
  agentHub.toast(clientCopy("files.client.copied", "Скопировано в буфер обмена"));
}));

agentHub.on("resource:copy-path", ({ resource }) => runAction(async () => {
  await navigator.clipboard.writeText(String(resource?.localPath ?? ""));
  agentHub.toast(clientCopy("files.client.pathCopied", "Путь скопирован в буфер обмена"));
}));

function copyClipboardText({ text, successMessage }) {
  return runAction(async () => {
    const value = String(text ?? "");
    if (vscode) await bridgeCall("copy-text", { text: value });
    else await navigator.clipboard.writeText(value);
    agentHub.toast(String(successMessage ?? "").trim() || clientCopy("files.client.copied", "Скопировано в буфер обмена"));
  });
}
agentHub.on("clipboard:write", copyClipboardText);

agentHub.on("resource:copy-object", ({ resource }) => runAction(async () => {
  const localPath = String(resource?.localPath ?? "").trim();
  if (!localPath) throw new Error(clientCopy("vscode.pathMissing", "Локальный путь не указан"));
  if (vscode) await bridgeCall("copy-link-object", { href: localPath });
  else if (!await hasLocalWorkspaceFileAccess()) {
    if (!remoteWorkspaceFileBridgeAvailable()) {
      throw new Error(clientCopy("files.client.bridgeRequired", "Для удалённого браузера сопряги устройство и установи Windows File Bridge"));
    }
    await launchWorkspaceFileBridge("copy", localPath);
    return;
  }
  else {
    const response = await hubFetch("/api/workspace-file/copy", {
      method: "POST",
      headers: { ...authorizationHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ path: localPath }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.ok === false) {
      throw new Error(String(payload.error ?? clientCopy("files.client.copyHttp", `Не удалось скопировать файл: HTTP ${response.status}`, { status: String(response.status) })));
    }
  }
  agentHub.toast(clientCopy("files.client.fileCopied", "Файл скопирован в буфер обмена"));
}));

window.AgentHubFileTransferOwner?.configure(async (action, body) => {
  await localSessionReady;
  const response = await hubFetch(`/api/file-transfer/owner/${action}`, {
    method: "POST",
    cache: "no-store",
    headers: {
      ...authorizationHeaders(),
      "Content-Type": "application/json",
      "X-Agent-Hub-Transfer-CSRF": "1",
    },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) {
    throw Object.assign(new Error(String(payload.error ?? "Не удалось получить статус")), {
      code: String(payload.code ?? ""), status: response.status,
    });
  }
  return payload;
});

agentHub.on("resource:external-share", ({ resource, trigger }) => {
  const target = window.AgentHubResourceInteractions.workspaceFilePath(resource?.localPath);
  void window.AgentHubFileTransferOwner?.open({
    path: target,
    trigger,
  });
});

agentHub.on("resource:save", ({ resource }) => runAction(async () => {
  if (resource?.kind === "attachment") {
    if (vscode && resource.attachment?.id) {
      await bridgeCall("save-attachment", { id: resource.attachment.id, name: resource.attachment.name });
    } else {
      const result = await attachmentBlob(resource.attachment);
      await saveBlob(result.blob, result.name);
    }
  } else await saveLinkResource(resource);
}));
agentHub.on("hub:restart", () => runAction(async () => {
  const result = await control("restart-server");
  if (result?.snapshot) applySnapshot(result.snapshot);
  else applySnapshot(await control("snapshot"));
  agentHub.toast(startupRestartCopy(result) ?? clientCopy("server.panel.restartRequested", "Перезапуск Agent Hub запрошен"));
}));
// The browser reads the same-origin observer while the old control process is
// gone. Authenticated control still supplies private errors and serves WebView.
window.__agentHubStartupRuntimeHealth = Object.assign(
  (clientTraceId, signal) => control("runtime-health", { clientTraceId }, { signal }),
  { preferPublic: !vscode },
);
// Recovery commands also work through older Desktop transports that return plain text.
const startupRecoveryCopyKeys = new Map([
  ["Перезапуск остановлен. Для восстановления открой независимую панель Agent Hub.", "connection.recovery"],
  ["Исход перезапуска уточняется", "startup.restartReconciling"],
  ["Перезапуск уже выполняется", "startup.restartInProgress"],
  ["Перезапуск уже запрошен. Hub дождётся завершения активных ходов.", "startup.restartAlreadyWaiting"],
  ["Перезапуск уже запрошен и запущен повторно", "startup.restartResumed"],
  ["Повтор запуска недоступен в этой версии", "startup.retryUnavailable"],
  ["Координатор запуска ещё недоступен", "startup.coordinatorUnavailable"],
  ["Процесс Хаба уже сменился. Обновите состояние запуска.", "startup.processChanged"],
  ["Первичный запуск ещё выполняется. Можно перезапустить Хаб.", "startup.initialRunning"],
  ["Оставшиеся инфраструктурные этапы требуют перезапуска Хаба.", "startup.restartRequired"],
]);
function startupRecoveryCopy(message) {
  const key = startupRecoveryCopyKeys.get(message);
  return key ? clientCopy(key, message) : message;
}
function startupRestartCopy(result) {
  if (result?.accepted !== true) return startupRecoveryCopy(result?.message);
  return result.waiting
    ? clientCopy("startup.restartWaiting", "Перезапуск запрошен. Hub дождётся завершения активных ходов.")
    : clientCopy("startup.restarting", "Agent Hub перезапускается");
}
document.addEventListener("agenthub:startup-recovery", (event) => {
  const { action, startedAtMs } = event.detail ?? {};
  if (!["retry-startup", "restart-server"].includes(action)) return;
  void (async () => {
    let message;
    try {
      const result = await control(action, action === "retry-startup" ? { startedAtMs } : {});
      if (result?.accepted === true && action === "retry-startup") {
        message = clientCopy("startup.retryStarted", "Повтор неудачных этапов запущен");
      } else {
        const copy = action === "restart-server" ? startupRestartCopy(result) : startupRecoveryCopy(result?.message);
        message = copy ?? clientCopy("startup.requestAccepted", "Запрос принят");
      }
    } catch (error) {
      const detail = startupRecoveryCopy(error.message);
      message = clientCopy("startup.recoveryUnconfirmed",
        `Не удалось подтвердить выполнение: ${detail}. Проверьте состояние Хаба перед повтором.`, { detail });
    }
    document.dispatchEvent(new CustomEvent("agenthub:startup-recovery-result", { detail: { message } }));
  })();
});
agentHub.on("server:autostart", ({ enabled }) => runAction(async () => {
  const result = await control("set-autostart", { enabled: enabled === true });
  if (result?.snapshot) applySnapshot(result.snapshot);
  else applySnapshot(await control("snapshot"));
  agentHub.toast(controlAcknowledgementCopy(result?.message, "server.autoStartUpdated", "Автозапуск Agent Hub обновлён"));
}));
async function openCodeOwnerAccess() {
  return lastSnapshot?.ownerAccess ?? await hasLocalWorkspaceFileAccess();
}

if (repositoryGitLocks) {
  const refresh = repositoryGitLocks.querySelector("[data-git-lock-refresh]");
  const status = repositoryGitLocks.querySelector("[data-git-lock-status]");
  const list = repositoryGitLocks.querySelector("[data-git-lock-list]");
  let busy = false;
  const pendingRecoveries = new Map();
  async function loadLocks() {
    const commandId = commandTrace.newId();
    const { locks } = await commandTrace.measure("ui-control", "repository-git-lock-list-read",
      () => control("repository-git-guards", { clientTraceId: commandId }), commandId);
    const renderStarted = commandTrace.now();
    const selections = new Set(locks.map(lock => lock.selection));
    for (const selection of pendingRecoveries.keys()) {
      if (!selections.has(selection)) pendingRecoveries.delete(selection);
    }
    list.replaceChildren(...locks.map(original => {
      const row = document.createElement("div");
      row.className = "server-component repository-git-lock";
      const resource = document.createElement("strong");
      resource.textContent = original.repositoryRoot;
      const identity = document.createElement("small");
      identity.textContent = [original.guardId, original.operationId].filter(Boolean).join(" · ");
      const recover = document.createElement("button");
      recover.type = "button";
      recover.className = "chip-button";
      recover.textContent = clientCopy("ui.actions.restore", "Восстановить");
      recover.addEventListener("click", () => update(async () => {
        const commandId = pendingRecoveries.get(original.selection) ?? commandTrace.newId();
        pendingRecoveries.set(original.selection, commandId);
        const result = await control("recover-git-guard", { original, clientTraceId: commandId });
        if (result?.guardId !== original.guardId
          || !["git-guard-released", "git-guard-recovery-refused"].includes(result.state)) {
          throw new Error(clientCopy("server.gitLockReleaseUnconfirmed", "Снятие выбранной блокировки не подтверждено"));
        }
        pendingRecoveries.delete(original.selection);
        if (result.state === "git-guard-recovery-refused") throw new Error(result.error);
        row.remove();
        return clientCopy("server.gitLockReleased", `Блокировка ${original.guardId} снята`, { id: original.guardId });
      }));
      row.append(resource, identity, recover);
      return row;
    }));
    commandTrace.afterPaint("ui-render", "repository-git-lock-list-paint", renderStarted, commandId,
      { count: locks.length }, null, () => repositoryGitLocks.open);
    return locks.length ? "" : clientCopy("server.gitLocksEmpty", "Блокировок Git нет");
  }
  async function update(operation) {
    if (busy) return;
    busy = true;
    const buttons = [...repositoryGitLocks.querySelectorAll("button")];
    for (const button of buttons) button.disabled = true;
    try { status.textContent = await operation(); }
    catch (error) { status.textContent = error.message; }
    finally {
      for (const button of buttons) button.disabled = false;
      busy = false;
    }
  }
  refresh.addEventListener("click", () => update(loadLocks));
  repositoryGitLocks.addEventListener("toggle", () => {
    if (repositoryGitLocks.open) void update(loadLocks);
  });
}

let openCodeSaved = null;
let openCodeCatalog = null;
let openCodeSavedVersion = 0;
let openCodeCatalogVersion = 0;
let openCodeMutation = null;
const openCodeReads = new Map();

function publishOpenCodeAccounts(status, busy = false) {
  const saved = new Map((openCodeSaved ?? []).map(provider => [provider.id, provider]));
  const providers = (openCodeCatalog ?? []).flatMap(provider => {
    const account = saved.get(provider.id);
    if (account) {
      saved.delete(provider.id);
      return [{ ...provider, ...account, name: provider.name, available: provider.available,
        connected: provider.connected, models: provider.models, saved: true }];
    }
    if (!openCodeSaved && provider.saved) return [provider];
    return provider.available === false ? [] : [{ ...provider, saved: false, connected: false, models: [] }];
  });
  providers.push(...saved.values());
  if (openCodeCatalog) {
    openCodeModels = window.AgentHubStreamTabs.openCodeModelOptions(providers);
    agentHub.setOptions({ modelOptionsByProvider: {
      ...lastSnapshot?.settings?.modelOptionsByProvider, opencode: openCodeModels,
    } });
  }
  agentHub.setOpenCodeProviders(openCodeSaved || openCodeCatalog ? providers : null, status, busy);
}

async function openCodeCredentialTransport(params, clientTraceId) {
  if (!await openCodeOwnerAccess()) throw new Error();
  return controlTransport("opencode-credentials", { ...params, clientTraceId });
}

function readOpenCodeSection(section, { clientTraceId = commandTrace.newId(),
  started = commandTrace.now(), dialog = false, settingsStreamId, manual = false } = {}) {
  const saved = section === "saved";
  const version = saved ? openCodeSavedVersion : openCodeCatalogVersion;
  const isCurrent = () => version === (saved ? openCodeSavedVersion : openCodeCatalogVersion);
  const existing = openCodeReads.get(section);
  const request = existing?.version === version ? existing : { version, clientTraceId };
  if (request === existing) {
    if (clientTraceId !== request.clientTraceId) commandTrace.record("ui-control",
      "opencode-account-read-join", 0, clientTraceId, { section, requestTraceId: request.clientTraceId });
  } else {
    if (saved && !openCodeSaved) publishOpenCodeAccounts(clientCopy("common.loading", "Загрузка…"));
    if (!saved && !openCodeCatalog) agentHub.setOpenCodeCatalogStatus("loading");
    const fetchSection = (action, params = {}) => commandTrace.measure("ui-control", action,
      () => openCodeCredentialTransport({ operation: "list", view: section, ...params }, clientTraceId), clientTraceId);
    const applySection = ({ providers }) => {
      if (!isCurrent()) return false;
      if (saved) {
        openCodeSaved = providers.filter(provider => provider.saved || provider.connected);
        publishOpenCodeAccounts("", Boolean(openCodeMutation));
      } else {
        openCodeCatalog = providers;
        agentHub.setOpenCodeCatalogStatus("ready");
        publishOpenCodeAccounts(undefined, Boolean(openCodeMutation));
      }
      return true;
    };
    const showFailure = () => {
      if (isCurrent()) {
        if (saved) publishOpenCodeAccounts(clientCopy("server.openCode.accountRefreshFailed", "Подключение OpenCode не обновилось"), Boolean(openCodeMutation));
        else agentHub.setOpenCodeCatalogStatus("error");
      }
      return false;
    };
    const preferCached = !saved && !manual && !openCodeCatalog;
    request.promise = fetchSection("opencode-account-" + section, preferCached ? { preferCached } : {})
      .then(result => ({ applied: applySection(result), cached: result.cached === true }))
      .catch(showFailure);
    void request.promise.then(result => {
      if (result?.applied && result.cached && isCurrent()) {
        return fetchSection("opencode-account-catalog-refresh").then(applySection).catch(showFailure);
      }
    }).finally(() => {
      if (openCodeReads.get(section) === request) openCodeReads.delete(section);
    });
    openCodeReads.set(section, request);
  }
  if (dialog || settingsStreamId) void request.promise.then(result => {
    if (!result?.applied) return;
    if (dialog) commandTrace.afterPaint("ui-render", "opencode-account-" + section + "-paint", started,
      clientTraceId, { section }, null, () => isCurrent() && Boolean(document.querySelector("[data-opencode-providers]")?.open));
    if (settingsStreamId) commandTrace.afterPaint("ui-render", "opencode-stream-catalog-paint", started,
      clientTraceId, { section, streamId: settingsStreamId }, null, () => isCurrent()
        && taskIdentity(selectedTaskId)?.streamId === settingsStreamId
        && Boolean(document.querySelector('[data-dialog-settings][open] select[data-dialog-options="model"]:enabled')));
  });
  return request.promise;
}

const openCodeCredentialErrorKeys = new Map([
  ["Завершите активные ходы OpenCode перед заменой ключей", "server.openCode.activeTurnsBeforeKeyChange"],
  ["Введите сумму в USD с точностью до двух знаков или оставьте поле пустым.", "server.openCode.invalidBudgetAmount"],
  ["Выберите день сброса от 1 до 31.", "server.openCode.invalidBudgetResetDay"],
]);

function requestOpenCodeCredentials(params) {
  if (openCodeMutation) return openCodeMutation;
  const clientTraceId = commandTrace.newId();
  const changesKey = params.operation === "save" || params.operation === "remove";
  ++openCodeSavedVersion;
  if (changesKey) ++openCodeCatalogVersion;
  publishOpenCodeAccounts(clientCopy("common.loading", "Загрузка…"), true);
  openCodeMutation = (async () => {
    try {
      const { providers } = await openCodeCredentialTransport({ ...params, view: "saved" }, clientTraceId);
      openCodeSaved = providers.filter(provider => provider.saved || provider.connected);
      if (changesKey) {
        openCodeCatalog = openCodeCatalog?.map(provider => provider.id === params.provider
          ? { ...provider, connected: false, models: [] } : provider) ?? null;
      }
      publishOpenCodeAccounts(params.operation === "remove" ? clientCopy("server.openCode.keyRemoved", "Ключ удалён")
        : params.operation === "set-budget" ? clientCopy("server.openCode.budgetSaved", "Месячный ориентир сохранён")
        : params.operation === "save" ? clientCopy("server.openCode.keySaved", "Ключ сохранён") : "");
    } catch (error) {
      const detail = error?.message;
      const key = openCodeCredentialErrorKeys.get(detail);
      publishOpenCodeAccounts(key ? clientCopy(key, detail)
        : detail || clientCopy("server.openCode.accountRefreshFailed", "Подключение OpenCode не обновилось"));
    }
  })().finally(() => {
    openCodeMutation = null;
    if (changesKey) {
      ++openCodeCatalogVersion;
      void readOpenCodeSection("catalog", { clientTraceId });
    }
  });
  return openCodeMutation;
}
agentHub.bindOpenCodeCredentialHandler(requestOpenCodeCredentials);
agentHub.on("opencode:install", async () => {
  try {
    const result = await controlTransport("opencode-install");
    agentHub.setOpenCodeInstallResult(result.status);
  } catch {
    agentHub.setOpenCodeInstallResult("failed");
  }
});
agentHub.on("opencode:credentials", (options = {}) => {
  if (!openCodeMutation) void readOpenCodeSection("saved", options);
  if (options.dialog) void readOpenCodeSection("catalog", options);
});
agentHub.on("opencode:models", (options = {}) => {
  if (!openCodeSaved && !openCodeMutation) void readOpenCodeSection("saved");
  void readOpenCodeSection("catalog", options);
});
let openCodeUsageRequest = 0;
agentHub.on("opencode:usage", async params => {
  const request = ++openCodeUsageRequest;
  try {
    if (!await openCodeOwnerAccess()) throw new Error(clientCopy("server.openCode.ownerUsage", "Статистика OpenCode доступна владельцу Hub."));
    const payload = await controlTransport("opencode-credentials", { ...params, operation: "usage" });
    if (request === openCodeUsageRequest) agentHub.setOpenCodeUsage(payload);
  } catch (error) {
    if (request === openCodeUsageRequest) agentHub.setOpenCodeUsage({ error: error.message });
  }
});

const cliUpdatePanels = new Map();
window.AgentHubProviderCliUpdates = (provider) => {
  if (!["codex", "claude", "opencode"].includes(provider)) return null;
  if (cliUpdatePanels.has(provider)) return cliUpdatePanels.get(provider);
  const panel = document.createElement("div");
  panel.className = "server-account-actions";
  panel.hidden = true;
  const primary = document.createElement("button");
  const previous = document.createElement("button");
  for (const button of [primary, previous]) {
    button.type = "button";
    button.className = "chip-button";
  }
  const activeVersion = document.createElement("span");
  activeVersion.textContent = " - —";
  const notice = document.createElement("small");
  notice.setAttribute("role", "status");
  panel.append(primary, previous, notice);

  const busyPhases = new Set(["checking", "installing", "waiting"]);
  let state = {};
  let timer;
  let submitting = false;

  function render() {
    panel.hidden = !state.supported;
    const { phase, version, previousVersion, activeVersion: installed } = state;
    activeVersion.textContent = ` - ${installed || "—"}`;
    const primaryLabels = {
      available: `Установить ${version ?? ""}`, current: "Обновления нет", checking: "Проверяем…",
      installing: "Устанавливаем…", waiting: "Ждём завершения ходов…",
    };
    const primaryKey = Object.hasOwn(primaryLabels, phase) ? phase : "check";
    const primaryLabel = () => clientCopy("provider.update." + primaryKey,
      primaryLabels[primaryKey] ?? "Проверить обновления...", { version }).trimEnd();
    const language = window.AgentHubInterfaceLanguage;
    if (language?.bind) language.bind(primary, primaryLabel);
    else primary.textContent = primaryLabel();
    primary.disabled = submitting || busyPhases.has(phase) || phase === "current";
    previous.disabled = submitting || busyPhases.has(phase) || !previousVersion;
    const previousLabel = () => previousVersion
      ? clientCopy("provider.update.rollbackVersion", `Откатиться к ${previousVersion}`, { version: previousVersion })
      : clientCopy("provider.update.rollback", "Откатиться");
    if (language?.bind) language.bind(previous, previousLabel);
    else previous.textContent = previousLabel();
    notice.textContent = state.error ?? "";
    notice.hidden = !notice.textContent;
    clearTimeout(timer);
    timer = null;
    if (submitting) return;
    if (phase === "current") timer = setTimeout(refresh, Math.max(1, state.remainingMs));
    else if (busyPhases.has(phase)) timer = setTimeout(refresh, 750);
  }

  async function refresh() {
    try { state = await control("provider-cli-update-status", { provider }) ?? { supported: false }; }
    catch (error) {
      if (busyPhases.has(state.phase)) { timer = setTimeout(refresh, 1500); return; }
      state = { ...state, phase: "idle", error: hubErrorMessage(error) };
    }
    render();
  }

  async function submit(operation) {
    if (submitting) return;
    submitting = true;
    render();
    let uncertain = false;
    try {
      state = await control("provider-cli-update", { provider, operation,
        ...(operation === "install" ? { version: state.version } : {}) });
    } catch (error) {
      state = { ...state, error: hubErrorMessage(error) };
      // A lost reply must never send the install or rollback again.
      uncertain = true;
    } finally {
      submitting = false;
      render();
      if (uncertain && !timer) timer = setTimeout(refresh, 750);
    }
  }

  primary.addEventListener("click", () => void submit(state.phase === "available" ? "install" : "check"));
  previous.addEventListener("click", () => void submit("previous"));
  const controls = { actions: panel, activeVersion };
  cliUpdatePanels.set(provider, controls);
  void refresh();
  return controls;
};

function applyProviderLoginReply(result) {
  if (!Array.isArray(result?.accounts)) return;
  const server = { ...(lastSnapshot?.server ?? {}), accounts: result.accounts };
  if (lastSnapshot) lastSnapshot = { ...lastSnapshot, server };
  agentHub.setServerStatus(server);
}

async function openExternalHttpsPage(value) {
  const href = String(value ?? "");
  if (!/^https:\/\//u.test(href)) return;
  if (vscode) await bridgeCall("open-link", { href });
  else window.open(href, "_blank", "noopener,noreferrer");
}
agentHub.on("server:provider-login", ({ provider }) => runAction(async () => {
  const result = await control("start-provider-login", { provider });
  const login = result?.login;
  /* Сначала состояние новой попытки, затем её локальная привязка. */
  applyProviderLoginReply(result);
  agentHub.setProviderLoginUrl?.(provider, { attemptId: login?.attemptId ?? null,
    authUrl: login?.authUrl ?? null, userCode: login?.userCode ?? null });
  /* Claude Code сам открывает браузер со своим callback; его печатная ссылка —
     ручной путь с кодом, поэтому она открывается только кнопкой. */
  if (provider === "codex" && login?.authUrl) await openExternalHttpsPage(login.authUrl);
  agentHub.toast(controlAcknowledgementCopy(result?.message, "server.login.started", "Вход запущен"));
}));
agentHub.on("server:provider-login-code", ({ provider, attemptId, code }) => runAction(async () => {
  const result = await control("submit-provider-login-code", { provider, attemptId, code });
  applyProviderLoginReply(result);
  const message = result?.message === "Код передан Claude Code: дождитесь завершения входа"
    ? clientCopy("server.login.claudeCodeWait", result.message)
    : controlAcknowledgementCopy(result?.message, "server.login.claudeCodeSent", "Код передан Claude Code");
  agentHub.toast(message);
}));
agentHub.on("server:provider-login-open", ({ authUrl }) => runAction(() => openExternalHttpsPage(authUrl)));
agentHub.on("server:provider-login-cancel", ({ provider }) => runAction(async () => {
  const result = await control("cancel-provider-login", { provider });
  applyProviderLoginReply(result);
  agentHub.toast(result?.message ?? clientCopy("server.login.cancelled", "Вход отменён"));
}));
let githubLoginEpoch = 0;
let githubLogin = null;
let githubLoginTimer = null;
function clearGitHubLogin() {
  ++githubLoginEpoch;
  clearTimeout(githubLoginTimer);
  githubLogin = null;
  agentHub.setGitHubLogin(null);
}
function showGitHubLogin(login, epoch) {
  const firstUrl = !githubLogin?.authorizationUrl && login.authorizationUrl;
  if (login.status !== "preparing") {
    const url = new URL(login.authorizationUrl);
    if (url.origin !== "https://github.com" || url.pathname !== "/login/oauth/authorize" || url.username || url.password) {
      throw new Error(clientCopy("server.login.githubInvalidUrl", "Сервис вернул неверный адрес входа GitHub"));
    }
    if (firstUrl && vscode && !login.managed) void openExternalHttpsPage(url.href).catch(() => {
      if (epoch === githubLoginEpoch) {
        agentHub.toast(clientCopy("server.login.githubOpenLink", "Открой GitHub по ссылке рядом с кнопкой отмены"));
      }
    });
  }
  githubLogin = login;
  agentHub.setGitHubLogin(login);
}
function pollGitHubLogin(epoch, waitMs) {
  githubLoginTimer = setTimeout(async () => {
    if (epoch !== githubLoginEpoch || !githubLogin) return;
    try {
      const result = await control("poll-github-account-login", { attemptId: githubLogin.attemptId });
      if (epoch !== githubLoginEpoch) return;
      if (["preparing", "pending"].includes(result.login?.status)) {
        if (result.login.authorizationUrl) showGitHubLogin(result.login, epoch);
        return pollGitHubLogin(epoch, result.login.waitMs);
      }
      clearGitHubLogin();
      agentHub.setGitHubAccount(result.githubAccount, result.login?.message ?? "", result.browserSession);
    } catch (error) {
      if (epoch !== githubLoginEpoch) return;
      clearGitHubLogin();
      agentHub.setGitHubAccount(null, error.message);
    }
  }, waitMs);
}
agentHub.on("server:github-connect", () => runAction(async () => {
  clearGitHubLogin();
  const epoch = githubLoginEpoch;
  try {
    const result = await control("connect-github-account", {});
    if (epoch !== githubLoginEpoch) return;
    agentHub.setGitHubAccount(result?.githubAccount);
    showGitHubLogin(result.login, epoch);
    pollGitHubLogin(epoch, result.login.waitMs);
  } catch (error) {
    if (epoch === githubLoginEpoch) agentHub.setGitHubAccount(null, error.message);
  }
}));
agentHub.on("server:github-browser-session", ({ open }) => runAction(async () => {
  const epoch = githubLoginEpoch;
  try {
    const result = await control("github-browser-session", { open });
    if (epoch === githubLoginEpoch) agentHub.setGitHubBrowserSession(result);
  } catch (error) {
    if (epoch === githubLoginEpoch) agentHub.setGitHubAccount(null, error.message);
  }
}));
agentHub.on("server:github-cancel", () => runAction(async () => {
  const previous = githubLogin;
  clearGitHubLogin();
  const epoch = githubLoginEpoch;
  try {
    const result = await control("cancel-github-account-login", { attemptId: previous?.attemptId });
    if (epoch === githubLoginEpoch) agentHub.setGitHubAccount(result?.githubAccount);
  } catch (error) { if (epoch === githubLoginEpoch) agentHub.setGitHubAccount(null, error.message); }
}));
agentHub.on("server:github-disconnect", () => runAction(async () => {
  clearGitHubLogin();
  const epoch = githubLoginEpoch;
  try {
    const result = await control("disconnect-github-account", {});
    if (epoch === githubLoginEpoch) agentHub.setGitHubAccount(result?.githubAccount);
  } catch (error) {
    if (epoch === githubLoginEpoch) agentHub.setGitHubAccount(null, error.message);
  }
}));
agentHub.on("server:config-update", ({ key, value, changes }) => runAction(async () => {
  /* Страница сохраняет всю карточку разом, поэтому принимаем и набор правок,
     и одиночную настройку. */
  const payload = changes && typeof changes === "object" ? changes : { [key]: value };
  const result = await control("update-server-configuration", { changes: payload });
  if (result?.snapshot) applySnapshot(result.snapshot);
  else applySnapshot(await control("snapshot"));
  const message = result?.message === "Конфигурация сохранена. Перезапустите Hub для применения."
    ? clientCopy("server.config.savedRestart", result.message)
    : controlAcknowledgementCopy(result?.message, "server.config.saved", "Конфигурация сохранена");
  agentHub.toast(message);
}).then((result) => {
  // A rejected toggle must return to its actual persisted state instead of
  // leaving the switch visually changed after the error toast.
  if (result == null) agentHub.setServerStatus(lastSnapshot?.server ?? null);
}));
const cardRuleLists = {
  workspace: window.AgentHubContextRules.createCardRuleList(
    document.querySelector("[data-workspace-rule-links]"), control, hubErrorMessage),
  stream: window.AgentHubContextRules.createCardRuleList(
    document.querySelector("[data-stream-rule-links]"), control, hubErrorMessage),
};
agentHub.on("context-card:open", detail => void cardRuleLists[detail.scopeType]?.(detail));

const contextRulesView = document.querySelector("[data-context-rules-view]");
const contextRules = contextRulesView && window.AgentHubContextRules.create(contextRulesView, async (action, params) => {
  const result = await control(action, params);
  if (action === "board-task-create") applySnapshot(result);
  if (action === "save-context-rules" && params.ruleId?.startsWith("builtin-") && !result.conflicts) {
    void runAction(async () => applySnapshot(await control("snapshot")));
  }
  return result;
}, hubErrorMessage, text => copyClipboardText({ text, successMessage: "Ссылка на правило скопирована" }), async taskId => {
  // Another window may have created the card after our last board snapshot.
  const present = () => lastSnapshot?.boardTasks?.some(task => task.id === taskId);
  if (!present()) applySnapshot(await control("snapshot"));
  if (!present()) throw new Error("Связанная задача больше недоступна.");
  window.AgentHubTaskReferences.open({ taskId });
});
agentHub.on("context:shown", () => void contextRules?.activate());
agentHub.on("context-rules:names", async ({ resolve }) => {
  const catalog = await control("read-context-rules").catch(() => null);
  resolve(new Map((catalog?.rules ?? []).map(rule => ["#/context/rule/" + encodeURIComponent(rule.id), rule.name])));
});
agentHub.on("context-rule:open", ({ hash }) => {
  // Returning to chat via the tab can leave the rule hash in the address bar.
  if (location.hash === hash) void runAction(openRoute);
  else location.hash = hash;
});

document.addEventListener("agenthub:root-agents-read", () => void (async () => {
  const editor = window.AgentHubRootAgentsEditor;
  try {
    editor?.setDocument(await control("read-root-agents"));
    contextRules?.refreshReferences();
  } catch (error) {
    editor?.setError(hubErrorMessage(error));
    agentHub.toast(hubErrorMessage(error));
  }
})());
document.addEventListener("agenthub:pre-turn-instructions-read", (event) => void (async () => {
  const editor = window.AgentHubPreTurnInstructionsEditor;
  const { guideVisit } = event.detail;
  try {
    const snapshot = await control("read-pre-turn-instructions");
    if (guideVisit) editor?.finishGuideRead(guideVisit, { snapshot });
    else editor?.setGlobalDocument(snapshot.global);
    contextRules?.refreshReferences();
  } catch (error) {
    const message = hubErrorMessage(error);
    if (guideVisit) editor?.finishGuideRead(guideVisit, { error: message });
    else {
      editor?.setError(message);
      agentHub.toast(message);
    }
  }
})());
document.addEventListener("agenthub:hub-guide-section-update", (event) => void (async () => {
  const editor = window.AgentHubPreTurnInstructionsEditor;
  try {
    const result = await control("set-hub-guide-section", event.detail);
    editor?.finishGuideSave({ sections: result.sections });
    contextRules?.refreshPreview();
  } catch (error) {
    editor?.finishGuideSave({ error: hubErrorMessage(error) });
  }
})());
document.addEventListener("agenthub:global-pre-turn-update", (event) => void (async () => {
  const editor = window.AgentHubPreTurnInstructionsEditor;
  try {
    const result = await control("update-global-pre-turn-instructions", {
      content: String(event.detail?.content ?? ""),
    });
    editor?.setGlobalDocument(result?.document ?? {});
    contextRules?.refreshPreview();
    agentHub.toast(controlAcknowledgementCopy(result?.message, "context.instructions.globalSaved", "Global pre-turn instructions сохранены"));
  } catch (error) {
    editor?.setError(hubErrorMessage(error));
    agentHub.toast(hubErrorMessage(error));
  }
})());
document.addEventListener("agenthub:root-agents-update", (event) => void (async () => {
  const editor = window.AgentHubRootAgentsEditor;
  try {
    const result = await control("update-root-agents", { content: String(event.detail?.content ?? "") });
    editor?.setDocument(result?.document ?? {});
    agentHub.toast(controlAcknowledgementCopy(result?.message, "context.instructions.rootSaved", "Корневой AGENTS.md сохранён"));
  } catch (error) {
    editor?.setError(hubErrorMessage(error));
    agentHub.toast(hubErrorMessage(error));
  }
})());
let searchSequence = 0;
agentHub.on("search:query", ({ query }) => {
  const sequence = ++searchSequence;
  void runAction(async () => {
    const result = await control("search", { query, limit: 100 });
    if (sequence === searchSequence) {
      agentHub.setSearchResults(result?.query ?? query, result?.results ?? []);
    }
  });
});
let workspaceMessageSearchSequence = 0;
agentHub.on("workspace-search:query", ({ workspaceId, query, offset, limit, append }) => {
  const sequence = ++workspaceMessageSearchSequence;
  void control("workspace-message-search", {
    workspaceId,
    query,
    offset,
    limit,
  }).then((result) => {
    if (sequence !== workspaceMessageSearchSequence) return;
    agentHub.setWorkspaceMessageSearchResults(result, { append: Boolean(append) });
  }).catch((error) => {
    if (sequence !== workspaceMessageSearchSequence) return;
    if (isConnectionFailure(error)) recordTransientConnectionFailure();
    const message = hubErrorMessage(error);
    agentHub.setWorkspaceMessageSearchError(message);
    agentHub.toast(message);
  });
});
let workspaceSearchOpening = null;
agentHub.on("workspace-search:cancel-open", () => {
  if (workspaceSearchOpening && currentNavigation(workspaceSearchOpening)) beginNavigation();
  workspaceSearchOpening = null;
});
agentHub.on("workspace-search:open", (result) => {
  if (workspaceSearchOpening?.id === result.id && currentNavigation(workspaceSearchOpening)) return null;
  const traceId = commandTrace.currentId() || commandTrace.newId();
  const started = commandTrace.now();
  const params = {
    workspaceId: result.workspaceId,
    streamId: result.streamId,
    provider: result.provider,
    taskThreadId: result.threadId,
    threadId: result.threadId,
    turnThreadId: result.turnThreadId,
    turnId: result.turnId,
    itemId: result.itemId,
    role: result.role,
    limit: 20,
    clientTraceId: traceId,
  };
  const identity = { streamId: params.streamId, provider: params.provider, threadId: params.taskThreadId };
  const opening = runNavigation(identity, async () => {
    const opened = await control("workspace-message-open", {
      ...params, preferFastFocus: knownAddressedThread(params),
    });
    return { opened, navigation: addressedMessageNavigation(opened, params), history: opened.history };
  }, ({ opened, navigation }) => {
    workspaceSearchOpening = null;
    agentHub.closeWorkspaceMessageSearch({ restoreFocus: false });
    agentHub.showSelectedTask();
    replaceRoute(window.AgentHubNavigationTabs.chatTurnRoute(params));
    applyOpened(opened, { exactNavigation: navigation });
    finishAddressedNavigation(opened, params, started);
  });
  const request = { id: result.id, generation: navigationIntents.capture() };
  workspaceSearchOpening = request;
  return opening.finally(() => {
    if (workspaceSearchOpening === request) workspaceSearchOpening = null;
  });
});
agentHub.on("context:compact", () => runAction(async () => {
  const result = await control("compact-context", exactSelectedTaskParams());
  if (result?.accepted && result.compactionId) {
    requestedContextCompactions.add(String(result.compactionId));
  }
  agentHub.toast(controlAcknowledgementCopy(result?.message, "chat.context.manualCompactionStarted", "Свёртка контекста запущена"));
  applySnapshot(await control("snapshot"));
}));
function addressedMessageNavigation(opened, params) {
  const message = opened?.focusedMessage;
  if (!opened?.history || (params.streamId && opened.history.streamId !== params.streamId) || !message
    || message.provider !== params.provider || message.threadId !== params.taskThreadId
    || (message.turnThreadId || message.threadId) !== params.turnThreadId || message.turnId !== params.turnId
    || message.itemId !== params.itemId || message.role !== params.role) {
    throw new Error("Agent Hub вернул другое сообщение.");
  }
  const exactNavigation = {
    provider: params.provider, threadId: params.taskThreadId, turnId: params.turnId,
    itemId: params.itemId, role: params.role, workspaceSearch: true,
  };
  const hitKey = identityKey(exactNavigation);
  const searchHit = focusedHistoryMessages(opened.focusedTurn).find((item) => identityKey(item) === hitKey);
  if (!searchHit) throw new Error("Не удалось открыть указанное сообщение.");
  const candidate = opened.history.focusedItem;
  const focused = candidate?.id === params.turnId && candidate.provider === params.provider
    && candidate.threadId === params.taskThreadId ? candidate : null;
  const searchContext = focused
    ? historyMessages({ items: [focused] }).map(({ historyOrder, ...item }) => item)
    : [];
  const searchOrder = new Map();
  for (const [index, item] of (focused?.messages ?? []).entries()) {
    const key = identityKey({ ...exactNavigation, itemId: item.itemId, role: item.role });
    if (key) searchOrder.set(key, index);
  }
  return { ...exactNavigation, searchHit, searchContext, searchOrder };
}

function knownAddressedThread(params) {
  return lastSnapshot?.tasks?.some(task => task.provider === params.provider
    && task.threadId === params.taskThreadId && (!params.streamId || task.streamId === params.streamId)) === true;
}

function finishAddressedNavigation(opened, params, started, exactNavigation = null) {
  if (opened.missingTurn) return;
  const history = opened.history;
  const id = taskId(history.provider, history.threadId, history.streamId);
  const navigation = { generation: navigationIntents.capture(), hash: location.hash };
  const isCurrent = () => currentNavigation(navigation) && location.hash === navigation.hash
    && selectedTaskId === id;
  if (exactNavigation && !snapshotTask(lastSnapshot, id)) {
    // A deferred catalog leaves the addressed messages in memory without a
    // chat surface. Replay the exact render when that surface first exists.
    resumeAddressedPaint = () => {
      if (!isCurrent()) {
        resumeAddressedPaint = null;
        return;
      }
      if (!snapshotTask(lastSnapshot, id)) return;
      resumeAddressedPaint = null;
      renderTaskMessages(id, { exactNavigation });
      finishAddressedNavigation(opened, params, started);
    };
    return;
  }
  let contextStarted = false;
  const settleContext = () => {
    if (!opened.historyContextDeferred || contextStarted || !isCurrent()) return;
    if (document.hidden) {
      resumeAddressedContext = settleContext;
      return;
    }
    contextStarted = true;
    void refresh();
    void enqueueTaskHistoryLoad(id, history, {
      onlyWhenSelected: true, addressedNavigation: navigation, traceId: params.clientTraceId,
    });
  };
  const scheduled = commandTrace.afterPaint("ui-render", "addressed-turn-paint", started, params.clientTraceId, {
    trigger: params.itemId ? "message" : "turn",
    provider: params.provider, threadId: params.taskThreadId, turnId: params.turnId,
  }, () => {
    const node = document.activeElement;
    const rect = node?.getBoundingClientRect();
    const viewport = node?.closest("[data-chat-scroll]")?.getBoundingClientRect();
    const visible = node?.dataset.turnId === params.turnId && node.dataset.provider === params.provider
      && node.dataset.threadId === params.taskThreadId && (!params.itemId || node.dataset.itemId === params.itemId)
      && rect?.height > 0 && viewport && rect.bottom > viewport.top && rect.top < viewport.bottom;
    return { outcome: visible ? "succeeded" : "cancelled", metadata: { render: visible ? "focused" : "unfocused" } };
  }, isCurrent, settleContext);
  if (!scheduled) {
    if (document.hidden) settleContext();
    else requestAnimationFrame(settleContext);
  }
}

async function loadAddressedTurn(params) {
  const clientTraceId = params.clientTraceId || commandTrace.currentId() || commandTrace.newId();
  try {
    return await control("open-turn", { ...params, limit: 20, clientTraceId });
  } catch (error) {
    if (params.itemId || !String(error.message).includes("Ход не найден в журнале")) throw error;
    const identity = { provider: params.provider, threadId: params.taskThreadId,
      ...(params.streamId ? { streamId: params.streamId } : {}) };
    return Object.assign(await control("open-task", taskOpenParams(identity, { limit: 30, clientTraceId })), { missingTurn: true });
  }
}

function presentOpenedTurn(opened, priorityFinal = null, options) {
  if (opened.missingTurn) {
    agentHub.showSelectedTask();
    applyOpened(opened, options);
    agentHub.pinChatToBottom();
    return;
  }
  const turn = opened.focusedTurn;
  const turnTarget = priorityFinal ?? { provider: turn.provider, threadId: focusedTurnTaskThreadId(turn), turnId: turn.turnId };
  agentHub.showSelectedTask();
  const exactNavigation = { streamId: opened.history.streamId, turnId: turn.turnId,
    turnTarget, ...(priorityFinal ? { priorityFinal } : {}) };
  applyOpened(opened, { ...options, exactNavigation });
  return exactNavigation;
}

function openJournalTurn(params, { updateRoute = true } = {}) {
  const traceId = params.clientTraceId || commandTrace.currentId() || commandTrace.newId();
  const started = commandTrace.now();
  const request = { ...params, clientTraceId: traceId, preferFastFocus: knownAddressedThread(params) };
  return runNavigation(
    { provider: params.provider, threadId: params.taskThreadId },
    async () => {
      const opened = await loadAddressedTurn(request);
      return {
        opened, history: opened.history,
        navigation: params.itemId ? addressedMessageNavigation(opened, params) : null,
      };
    },
    ({ opened, navigation }) => {
      if (navigation) {
        agentHub.showSelectedTask();
        applyOpened(opened, { exactNavigation: navigation });
      }
      const exactNavigation = navigation ?? presentOpenedTurn(opened);
      if (updateRoute) replaceRoute(window.AgentHubNavigationTabs.chatTurnRoute(params));
      finishAddressedNavigation(opened, request, started, exactNavigation);
    },
  );
}
agentHub.on("turn:open", openJournalTurn);

document.addEventListener("click", (event) => {
  const openTask = event.target.closest("[data-open-task]");
  if (openTask) {
    event.preventDefault();
    event.stopPropagation();
    const provider = openTask.dataset.provider
      ?? openTask.closest("[data-work-log-provider]")?.dataset.workLogProvider;
    const threadId = openTask.dataset.threadId
      ?? openTask.closest("[data-work-log-thread-id]")?.dataset.workLogThreadId;
    void runNavigation(
      { provider, threadId },
      () => control("open-task", taskOpenParams({ provider, threadId }, { limit: 30 })),
      (opened) => {
        applyOpened(opened);
        document.querySelector("[data-view-button='chat']")?.click();
        const route = window.AgentHubNavigationTabs.resolvedChatRoute(opened, { provider, threadId });
        if (route.hash) replaceRoute(route.hash);
      },
    );
    return;
  }
  /* Кнопка субагентов стоит в той же строке, что «Открыть ход», поэтому её клик
     не должен ни раскрывать сам ход, ни открывать диалог. */
  const toggleSubagents = event.target.closest("[data-toggle-subagents]");
  if (toggleSubagents) {
    event.preventDefault();
    event.stopPropagation();
    const entry = toggleSubagents.closest("[data-work-log-turn-entry]");
    const children = entry?.querySelector("details[data-work-log-turn-children-details]");
    if (children) {
      children.open = !children.open;
      toggleSubagents.setAttribute("aria-pressed", String(children.open));
    }
    return;
  }
  const openTurn = event.target.closest("[data-open-turn]");
  if (!openTurn) return;
  event.preventDefault();
  event.stopPropagation();
  const entry = openTurn.closest("[data-work-log-turn-entry]");
  const row = openTurn.closest("[data-work-log-row]");
  const params = {
    provider: entry?.dataset.workLogTurnProvider ?? row?.dataset.workLogProvider,
    taskThreadId: entry?.dataset.workLogTaskThreadId ?? row?.dataset.workLogThreadId,
    turnThreadId: entry?.dataset.workLogTurnThreadId ?? row?.dataset.workLogThreadId,
    turnId: entry?.dataset.workLogTurnId,
    limit: 20,
  };
  void openJournalTurn(params);
});

function openChatAtReadingPosition(identity, task = null) {
  return runNavigation(identity, async () => {
    const first = priorityOnOpen(task);
    if (first && first.turnId !== task.latestFinal?.turnId) {
      return { ...await loadPriorityTurn(identity, first), openingAnswer: first };
    }
    const opened = await control("open-task", taskOpenParams(identity, { limit: 30 }));
    const id = taskId(identity.provider, identity.threadId, opened.history?.streamId);
    const answer = first ?? priorityOnOpen(snapshotTask(opened.snapshot, id));
    if (answer && opened.history && !answerTarget(historyMessages(opened.history), answer)) {
      return { ...await loadPriorityTurn({ ...identity, streamId: id }, answer), openingAnswer: answer };
    }
    return Object.assign(opened, { openingAnswer: answer });
  }, opened => {
    if (opened.focusedTurn || opened.missingTurn) presentOpenedTurn(opened, opened.openingAnswer);
    else {
      const final = opened.openingAnswer;
      applyOpened(opened, final && opened.history ? { exactNavigation: {
        streamId: opened.history.streamId, turnId: final.turnId, turnTarget: final } } : {});
      if (!final) {
        const saved = agentHub.savedChatPosition(opened.history?.streamId);
        if (saved) agentHub.restoreChatPosition(saved);
      }
    }
  });
}

async function openRoute() {
  let parts;
  try {
    parts = location.hash.split("/").slice(1).map(decodeURIComponent);
  } catch {
    beginNavigation();
    return false;
  }
  if (parts.length === 3 && parts[0] === "context" && parts[1] === "rule" && parts[2]) {
    beginNavigation();
    agentHub.showContextEditor();
    await contextRules.activate(parts[2]);
    return true;
  }
  if (parts[0] !== "chat" || !parts[1] || !parts[2]) {
    beginNavigation();
    return false;
  }
  if (parts[1] === "stream") {
    const streamId = parts[2];
    const task = snapshotTask(lastSnapshot, streamId);
    if (task) {
      // The initial Stream route has the same current binding as a tab click.
      // Let its canonical page paint while the ordered selection is pending.
      const saved = agentHub.savedChatPosition?.(streamId);
      if (initialRouteOpening && (!saved || saved.pinned)) {
        return Boolean(await selectChatTask({ id: streamId }));
      }
      const identity = {
        provider: task.provider,
        threadId: task.threadId,
        streamId: task.streamId,
      };
      const opened = await openChatAtReadingPosition(identity, task);
      return Boolean(opened);
    }
    if (!emptyStreamModels(lastSnapshot ?? {}, streamId).some((draft) => draft.id === streamId)) {
      beginNavigation();
      return false;
    }
    beginNavigation();
    pendingSelectionId = streamId;
    rememberSelectedTaskId(streamId);
    applySnapshot(lastSnapshot);
    pendingSelectionId = "";
    agentHub.selectTask(streamId);
    return true;
  }
  if (parts[3]) {
    const params = window.AgentHubNavigationTabs.parseChatTurnRoute(location.hash);
    if (!params) {
      beginNavigation();
      return false;
    }
    if (!await openJournalTurn(params, { updateRoute: false })) return false;
  } else {
    const identity = {
      provider: parts[1],
      threadId: parts[2],
    };
    const opened = await openChatAtReadingPosition(identity);
    if (!opened) return false;
    const route = window.AgentHubNavigationTabs.resolvedChatRoute(opened, {
      provider: parts[1],
      threadId: parts[2],
    });
    rememberSelectedTaskId(taskId(route.provider, route.threadId, route.streamId));
    if (route.hash && route.hash !== location.hash) replaceRoute(route.hash);
  }
  return true;
}

function snapshotTask(snapshot, id) {
  return representativeSnapshotTasks(snapshot?.tasks).find((task) => (
    taskId(task.provider, task.threadId, task.streamId) === id
  )) ?? null;
}

function directChatRoute() {
  const parts = location.hash.split("/").slice(1).map(decodeURIComponent);
  return parts[0] === "chat" && Boolean(parts[1]) && Boolean(parts[2]) && parts[1] !== "stream";
}

function streamChatRoute() {
  const parts = location.hash.split("/").slice(1).map(decodeURIComponent);
  return parts[0] === "chat" && parts[1] === "stream" && Boolean(parts[2]);
}

async function refreshVisibleTaskHistories(previousSnapshot, snapshot, snapshotTraceId) {
  const visibleIds = new Set(visibleStreamTaskIds);
  if (selectedTaskId) visibleIds.add(selectedTaskId);
  const chatVisible = document.documentElement.dataset.view === "chat";
  await Promise.all([...visibleIds].map(async (id) => {
    // An exact turn route is intentional historical navigation, not a live
    // Stream route. Keep its page while the head evolves; clicking the Stream
    // again explicitly returns to the existing head-history path.
    if (id === selectedTaskId && directChatRoute()) return;
    const previousTask = snapshotTask(previousSnapshot, id);
    const currentTask = snapshotTask(snapshot, id);
    if (!currentTask) return;
    const bindingTransition = Boolean(previousTask) && !sameIdentity(previousTask, currentTask);
    const answerTransition = latestAnswerTransition(previousTask, currentTask);
    if (answerTransition) {
      scheduleHistoryAttachmentSettle(id);
      historyCatchUpDeadlines.set(id, Date.now() + HISTORY_CATCH_UP_TIMEOUT_MS);
      const completedTurnId = completionCatchUpTurnId(previousTask, currentTask);
      if (completedTurnId) historyCatchUpTurnIds.set(id, completedTurnId);
    }
    // The selected cold read already owns the missing page for this binding.
    // A real binding or answer transition still follows its independent wake.
    const firstPagePending = coldSelectionRead?.id === id
      && sameIdentity(coldSelectionRead.identity, currentTask);
    const historyMissing = Boolean(previousTask) && !historyPageByTask.has(id) && !firstPagePending;
    const externalLive = currentTask.running && !["hub", "telegram"].includes(String(
      currentTask.run?.executionOwner ?? currentTask.executionOwner ?? "",
    ));
    const lastRefreshAt = Number(historyRefreshAtByTask.get(id)) || 0;
    const refreshExternalHistory = chatVisible && externalLive
      && Date.now() - lastRefreshAt >= EXTERNAL_HISTORY_REFRESH_MS;
    const catchUpPending = historyNeedsCatchUp(id);
    const refreshCaughtUpHistory = chatVisible && catchUpPending
      && Date.now() - lastRefreshAt >= EXTERNAL_HISTORY_REFRESH_MS;
    const refreshSettlingAttachments = chatVisible && historyAttachmentsNeedSettling(id)
      && Date.now() - lastRefreshAt >= HISTORY_ATTACHMENT_REFRESH_MS;
    if (!historyMissing && !bindingTransition && !answerTransition
      && !refreshExternalHistory && !refreshCaughtUpHistory && !refreshSettlingAttachments) return;
    historyRefreshAtByTask.set(id, Date.now());
    const identity = {
      streamId: currentTask.streamId,
      provider: currentTask.provider,
      threadId: currentTask.threadId,
    };
    const final = currentTask.latestFinal;
    const knownFinal = answerTransition && final?.provider === "codex" && final.provider === identity.provider
      && final.threadId === identity.threadId
      ? { provider: final.provider, threadId: final.threadId, turnId: final.turnId, revision: final.revision }
      : null;
    await enqueueTaskHistoryLoad(id, identity, {
      knownFinal,
      refreshSource: historyRefreshSourceRequired({ answerTransition, catchUpPending }),
      preserveScroll: true,
      snapshotTraceId,
      terminalSnapshotTraceId: answerTransition ? snapshotTraceId : "",
    });
  }));
}

function refreshConnectionLatency() {
  const now = Date.now();
  if (connectionLatencyProbe) return connectionLatencyProbe;
  if (now - connectionLatencyProbedAt < CONNECTION_LATENCY_PROBE_INTERVAL_MS) return null;
  connectionLatencyProbedAt = now;
  connectionLatencyProbe = window.AgentHubConnectionQuality.measureLatency(
    () => (vscode ? probeVscodeRuntimeHealth() : probeSnapshotTransport()),
  ).then((sample) => {
    connectionLatencyMs = window.AgentHubConnectionQuality.smoothLatency(connectionLatencyMs, sample);
    agentHub.setConnectionQuality({ latencyMs: connectionLatencyMs });
  }).catch(() => {}).finally(() => {
    connectionLatencyProbe = null;
  });
  return connectionLatencyProbe;
}

function selectedAnswerAwaitingStart() {
  const answer = answerStartObservation;
  if (!answer) return null;
  const task = snapshotTask(lastSnapshot, selectedTaskId);
  const matches = item => item.clientUserMessageId === answer.clientUserMessageId && sameIdentity(item, answer);
  const receipt = lastSnapshot?.messageReceipts?.find(matches);
  const projection = receipt && queueHistoryReceiptProjection(receipt);
  const entry = lastSnapshot?.deferredInputs?.find(matches);
  // A receipt can be newer than the running task in the same snapshot.
  const started = task?.running && task.run?.clientUserMessageId === answer.clientUserMessageId
    && (runHasAuthoritativeProviderAcceptance(task.run)
      || (projection?.providerAccepted && task.run.turnId && task.run.turnId === receipt.turnId));
  if (answer.startObservationDeadline <= commandTrace.now() || !sameIdentity(task, answer) || started
    || ["failed", "cancelled", "completed"].includes(projection?.projectionState)
    || entry?.waitReason || entry?.state === "paused" || (entry?.conflictKind && entry.conflictKind !== "message-intake")) {
    answerStartObservation = null;
  }
  return answerStartObservation;
}

function selectedMessageAwaitingStart() {
  if (document.hidden || document.documentElement.dataset.view !== "chat") return null;
  const answer = selectedAnswerAwaitingStart();
  if (answer) return answer;
  const messages = outgoingByTask.get(selectedTaskId);
  if (!messages?.size) return null;
  const now = commandTrace.now();
  for (const message of messages.values()) {
    if (message.startObservationDeadline > now && message.deliveryState === "accepted"
      && message.projectionState === "optimistic" && message.providerAccepted !== true
      && sameIdentity(message, taskIdentity(selectedTaskId))) return message;
  }
  return null;
}

function scheduleSnapshotRefresh(observeStart) {
  const message = observeStart ? selectedMessageAwaitingStart() : null;
  if (message) {
    refreshTimer = window.setTimeout(() => {
      if (selectedMessageAwaitingStart() === message) {
        void refresh({ startObservationId: message.clientUserMessageId });
      } else {
        scheduleSnapshotRefresh(false);
      }
    }, MESSAGE_START_REFRESH_MS);
    return;
  }
  if (observeStart && !document.hidden && document.documentElement.dataset.view === "chat") {
    const identity = taskIdentity(selectedTaskId);
    const steerIds = (lastSnapshot?.deferredInputs ?? []).filter(item => (
      item.provider === "opencode" && item.manualOpenCodeSteer && item.clientUserMessageId
      && ["provider-steer-scheduled", "provider-steer-inbox"].includes(item.waitReason)
      && !acknowledgedQueueRemovals.has(item.id)
      && sameIdentity(item, identity)
    )).slice(0, 8).map(item => item.clientUserMessageId);
    if (steerIds.length) {
      refreshTimer = window.setTimeout(() => {
        if (!document.hidden && document.documentElement.dataset.view === "chat"
          && sameIdentity(identity, taskIdentity(selectedTaskId))) void refresh({ steerObservationIds: steerIds });
        else scheduleSnapshotRefresh(true);
      }, OPENCODE_STEER_REFRESH_MS);
      return;
    }
  }
  const active = Boolean(lastSnapshot?.tasks?.some(
    (task) => task.running || task.activityUnknown || task.context?.compacting || task.maintenance,
  )) || [...visibleStreamTaskIds].some(historyNeedsCatchUp) || historyNeedsCatchUp(selectedTaskId);
  refreshTimer = window.setTimeout(refresh, active ? 1_200 : 5_000);
}

function retainSnapshotReadbackTraces(flight) {
  for (const traceId of flight.queueReadbackTraces) pendingQueueReadbackTraces.add(traceId);
}

async function refresh({
  reportError = false, afterSend = false, afterCurrent = false, startObservationId = "", steerObservationIds = [],
} = {}) {
  while (afterCurrent && refreshFlight) await refreshFlight.finished;
  if (refreshFlight) {
    // A confirmed send may replace a background Web read once. Other callers
    // still coalesce; the VS Code bridge has no cancellation handshake.
    if (!afterSend || refreshFlight.afterSend || !refreshFlight.controller) {
      refreshRequested = true;
      return;
    }
    retainSnapshotReadbackTraces(refreshFlight);
    refreshFlight.controller.abort();
  }
  window.clearTimeout(refreshTimer);
  refreshTimer = null;
  const { promise: finished, resolve: finish } = Promise.withResolvers();
  const flight = { afterSend, finished, controller: vscode ? null : new AbortController(), queueReadbackTraces: [] };
  refreshFlight = flight;
  const signal = flight.controller?.signal;
  const observedMessage = startObservationId || afterSend ? selectedMessageAwaitingStart() : null;
  let observeStart = false;
  let pendingAnswer = null;
  try {
    await composerRecoveryBarrier;
    const previousSnapshot = lastSnapshot;
    await prepareSnapshotTransport();
    signal?.throwIfAborted();
    const readStartedAt = performance.now();
    const snapshotParams = window.AgentHubSnapshotTransport.requestParams(lastSnapshot);
    pendingAnswer = selectedAnswerAwaitingStart();
    if (pendingAnswer) {
      snapshotParams.messageReceiptIds = [...(snapshotParams.messageReceiptIds ?? []), pendingAnswer.clientUserMessageId];
    }
    flight.queueReadbackTraces = [...pendingQueueReadbackTraces];
    pendingQueueReadbackTraces.clear();
    const catalogReadbacks = [...pendingCatalogReadbacks];
    const [firstReadbackTrace, ...linkedReadbackTraces] = flight.queueReadbackTraces;
    const requestTraceId = firstReadbackTrace || catalogReadbacks[0]?.[0]
      || (startObservationId || steerObservationIds.length ? commandTrace.newId() : "");
    if (requestTraceId) snapshotParams.clientTraceId = requestTraceId;
    for (const [traceId] of catalogReadbacks) {
      if (requestTraceId && traceId !== requestTraceId) {
        commandTrace.record("ui-control", "catalog-readback-linked", 0, traceId, { requestTraceId });
      }
    }
    for (const traceId of linkedReadbackTraces) {
      commandTrace.record("ui-control", "queue-steer-readback", 0, traceId, { requestTraceId });
    }
    if (startObservationId) {
      commandTrace.record("ui-control", "message-start-refresh", 0, startObservationId, { requestTraceId });
    }
    for (const clientId of steerObservationIds) {
      commandTrace.record("ui-control", "opencode-steer-refresh", 0, clientId, { requestTraceId });
    }
    let snapshotResult = await control(
      "snapshot",
      snapshotParams,
      { signal },
    );
    if (refreshFlight !== flight) return;
    if (snapshotResponseIsStale(snapshotResult)) {
      retainSnapshotReadbackTraces(flight);
      refreshRequested = true;
      return;
    }
    let snapshot = lastSnapshot;
    if (snapshotResult?.notModified !== true) {
      try {
        snapshot = materializeSnapshot(lastSnapshot, snapshotResult);
      } catch (error) {
        if (!window.AgentHubSnapshotTransport.isBaselineError(error)) throw error;
        snapshotResult = await control(
          "snapshot",
          { ...window.AgentHubSnapshotTransport.requestParams(null), ...(requestTraceId && { clientTraceId: requestTraceId }) },
          { signal },
        );
        if (refreshFlight !== flight) return;
        if (snapshotResponseIsStale(snapshotResult)) {
          retainSnapshotReadbackTraces(flight);
          refreshRequested = true;
          return;
        }
        if (snapshotResult?.notModified === true) {
          throw new Error("Agent Hub returned notModified without a snapshot baseline");
        }
        snapshot = materializeSnapshot(null, snapshotResult);
      }
    }
    void refreshConnectionLatency();
    const settledAdmissionTasks = new Set();
    for (const [id, messages] of outgoingByTask) {
      for (const message of messages.values()) {
        if (message.queueAdmission?.observedAt < readStartedAt) {
          delete message.queueAdmission;
          messages.touch();
          settledAdmissionTasks.add(id);
        }
      }
    }
    if (snapshotResult?.notModified === true) {
      resetConnectionFailures();
      applySnapshotConnection(snapshot);
      considerDisplayedFinal(selectedTaskId);
      for (const id of settledAdmissionTasks) renderTaskQueue(id);
    } else {
      applySnapshot(snapshot, { materialized: true });
    }
    if (!snapshot) return;
    if (snapshotResult?.notModified === true) settleCatalogReadbacks(snapshot, true);
    for (const [traceId] of catalogReadbacks) {
      if (!pendingCatalogReadbacks.has(traceId)) continue;
      commandTrace.record("ui-control", "catalog-readback-awaiting-revision", performance.now() - readStartedAt,
        traceId, { requestTraceId, snapshotVersion: boundedTraceIdentifier(snapshot.version) });
    }
    observeStart = true;
    void refreshVisibleTaskHistories(previousSnapshot, snapshot, commandTrace.objectId(snapshotResult)).catch((error) => {
      console.error("Agent Hub visible history refresh failed", error);
    });
  } catch (error) {
    if (refreshFlight === flight) {
      if (pendingAnswer && answerStartObservation === pendingAnswer) answerStartObservation = null;
      observeStart = Boolean(observedMessage && observedMessage !== pendingAnswer && !signal?.aborted
        && (!startObservationId || observedMessage.clientUserMessageId === startObservationId)
        && selectedMessageAwaitingStart() === observedMessage
        && (isConnectionFailure(error) || [502, 503, 504].includes(error?.statusCode)));
      recordTransientConnectionFailure();
      if (reportError) throw error;
    }
  } finally {
    finish();
    if (refreshFlight === flight) {
      refreshFlight = null;
      if (refreshRequested) {
        refreshRequested = false;
        refreshTimer = window.setTimeout(refresh, 0);
      } else {
        scheduleSnapshotRefresh(observeStart);
      }
    }
  }
}

agentHub.on("connection:retry", () => void refresh({ reportError: false }));

void runAction(async () => {
  agentHub.setConnection("connecting");
  try {
    await composerRecoveryBarrier;
    let routed = false;
    if (streamChatRoute()) {
      // A stable Stream route needs the first snapshot to resolve its current
      // provider/Thread binding. Opening it before refresh used to reject the
      // route and permanently fall back to snapshot.selected for this page.
      await refresh({ reportError: true });
      routed = await openRoute();
    } else if (directChatRoute()) {
      routed = await openRoute();
      // openRoute загружает актуальную историю раньше фонового prefetch, но
      // сам по себе не запускает периодический refresh. Без этого первый
      // snapshot остаётся последним до полной перезагрузки страницы.
      await refresh({ reportError: true });
    } else {
      await refresh({ reportError: true });
      routed = await openRoute();
    }
    const identity = !routed ? taskIdentity(selectedTaskId) : null;
    if (identity) {
      await openChatAtReadingPosition(identity, snapshotTask(lastSnapshot, selectedTaskId));
    }
  } finally {
    initialRouteOpening = false;
    void loadVisibleTaskHistories([...visibleStreamTaskIds]);
  }
});
void refreshCurrentRateLimits();
rateLimitRefreshTimer = window.setInterval(() => {
  void refreshCurrentRateLimits();
  agentHub.refreshVisibleLimits();
}, 5 * 60_000);

window.addEventListener("hashchange", () => void runAction(openRoute));
window.addEventListener("beforeunload", () => {
  window.clearTimeout(refreshTimer);
  if (connectionOfflineTimer != null) window.clearTimeout(connectionOfflineTimer);
  window.clearInterval(rateLimitRefreshTimer);
});

})();
