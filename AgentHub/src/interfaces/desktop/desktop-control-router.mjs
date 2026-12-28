import { DurableCommandReceipts, commandFingerprint } from "../../infrastructure/persistence/durable-command-receipts.mjs";
import { SqliteDurableCommandReceipts } from "../../infrastructure/persistence/sqlite-durable-command-receipts.mjs";
import { clientCommandBoundaryTraceSpans } from "../../application/client-command-trace.mjs";
import {
  expiredGitHubIssueReport, githubIssueReportExpired, githubIssueReportId, githubIssueReportInWindow, githubIssueReportRetentionMs,
  unconfirmedGitHubIssueReport,
} from "../../application/github-issue-feedback.mjs";

const DEFAULT_MINI_APP_LIMITS = Object.freeze({
  sources: Object.freeze(["telegram-mini-app", "trusted-device", "local-mini-app"]),
  limit: 10,
  maxAnswerChars: 75_000,
  maxResponseBytes: 850_000,
});

const DEFAULT_DESKTOP_MAX_RESPONSE_BYTES = 3_500_000;
/**
 * Sources that reach the Hub over a locally authenticated channel: the Desktop
 * named pipe guarded by the ACL-protected secret, the loopback Web session, and
 * the loopback VS Code webview session. The last two are assigned only by the
 * loopback server after verifying a token derived from the local web secret,
 * never taken from request parameters. These sources also identify the local
 * owner for operations that act directly on this client or transport.
 */
export const PRIVILEGED_CONTROL_SOURCES = Object.freeze(["desktop-control", "local-mini-app", "local-vscode-webview"]);
const FEEDBACK_ACTION = "submit-bug-report";
const FEEDBACK_RECEIPT_PREFIX = "github-issue:";
const FEEDBACK_RECEIPTS = Object.freeze({
  action: FEEDBACK_ACTION, maxItems: 256, retentionMs: githubIssueReportRetentionMs,
  expiredResult: (id, now) => githubIssueReportInWindow(id.slice(FEEDBACK_RECEIPT_PREFIX.length), now)
    ? null : expiredGitHubIssueReport(),
  canRetireInterrupted: (id, now) => id.startsWith(FEEDBACK_RECEIPT_PREFIX)
    && githubIssueReportExpired(id.slice(FEEDBACK_RECEIPT_PREFIX.length), now),
});
const REMOTE_FEEDBACK_SOURCES = new Set(["telegram-mini-app", "trusted-device"]);
const RECEIPT_SHAPE = "__agentHubControlReceiptShape";
const SNAPSHOT_RESULT_KEYS = Object.freeze([
  "workspaceFolders",
  "apiVersion", "workspaces", "boardTasks", "boardLayout", "selected", "settings",
  "pendingApprovals", "messageReceipts", "messagePins", "deferredInputs", "restartPending",
  "restartWaiting", "restartBlockingCount", "restartFailure", "exchangeRates", "activeCount", "server",
  "tasks", "conversations", "collectionDeltas", "generatedAt", "version", "notModified",
]);

function projectDesktopReceiptResult(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value[RECEIPT_SHAPE]) return value;
  if (value.snapshot && typeof value.snapshot === "object") {
    const projected = { ...value, [RECEIPT_SHAPE]: "nested-snapshot" };
    delete projected.snapshot;
    delete projected.history;
    return projected;
  }
  if (
    !Array.isArray(value.tasks)
    && !Array.isArray(value.conversations)
    && !value.collectionDeltas?.conversations
  ) return value;
  if (!value.selected) return value;
  const projected = { ...value, [RECEIPT_SHAPE]: "snapshot" };
  for (const key of SNAPSHOT_RESULT_KEYS) delete projected[key];
  return projected;
}

export function hasHubOwnerAccess(context) {
  return PRIVILEGED_CONTROL_SOURCES.includes(context?.source)
    || (context?.source === "trusted-device" && context.ownerAccess === true
      && Boolean(context.userId) && Boolean(context.deviceId));
}

export function createDesktopControlRouter({
  handlers,
  mutationActions,
  concurrentMutationActions = [],
  receiptActions = mutationActions,
  ownerActions = [],
  localOnlyActions = [],
  privilegedSources = PRIVILEGED_CONTROL_SOURCES,
  miniAppLimits = DEFAULT_MINI_APP_LIMITS,
  desktopMaxResponseBytes = DEFAULT_DESKTOP_MAX_RESPONSE_BYTES,
  receiptFile = null,
  receiptOptions = {},
  reconcileMutation = null,
  commandTrace = null,
}) {
  const ownerOnly = new Set(ownerActions);
  const localOnly = new Set(localOnlyActions);
  const privileged = new Set(privilegedSources);
  const mutations = new Set(mutationActions);
  const concurrentMutations = new Set(concurrentMutationActions);
  const durableMutations = new Set(receiptActions);
  const miniAppSources = new Set([
    ...(Array.isArray(miniAppLimits.sources) ? miniAppLimits.sources : []),
    miniAppLimits.source,
  ].map((source) => String(source ?? "").trim()).filter(Boolean));
  let mutationQueue = Promise.resolve();
  const ReceiptStore = String(receiptFile ?? "").toLowerCase().endsWith(".sqlite")
    ? SqliteDurableCommandReceipts
    : DurableCommandReceipts;
  const receipts = receiptFile ? new ReceiptStore({
    ...receiptOptions,
    file: receiptFile,
    retainedAction: durableMutations.has(FEEDBACK_ACTION) ? FEEDBACK_RECEIPTS : null,
    projectResult: projectDesktopReceiptResult,
    onTrace: ({ commandId, waitMs, lockCount, retryCount, transport, action }) => {
      commandTrace?.recordBestEffort?.({
        commandId,
        stage: "receipt-lock-wait",
        outcome: "succeeded",
        transport: transport || "desktop-control",
        lockWaitMs: waitMs,
        metadata: { action, lockCount, retryCount },
      });
    },
  }) : null;

  function serializeDesktopMutation(operation, timing = null) {
    const queued = timing?.start("desktop-mutation-queue");
    const next = mutationQueue.catch(() => {}).then(() => {
      queued?.("succeeded");
      return operation();
    });
    mutationQueue = next.catch(() => {});
    return next;
  }

  function effectiveParams(params, context, action) {
    if (miniAppSources.has(String(context?.source ?? ""))) {
      return {
        ...params,
        limit: Math.min(Number(params.limit) || 10,
          action === "task-history" || action === "open-task" ? 30 : miniAppLimits.limit),
        maxAnswerChars: miniAppLimits.maxAnswerChars,
        maxResponseBytes: miniAppLimits.maxResponseBytes,
        compactSnapshot: true,
      };
    }
    return {
      ...params,
      maxResponseBytes: Math.min(
        Number(params.maxResponseBytes) || desktopMaxResponseBytes,
        desktopMaxResponseBytes,
      ),
    };
  }

  function durableFingerprintParams(params) {
    const { clientTiming: _clientTiming, clientTraceId: _clientTraceId, ...stableParams } = params;
    return stableParams;
  }

  function feedbackFingerprintParams(params, context) {
    const source = context?.source ?? "";
    const userId = String(context?.userId ?? "");
    const owner = PRIVILEGED_CONTROL_SOURCES.includes(source) ? "local" : source;
    if (owner !== "local" && (!REMOTE_FEEDBACK_SOURCES.has(source) || !userId)) {
      throw new Error("Для отправки отчёта нужна авторизованная сессия Agent Hub.");
    }
    return {
      owner, userId,
      accountId: params.accountId, confirmed: params.confirmed,
      title: params.title, text: params.text, attachments: params.attachments ?? [],
    };
  }

  async function hydrateProjectedResult(value, context) {
    const shape = value?.[RECEIPT_SHAPE];
    if (!shape) return value;
    const { [RECEIPT_SHAPE]: _shape, ...projected } = value;
    const snapshot = await handlers.snapshot(effectiveParams({}, context), context);
    return shape === "nested-snapshot"
      ? { ...projected, snapshot }
      : { ...snapshot, ...projected };
  }

  async function mutationResultForClient(value, context) {
    if (!miniAppSources.has(String(context?.source ?? ""))) return value;
    return hydrateProjectedResult(projectDesktopReceiptResult(value), context);
  }

  async function handleDesktopControl({ action, params, context = null }) {
    const handler = handlers[action];
    if (typeof handler !== "function") {
      throw new Error(`Неизвестная desktop-команда: ${action}`);
    }
    if (ownerOnly.has(action) && !hasHubOwnerAccess(context)) {
      throw new Error("Команда доступна владельцу Agent Hub");
    }
    if (localOnly.has(action) && !privileged.has(String(context?.source ?? ""))) {
      throw new Error("Команда доступна только локальному Agent Hub на этом компьютере");
    }
    // Package admission owns an exact business input. Do not inject response
    // policy fields, or discard caller fields that its strict owner must reject.
    const resolvedParams = ["restart-package", "resume-package"].includes(action) ? { ...params } : effectiveParams(params, context, action);
    if (action === "send-message" && context?.commandId && !resolvedParams.clientUserMessageId) {
      resolvedParams.clientUserMessageId = String(context.commandId);
    }
    const ordinaryVoiceFrame = action === "voice-dictation-chunk" && resolvedParams.streaming === true
      && resolvedParams.index > 0;
    const controlTrace = ordinaryVoiceFrame ? null : commandTrace;
    const clientTraceId = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u.test(resolvedParams.clientTraceId ?? "")
      ? resolvedParams.clientTraceId : context?.commandId;
    const traceCommandId = String((["deferred-input", "move-stream"].includes(action) ? clientTraceId
      : resolvedParams.clientUserMessageId ?? clientTraceId) ?? "").trim();
    const traceTransport = String(context?.source ?? "desktop-control").trim().toLowerCase()
      || "desktop-control";
    const handlerEnteredAtMs = Date.now();
    const contextReceivedAtMs = Number(context?.transportReceivedAtMs);
    const receivedAtMs = Number.isSafeInteger(contextReceivedAtMs)
      && contextReceivedAtMs >= 0
      && contextReceivedAtMs <= handlerEnteredAtMs
      ? contextReceivedAtMs
      : handlerEnteredAtMs;
    for (const span of clientCommandBoundaryTraceSpans({
      commandId: traceCommandId,
      timing: resolvedParams.clientTiming,
      receivedAtMs,
      transport: traceTransport,
    })) {
      controlTrace?.recordBestEffort?.({ ...span, metadata: { action, ...span.metadata } });
    }
    controlTrace?.recordBestEffort?.({
      commandId: traceCommandId,
      stage: "handler-enter",
      outcome: "succeeded",
      transport: traceTransport,
      observedAtMs: handlerEnteredAtMs,
      monotonicDurationMs: 0,
      metadata: {
        action,
        transportReceiveToHandlerMs: Math.max(0, handlerEnteredAtMs - receivedAtMs),
      },
    });
    const responseSpan = controlTrace?.startBestEffortSpan?.({
      commandId: traceCommandId,
      stage: "response-send",
      transport: traceTransport,
      metadata: { action, receivedAtMs, handlerEnteredAtMs },
      recordStarted: true,
    });
    const invokeHandler = () => ["deferred-input", "rate-limit-history", "usage-history"].includes(action)
      ? handler(resolvedParams, context, {
        commandId: traceCommandId, transport: traceTransport, wireRequestId: context?.traceWireId,
      })
      : handler(resolvedParams, context);
    const measuredHandler = () => controlTrace?.measureBestEffort
      ? controlTrace.measureBestEffort({
        commandId: traceCommandId, stage: "control-handler", transport: traceTransport,
        metadata: { action, ...(context?.traceWireId ? { wireRequestId: context.traceWireId } : {}) },
      }, invokeHandler)
      : invokeHandler();
    try {
      let result;
      const feedback = action === FEEDBACK_ACTION;
      const fingerprintParams = feedback ? feedbackFingerprintParams(resolvedParams, context) : null;
      const reportId = feedback ? githubIssueReportId(resolvedParams.reportId) : "";
      if (feedback && (!mutations.has(action) || !receipts || !durableMutations.has(action))) {
        throw new Error("Хранилище квитанций публикации GitHub недоступно.");
      }
      if (feedback && !reportId) {
        result = { error: "Подтвердите публикацию отчёта в GitHub." };
      } else if (mutations.has(action)) {
        const execute = () => concurrentMutations.has(action)
          ? measuredHandler()
          : serializeDesktopMutation(measuredHandler, action === "board-task-move" ? context?.boardTiming : null);
        const commandId = reportId ? FEEDBACK_RECEIPT_PREFIX + reportId : String(context?.commandId ?? "").trim();
        if (!receipts || !commandId || !durableMutations.has(action)) {
          result = await mutationResultForClient(await execute(), context);
        } else {
          const noLiveResult = Symbol("no-live-result");
          let liveResult = noLiveResult;
          const executeReceipt = () => receipts.execute({
            id: commandId,
            fingerprint: commandFingerprint(feedback ? { action, ...fingerprintParams } : {
              action,
              params: ["restart-package", "resume-package"].includes(action) ? resolvedParams : durableFingerprintParams(resolvedParams),
              source: context?.source ?? "",
              userId: context?.userId ?? "",
            }),
            action,
            effect: async () => {
              liveResult = await execute();
              if (action === "send-message" && liveResult?.queueAdmission) {
                const { queueAdmission: _queueAdmission, ...result } = liveResult;
                return projectDesktopReceiptResult(result);
              }
              return projectDesktopReceiptResult(liveResult);
            },
            reconcile: feedback ? () => ({ resolved: true, result: unconfirmedGitHubIssueReport() })
              : typeof reconcileMutation === "function"
                ? (receipt) => reconcileMutation({ action, params: resolvedParams, context, receipt })
                : null,
            traceContext: { commandId: traceCommandId || commandId, transport: traceTransport, action },
          });
          const durableResult = ["send-message", "board-task-move"].includes(action) && commandTrace?.measureBestEffort
            ? await commandTrace.measureBestEffort({
              commandId: traceCommandId || commandId, stage: "desktop-receipt-return", transport: traceTransport,
              metadata: context?.traceWireId ? { wireRequestId: context.traceWireId } : {},
            }, executeReceipt)
            : await executeReceipt();
          result = liveResult !== noLiveResult
            ? await mutationResultForClient(liveResult, context)
            : await hydrateProjectedResult(durableResult, context);
        }
      } else {
        result = await measuredHandler();
      }
      const snapshot = action === "snapshot" ? result : action === "open-task" ? result?.snapshot : null;
      const snapshotTiming = snapshot?.snapshotTiming;
      if (snapshotTiming && Number.isFinite(snapshotTiming.totalMs) && snapshotTiming.totalMs >= 0) {
        const phases = {};
        for (const key of [
          "revisionBeforeMs", "boardReadMs", "boardWorkerMs", "taskProjectionMs", "answerWorkerMs", "telemetryMs", "serverStateMs",
          "messageReceiptProjectionMs", "liveAnswersMs", "stateAssemblyMs", "versioningMs", "revisionAfterMs",
          "catalogTerminalReads", "conversationItems", "conversationSerializations",
          "readyAnswerCompactCards", "readyAnswerWorkerCards", "readyAnswerCompactBatches", "readyAnswerSharedRead",
        ]) {
          const value = snapshotTiming[key];
          if (Number.isFinite(value) && value >= 0) phases[key] = value;
        }
        commandTrace?.recordBestEffort?.({
          commandId: traceCommandId, stage: "snapshot-build", outcome: "succeeded",
          transport: traceTransport, monotonicDurationMs: snapshotTiming.totalMs,
          metadata: { action, cacheHit: snapshotTiming.cacheHit === true, ...phases },
        });
      }
      const projection = snapshotTiming?.selectedProjection;
      if (projection) {
        const boundedId = (value) => {
          const text = String(value ?? "").trim();
          return /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u.test(text) ? text : "";
        };
        commandTrace?.recordBestEffort?.({
          commandId: traceCommandId,
          stage: "snapshot-selected-projection",
          outcome: "succeeded",
          transport: traceTransport,
          metadata: {
            action, source: projection.source, gate: projection.gate,
            provider: projection.provider, threadId: projection.threadId,
            streamId: projection.streamId, turnId: projection.turnId,
            clientUserMessageId: projection.clientUserMessageId,
            entryRunning: projection.entryRunning,
            providerStartPresent: projection.providerStartPresent,
            snapshotVersion: boundedId(snapshot.version),
            serverReleaseId: boundedId(snapshot.server?.process?.releaseId),
          },
        });
      }
      responseSpan?.finish?.({
        outcome: "succeeded",
        metadata: {
          hubReceiveToResponseMs: Math.max(0, Date.now() - receivedAtMs),
          handlerToResponseMs: Math.max(0, Date.now() - handlerEnteredAtMs),
        },
      });
      return result;
    } catch (error) {
      if (ordinaryVoiceFrame) commandTrace?.recordBestEffort?.({
        commandId: resolvedParams.id, stage: "voice-dictation-frame-failed", outcome: "failed",
        transport: traceTransport, monotonicDurationMs: Math.max(0, Date.now() - handlerEnteredAtMs),
      });
      responseSpan?.finish?.({
        outcome: "failed",
        metadata: {
          hubReceiveToResponseMs: Math.max(0, Date.now() - receivedAtMs),
          handlerToResponseMs: Math.max(0, Date.now() - handlerEnteredAtMs),
          failed: true,
        },
      });
      throw error;
    }
  }

  return {
    handleDesktopControl,
    serializeDesktopMutation,
    pruneDesktopControlReceipts: () => receipts?.pruneInterrupted?.(),
    forgetDesktopControl: (commandId) => receipts?.forget(commandId) ?? Promise.resolve(false),
    close: () => receipts?.close?.(),
  };
}
