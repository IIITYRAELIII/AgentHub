import { codexAssistantResponseProjection, restoreCodexCitationBatchReferences } from "../../domain/codex-response-annotation.mjs";
import { codexAgentMessageCitationBatchMarkers } from "../../providers/codex/codex-agent-message-reducer.mjs";
import { VOICE_INPUT_LANGUAGES } from "../../domain/voice-input-language.mjs";
import { responseAnnotationFields } from "../../domain/response-annotation-prompt.mjs";
import { turnActivityPreview } from "../../domain/run-activity.mjs";
import { providerConnectionView } from "../../domain/provider-turn-connection.mjs";
import { OPEN_CODE_MODEL, OPEN_CODE_MODEL_LABEL } from "../../providers/opencode/opencode-server.mjs";
import { receiptHasAttachmentCaption, receiptUserDisplay, receiptUserOrigin, userDisplayText } from "../../domain/user-message-display.mjs";
import { createHash } from "node:crypto";
import { addAnswerIdentity, includeQuestionAnswers as attachQuestionAnswers } from "./desktop-question-answers.mjs";
import {
  dashboardStartPrompt,
  displayUserPrompt,
  exactTurnReceiptBindings,
  userTaskReferencePromptDetails,
} from "../../application/task-history.mjs";
import { isClaudeCompactionRun } from "../../domain/claude-context-maintenance.mjs";
import {
  confirmedInterstreamOrigin,
  interstreamOriginAuthor,
  isInterstreamOnlyTurn,
  normalizeInterstreamOrigin,
  sameInterstreamOrigin,
  trustedInterstreamMessageDetails,
} from "../../domain/interstream-message.mjs";
import { projectUserMessageAttachments } from "../../domain/task-board-task.mjs";
import { taskDisplayTitle } from "../../domain/task-display-title.mjs";
import { taskOccupancyIdentity, taskRunIsActive } from "../../domain/task-runs.mjs";
import { claudeModelOptions } from "../../domain/agent-runtime-settings.mjs";
import { presentContextUsageBreakdown } from "../../domain/context-usage-breakdown.mjs";
import { restartUiProjection } from "../../domain/maintenance-operation.mjs";
import { deferredLaunchWaitReason } from "../../application/deferred-input-controller.mjs";
import { deferredInputText, PROVIDER_STEER_UNSUPPORTED_ERROR_CODE } from "../../domain/deferred-input.mjs";
import { createSnapshotCollectionDelta } from "./snapshot-collection-delta.mjs";
import { deferredInputAttachments } from "./deferred-input-presentation-service.mjs";

const TRACE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u;
const traceId = (value) => {
  const text = String(value ?? "").trim();
  return TRACE_ID.test(text) ? text : "";
};

function isConfirmedIntakeRejection(result) {
  if (result.rejected !== true || result.accepted !== false
    || (result.commandState != null && result.commandState !== "failed")
    || result.providerAccepted || result.providerAcceptedAt || result.started || result.startedAt
    || result.deliveredAt || result.runId || result.turnId || result.completed || result.cancelled
    || result.pending || result.deferred || result.queued || result.dispatching || result.steered
    || result.steerPending || result.unknown || result.uncertain || result.attentionRequired || result.paused
    || result.providerEffectOutcome === "unknown") return false;
  // Older receipts kept only this exact error from the pre-insert capacity check.
  // A generic controller rejection can also follow an unconfirmed dispatch.
  return result.deliveryOutcome == null
    ? /^durable message command capacity is exhausted \([1-9]\d*\)$/u.test(result.error ?? "")
    : result.deliveryOutcome === "not-sent";
}

function queueConflictProjection(reason, restartAdmissionClosed) {
  return reason === "runtime-restart" && !restartAdmissionClosed() ? "queue-backlog" : reason;
}

function deferredWaitProjection(item, restartAdmissionClosed) {
  const waitReason = item.waitReason ?? deferredLaunchWaitReason(item.lastError);
  const currentWait = waitReason === "runtime-restart" && !restartAdmissionClosed() ? null : waitReason;
  return {
    ...(currentWait ? { waitReason: currentWait } : {}),
    conflictKind: queueConflictProjection(item.conflictKind, restartAdmissionClosed) ?? null,
    ...(item.manualOpenCodeSteer ? { manualOpenCodeSteer: true } : {}),
    lastError: waitReason ? null : item.lastError ?? null,
  };
}

export function workspaceBindingForTask(task, workspaces) {
  const streamId = String(task?.streamId ?? "").trim();
  const provider = String(task?.provider ?? "");
  const threadId = String(task?.threadId ?? "");
  if (!streamId && (!provider || !threadId)) return {};
  const matches = [];
  for (const workspace of workspaces ?? []) {
    for (const stream of workspace?.streams ?? []) {
      const streamMatches = streamId
        ? String(stream?.id ?? "") === streamId
        : (stream.threads ?? []).some((candidate) => (
          String(candidate?.provider ?? "") === provider
          && String(candidate?.threadId ?? candidate?.id ?? "") === threadId
        ));
      if (!streamMatches) continue;
      matches.push({ workspace, stream });
    }
  }
  if (matches.length !== 1) return {};
  const { workspace, stream } = matches[0];
  const thread = (stream.threads ?? []).find((candidate) => (
    String(candidate?.provider ?? "") === provider
    && String(candidate?.threadId ?? candidate?.id ?? "") === threadId
  ));
  return workspaceThreadBinding(workspace, stream, thread);
}

function workspaceThreadBinding(workspace, stream, thread) {
  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    workspaceKind: workspace.kind,
    streamId: stream.id,
    streamName: stream.name ?? null,
    streamDisplayName: stream.displayName ?? "",
    streamOrdinal: Number(stream.ordinal) || 1,
    threadPosition: Number(thread?.position) || 1,
  };
}

function isBoundOpenCodeHead(thread) {
  return thread?.provider === "opencode" && Boolean(thread.threadId && thread.projectRoot);
}

function deferredMessageProjection(item, deferred, receipts) {
  const receipt = receipts.forMessage?.(item);
  // An accepted inbox can outlive the recent-receipt window. Carry the
  // same annotation fields as native history on the exact inbox itself.
  const inbox = item.clientUserMessageId && deferred.hasDurableSteerInbox?.(item) ? {
    steerInbox: {
      runId: item.steerTargetRunId,
      turnId: item.steerTargetTurnId,
      nativeMessageId: item.nativeSteerMessageId,
      dispatchedAt: item.dispatchingAt,
      ...responseAnnotationFields(item, deferredInputText(item.input), receipt?.result),
    },
  } : {};
  const display = receiptUserDisplay(receipt, item);
  const annotationCount = receipt?.result?.responseAnnotations?.length;
  const annotationCaption = display && annotationCount > 0
    && receipt.result.responseAnnotationRequest === ""
    && display.text === `Аннотации к ответу: ${annotationCount}`;
  const rawText = display?.text ?? deferred.editableText?.(item.input) ?? deferred.inputPreview(item.input);
  const rawPreview = display?.text ?? deferred.inputPreview(item.input);
  const identity = {
    origin: item.messageOrigin,
    clientUserMessageId: item.clientUserMessageId,
  };
  if (display && receipt.result.displayTextKind === "interstream-body") {
    const origin = confirmedInterstreamOrigin("", identity);
    return {
      ...inbox,
      text: rawText,
      preview: rawPreview,
      ...(sameInterstreamOrigin(origin, receiptUserOrigin(receipt, item))
        ? { author: interstreamOriginAuthor(origin), origin }
        : {}),
    };
  }
  const textInterstream = trustedInterstreamMessageDetails(rawText, identity);
  const previewInterstream = trustedInterstreamMessageDetails(rawPreview, identity);
  const origin = confirmedInterstreamOrigin(rawText, identity)
    && confirmedInterstreamOrigin(rawPreview, identity);
  return {
    ...inbox,
    text: displayUserPrompt(textInterstream?.text ?? rawText),
    preview: displayUserPrompt(previewInterstream?.text ?? rawPreview),
    ...(annotationCaption ? { annotationCaption: true } : {}),
    ...(origin ? { author: interstreamOriginAuthor(origin), origin } : {}),
  };
}

function liveReceiptBody(receipt, display, identity, observedOrigin, sourceText) {
  if (!display || receipt.result.displayTextKind !== "interstream-body") return null;
  const origin = confirmedInterstreamOrigin("", {
    origin: receiptUserOrigin(receipt, identity),
    clientUserMessageId: identity.clientUserMessageId,
  });
  const compatible = origin && (!observedOrigin || sameInterstreamOrigin(origin, observedOrigin))
    && (sourceText === display.text || confirmedInterstreamOrigin(sourceText, {
      origin, clientUserMessageId: identity.clientUserMessageId,
    }));
  return { text: display.text, origin: compatible ? origin : null };
}

export function deferredPendingInputSnapshot(item, deferred, receipts, taskTitle = item?.taskTitle ?? null,
  restartAdmissionClosed = () => true) {
  const waitProjection = deferredWaitProjection(item, restartAdmissionClosed);
  return {
    id: item.id,
    state: item.manualAction === "steer" || item.manualOpenCodeSteer ? "steering" : "pending",
    ...(item.manualAction !== "steer" && waitProjection.lastError ? { attentionRequired: true } : {}),
    provider: item.provider,
    threadId: item.threadId,
    streamId: item.streamId ?? null,
    taskTitle,
    clientUserMessageId: item.clientUserMessageId ?? null,
    ...(item.clientProjectionIntent ? { clientProjectionIntent: item.clientProjectionIntent } : {}),
    ...deferredMessageProjection(item, deferred, receipts),
    annotations: deferred.responseAnnotations?.(item.input) ?? [],
    allowForce: item.allowForce === true,
    ...(item.conflictKind === "message-steer"
      && (item.lastErrorCode === "ERR_PROVIDER_STEER_NOT_DELIVERED"
        || item.lastErrorCode === PROVIDER_STEER_UNSUPPORTED_ERROR_CODE)
      ? { queueAfterTurnAvailable: true }
      : {}),
    ...waitProjection,
    attempts: Number(item.attempts) || 0,
    createdAt: item.createdAt ?? null,
    attachments: deferredInputAttachments(item, deferred.describeAttachments),
  };
}

export function createDesktopSnapshotFactory({
  clock,
  context,
  runs,
  tasks,
  catalog,
  selection,
  settings,
  deferred,
  receipts = {},
  pins = {},
  approvals,
  restart,
  exchangeRates,
  maintenance = {},
  backgroundVisibility = () => null,
  telemetry = {},
  board = {},
  server = {},
  commandTrace = null,
  readState = null,
  hasHistoryAnnotationCommand = null,
  revision = null,
  monotonicNow = () => performance.now(),
  warn,
}) {
  const versionCache = new Map();

  function withLiveAnswers(response, tasks, maxBytes, snapshotStartedAt, knownKeys) {
    if (!approvals.readAnswers) return response;
    const delta = response.collectionDeltas?.conversations;
    if (delta && !delta.reset && !delta.upserts?.length) return response;
    const identities = new Map();
    for (const { run, streamId } of delta?.upserts ?? tasks) {
      if (!run) continue;
      const target = { provider: run.provider, threadId: run.threadId, streamId };
      addAnswerIdentity(identities, target, run.clientUserMessageId);
      for (const item of run.userMessages ?? []) {
        if (item.role === "user") addAnswerIdentity(identities, target, item.clientUserMessageId);
      }
    }
    // A collection version says nothing about which optional forms fit on
    // this client. Only the requesting browser can confirm a cached answer.
    if (identities.size && Array.isArray(knownKeys) && knownKeys.length) {
      const known = new Set(knownKeys);
      for (const [key, { provider, threadId, streamId, clientUserMessageId }] of identities) {
        if (known.has(JSON.stringify([provider, threadId, streamId ?? "", clientUserMessageId]))) identities.delete(key);
      }
    }
    if (identities.size) {
      const started = monotonicNow();
      const timing = response.snapshotTiming;
      // Reserve space for both elapsed times before budgeting optional forms.
      timing.totalMs = timing.liveAnswersMs = Number.MAX_SAFE_INTEGER;
      try {
        const spare = Math.min(maxBytes, 3_500_000) - Buffer.byteLength(JSON.stringify(response));
        attachQuestionAnswers(response, identities, spare, approvals.readAnswers);
      } catch {
        warn?.("Live answer projection unavailable");
      } finally {
        const end = monotonicNow();
        timing.liveAnswersMs = Math.round((end - started) * 10) / 10;
        timing.totalMs = Math.round((end - snapshotStartedAt) * 10) / 10;
      }
    }
    return response;
  }
  const conversationDelta = createSnapshotCollectionDelta({
    keyOf: (item) => [item?.streamId, item?.provider, item?.threadId].join("\u0000"),
    reuseItems: true,
  });
  const workspaceDelta = createSnapshotCollectionDelta({ keyOf: (item) => item?.id });
  const boardTaskDelta = createSnapshotCollectionDelta({ keyOf: (item) => item?.id });
  const messageReceiptDelta = createSnapshotCollectionDelta({
    keyOf: (item) => [item?.provider, item?.threadId, item?.clientUserMessageId].join("\u0000"),
  });
  const messagePinDelta = createSnapshotCollectionDelta({ keyOf: (item) => item?.id });
  let catalogRefresh = null;
  let boardStateCache = null;
  let boardStateRead = null;

  function boardRevision() {
    try {
      const value = board.snapshotRevision;
      return value == null ? "" : String(value);
    } catch (error) {
      warn?.("Cannot read TaskBoard snapshot revision:", error.message);
      return "";
    }
  }

  async function readBoardSnapshot(revision) {
    // This token belongs to the main connection. Read it before dispatch so
    // it never acknowledges a catalog change newer than the worker snapshot.
    const catalogRevision = board.catalogRevision ?? null;
    const result = board.readBoard ? await board.readBoard() : {
      board: {
        workspaceFolders: board.workspaceFolderCatalog?.() ?? null,
        workspaces: board.workspaces?.() ?? catalog.hierarchy?.() ?? [],
        archivedWorkspaces: board.archivedWorkspaces?.() ?? [],
        boardTasks: board.snapshot?.({ compactPresentation: true }) ?? [],
        boardLayout: board.layout?.() ?? { columnOrder: [], notesComment: "" },
      },
      workMs: 0,
    };
    const changed = revision !== boardRevision();
    const state = { ...result.board, catalogRevision, sourceVersion: changed ? "" : revision };
    if (state.sourceVersion) boardStateCache = state;
    return { state, changed, workMs: result.workMs };
  }

  function readSharedBoardSnapshot() {
    const revision = boardRevision();
    if (revision && boardStateCache?.sourceVersion === revision) {
      return { state: boardStateCache, changed: false, workMs: 0 };
    }
    boardStateRead ??= readBoardSnapshot(revision).finally(() => { boardStateRead = null; });
    return boardStateRead;
  }

  async function boardSnapshotState() {
    const first = await readSharedBoardSnapshot();
    if (!first.changed) return { ...first, revisionRetries: 0 };
    // Refresh once after a racing commit. Each read is already coherent, so
    // another commit can prevent cache reuse but cannot hold up publication.
    const next = await readSharedBoardSnapshot();
    return { state: next.state, workMs: first.workMs + next.workMs, revisionRetries: 1 };
  }

  function catalogActiveRun(entry, lastMessage) {
    if (entry?.running !== true) return null;
    const provider = String(entry.provider ?? "").trim();
    const threadId = String(entry.threadId ?? "").trim();
    if (!provider || !threadId) return null;
    const turnId = String(entry.turnId ?? "").trim();
    if (provider.toLowerCase() === "codex" && !turnId) return null;
    const lastActivityAtMs = Number(entry.lastActivityAtMs);
    const startedAtMs = Date.parse(String(entry.startedAt ?? ""));
    const lastAnswerAtMs = Date.parse(String(lastMessage?.updatedAt ?? ""));
    const catalogActivityAtMs = Math.max(
      Number.isFinite(lastActivityAtMs) ? lastActivityAtMs : 0,
      Number.isFinite(startedAtMs) ? startedAtMs : 0,
    );
    if (!turnId && catalogActivityAtMs > 0 && lastAnswerAtMs >= catalogActivityAtMs) return null;
    const lastMeaningfulProgressAt = Number.isFinite(lastActivityAtMs) && lastActivityAtMs > 0
      ? new Date(lastActivityAtMs).toISOString()
      : entry.startedAt ?? null;
    // Provider discovery can observe the current Thread before the external-run
    // watcher has replaced a pre-rebirth registry entry keyed by the same
    // Stream. Keep the snapshot contract coherent during that window: a task
    // advertised as running must still have a current-binding live projection.
    return {
      id: `catalog:${provider}:${threadId}`,
      turnId: turnId || null,
      provider,
      projectRoot: entry.projectRoot,
      threadId,
      status: "running",
      observer: true,
      activityUnknown: entry.activityUnknown === true,
      executionOwner: entry.executionOwner ?? null,
      model: entry.model ?? null,
      progressStage: String(entry.stage ?? "").trim() || "Ход выполняется",
      promptPreview: "",
      userMessages: [],
      progressReasoning: "",
      responseText: "",
      responseItems: [],
      startedAt: entry.startedAt ?? null,
      lastMeaningfulProgressAt,
      activities: [],
      activityGroups: [],
    };
  }

  function scheduleCatalogRefresh(force) {
    if (catalogRefresh) return;
    catalogRefresh = Promise.resolve()
      .then(() => catalog.refresh({ force }))
      .catch((error) => {
        warn("Cannot refresh desktop task catalog in background:", error.message);
      })
      .finally(() => {
        catalogRefresh = null;
      });
  }

  function versionCacheKey({ accountId, compactSnapshot, snapshotProtocol, readyAnswerSummary }) {
    return [
      String(accountId ?? ""),
      compactSnapshot === true ? "compact" : "full",
      Number(snapshotProtocol) >= 4 ? "v4" : "v3",
      readyAnswerSummary ? "summary" : "queue",
    ].join("\u0000");
  }

  async function sourceRevision(params) {
    if (typeof revision !== "function") return null;
    try {
      const value = await revision(params);
      if (value == null) return null;
      return String(value);
    } catch (error) {
      warn?.("Cannot read desktop snapshot revision:", error.message);
      return null;
    }
  }

  function desktopMessageReceiptSnapshot(requestedIds, background, restartAdmissionClosed) {
    const addressed = requestedIds.map(id => receipts.forCommand?.(id)).filter(Boolean);
    const exactReceipts = new Map((receipts.recent?.() ?? []).slice(-100)
      .map(receipt => [receipt.clientUserMessageId, receipt]));
    for (const receipt of addressed) exactReceipts.set(receipt.clientUserMessageId, receipt);
    return [...exactReceipts.values()].flatMap((receipt) => {
      const provider = String(receipt?.provider ?? "").trim();
      const threadId = String(receipt?.threadId ?? "").trim();
      const clientUserMessageId = String(receipt?.clientUserMessageId ?? "").trim();
      const result = receipt?.result;
      if (!provider || !threadId || !clientUserMessageId || !result
          || background?.({ provider, threadId, streamId: result.streamId })) return [];
      const reason = queueConflictProjection(result.reason, restartAdmissionClosed);
      const displayText = String(result.displayText ?? "");
      const identity = { origin: result.origin, clientUserMessageId };
      // Older receipts stored the provider envelope in the display field.
      const literalBody = result.displayTextKind === "interstream-body";
      const envelope = !literalBody && result.origin ? trustedInterstreamMessageDetails(displayText, identity) : null;
      const receiptOrigin = envelope?.origin ?? confirmedInterstreamOrigin(literalBody ? "" : displayText, identity);
      const receiptAuthor = receiptOrigin
        ? interstreamOriginAuthor(receiptOrigin) || String(result.author ?? "").trim()
        : "";
      return [{
        provider,
        threadId,
        clientUserMessageId,
        ...(String(result.streamId ?? "").trim()
          ? { streamId: String(result.streamId).trim() }
          : {}),
        ...(String(result.clientProjectionIntent ?? "").trim()
          ? { clientProjectionIntent: String(result.clientProjectionIntent).trim() }
          : {}),
        createdAt: receipt.createdAt ?? null,
        commandState: result.commandState ?? null,
        submittedAt: result.submittedAt ?? receipt.createdAt ?? null,
        startedAt: result.startedAt ?? result.deliveredAt ?? null,
        completedAt: result.completedAt ?? null,
        terminalRevision: result.terminalRevision ?? null,
        providerAccepted: result.providerAccepted === true,
        accepted: result.accepted === true,
        deferred: result.deferred === true,
        queued: result.queued === true,
        dispatching: result.dispatching === true,
        steered: result.steered === true,
        cancelled: result.cancelled === true,
        rejected: result.rejected === true,
        ...(isConfirmedIntakeRejection(result) ? { intakeRejected: true } : {}),
        failed: result.failed === true,
        completed: result.completed === true,
        unknown: result.unknown === true,
        attentionRequired: result.attentionRequired === true,
        paused: result.paused === true,
        ...(typeof reason === "string" && reason ? { reason } : {}),
        id: result.id ?? null,
        runId: result.runId ?? null,
        turnId: result.turnId ?? null,
        ...(result.steered === true && result.nativeMessageId ? { nativeMessageId: result.nativeMessageId } : {}),
        deliveredAt: result.deliveredAt ?? null,
        message: reason !== result.reason ? null : result.message ?? null,
        displayText: envelope?.text ?? displayText,
        ...(receiptHasAttachmentCaption(receipt, { provider, threadId, clientUserMessageId }) ? { attachmentCaption: true } : {}),
        // The receipt leaves this owner already confirmed: a raw stored origin
        // that its own message cannot confirm never reaches the client, so every
        // surface downstream shares one trust rule instead of re-deriving it.
        ...(receiptOrigin ? { author: receiptAuthor, origin: receiptOrigin } : {}),
        responseAnnotations: Array.isArray(result.responseAnnotations)
          ? result.responseAnnotations.map((item) => ({ ...item }))
          : [],
        responseAnnotationRequest: displayUserPrompt(result.responseAnnotationRequest),
        attachments: Array.isArray(result.attachments)
          ? result.attachments.map((attachment) => ({ ...attachment }))
          : [],
      }];
    });
  }

  function deferredTaskTitle(item) {
    const entry = catalog.entries().find((candidate) => (
      (item.streamId && candidate.streamId === item.streamId)
      || (candidate.provider === item.provider && candidate.threadId === item.threadId)
    ));
    return taskDisplayTitle(entry, item.taskTitle);
  }

  function desktopContextSnapshot(thread, turn = "", fallbackUsage = null) {
    const usage = context.latestUsage(thread, turn) ?? fallbackUsage;
    const compaction = context.compactionFor(String(thread ?? "")) ?? null;
    if (!usage && !compaction) return null;
    const windowTokens = Math.max(0, Number(usage?.modelContextWindow) || 0);
    const compactionStartedAtMs = Date.parse(String(compaction?.startedAt ?? "")) || 0;
    const usageUpdatedAtMs = Date.parse(String(usage?.updatedAt ?? "")) || 0;
    const boundaryMs = Date.parse(String(compaction?.compactedAt ?? compaction?.completedAt ?? "")) || compactionStartedAtMs;
    const completedCompaction = compaction?.status === "completed";
    const freshExact = usage?.provisional !== true && usageUpdatedAtMs > boundaryMs;
    const estimatedAfter = completedCompaction && !freshExact
      && compaction?.measurementStatus === "completed" && compaction?.measurementKind === "estimated"
      && compaction.afterPercent != null && Number.isFinite(Number(compaction.afterPercent));
    const staleUsage = completedCompaction && !freshExact && !estimatedAfter;
    const usedTokens = estimatedAfter && windowTokens
      ? Math.round((Number(compaction.afterPercent) / 100) * windowTokens)
      : staleUsage ? null : usage?.usedTokens ?? null;
    const percent = estimatedAfter ? Number(compaction.afterPercent)
      : usedTokens !== null && windowTokens ? Math.min(100, (Number(usedTokens) / windowTokens) * 100) : null;
    return {
      usedTokens,
      modelContextWindow: windowTokens,
      percent,
      estimated: estimatedAfter || (!completedCompaction && usage?.provisional === true),
      turnId: usage?.turnId ?? compaction?.turnId ?? null,
      updatedAt: usage?.updatedAt ?? null,
      compacting: context.isCompacting(String(thread ?? "")),
      compaction,
      usagePending: !completedCompaction && (!usage || usage?.provisional === true),
      breakdown: staleUsage ? null : (() => {
        const breakdown = presentContextUsageBreakdown({
          breakdown: estimatedAfter ? null : usage?.breakdown,
          provider: usage?.provider,
          usedTokens: usedTokens ?? 0,
          modelContextWindow: windowTokens,
        });
        return estimatedAfter && breakdown
          ? { ...breakdown, note: "Предварительная оценка провайдера после свёртки." }
          : breakdown;
      })(),
    };
  }

  function desktopRunSnapshot(run, { operationKind = "" } = {}) {
    if (!run) return null;
    const explicitRootId = String(run.clientUserMessageId ?? "").trim();
    const runUserMessages = Array.isArray(run.userMessages) ? run.userMessages : [];
    const turnReceiptsValue = receipts.forTurn?.({
      provider: run.provider,
      threadId: run.threadId,
      turnId: run.turnId,
    });
    const turnReceipts = Array.isArray(turnReceiptsValue) ? turnReceiptsValue
      : turnReceiptsValue ? [turnReceiptsValue] : [];
    const turnReceiptBindings = exactTurnReceiptBindings(runUserMessages, turnReceipts);
    const findReceipt = (identity) => receipts.forMessage?.(identity)
      ?? turnReceipts.find((receipt) => receipt?.clientUserMessageId === identity.clientUserMessageId);
    const promptReceipt = explicitRootId ? findReceipt(run) : null;
    const assignment = dashboardStartPrompt(run.rawPrompt || run.promptPreview, run, (identity) => (
      (explicitRootId ? promptReceipt : findReceipt(identity)) ?? receipts.forCommand?.(identity.clientUserMessageId)
    ));
    const rootClientUserMessageId = explicitRootId || assignment?.clientUserMessageId || "";
    const promptDisplay = receiptUserDisplay(promptReceipt, run);
    const promptBody = liveReceiptBody(promptReceipt, promptDisplay, run, run.messageOrigin, run.promptPreview);
    const promptText = promptDisplay?.text ?? run.promptPreview;
    const promptIdentity = {
      origin: run.messageOrigin,
      clientUserMessageId: run.clientUserMessageId,
    };
    const acceptedPromptAttachments = promptReceipt?.result?.attachments;
    const projectedPromptAttachments = projectUserMessageAttachments(
      acceptedPromptAttachments,
      Array.isArray(acceptedPromptAttachments) ? acceptedPromptAttachments
        : Array.isArray(run.messageAttachments) ? run.messageAttachments : [],
      Array.isArray(acceptedPromptAttachments) ? [] : userTaskReferencePromptDetails(run.promptPreview)?.references ?? [],
    );
    const promptAttachments = assignment
      ? projectUserMessageAttachments(undefined, projectedPromptAttachments, assignment.references)
      : projectedPromptAttachments;
    const promptOrigin = assignment?.origin
      ?? (promptBody ? promptBody.origin : confirmedInterstreamOrigin(promptText, promptIdentity));
    const prompt = assignment?.text ?? promptBody?.text ?? displayUserPrompt(
      trustedInterstreamMessageDetails(promptText, promptIdentity)?.text ?? promptText,
    );
    const responseItems = (Array.isArray(run.responseItems) ? run.responseItems : [])
      .filter((item) => String(item?.id ?? "") === String(run.responseItemId ?? ""));
    const responseItem = responseItems[0];
    const exactResponseItem = responseItems.length === 1 && run.provider === "codex" && run.turnId && run.responseItemId
      && responseItem?.turnId === run.turnId && responseItem.text === run.responseText
      && ["final", "final_answer", "finalAnswer"].includes(responseItem.phase) ? responseItem : null;
    const exactItemReferences = exactResponseItem?.responseAnnotationReferences ?? null;
    // The exact native item owns the marker positions and batches for its body.
    const authoritativeEmpty = responseItem?.status === "completed" && exactItemReferences?.length === 0;
    const responseReferences = exactItemReferences?.length || authoritativeEmpty ? exactItemReferences
      : run.responseAnnotationReferences ?? responseItem?.responseAnnotationReferences;
    const responseProjection = codexAssistantResponseProjection(run.responseText, responseReferences);
    const projectedReferences = exactResponseItem
      ? restoreCodexCitationBatchReferences(responseProjection.responseAnnotationReferences,
        codexAgentMessageCitationBatchMarkers(exactResponseItem), clientUserMessageId =>
          runUserMessages.some(message => message.role === "user" && message.clientUserMessageId === clientUserMessageId)
          || hasHistoryAnnotationCommand?.({ provider: run.provider, threadId: run.threadId, clientUserMessageId }))
      : responseProjection.responseAnnotationReferences;
    return {
      id: run.id,
      turnId: run.turnId ?? null,
      provider: run.provider,
      threadId: run.threadId,
      taskTitle: runs.titleFor(run),
      status: run.status,
      ...(run.activeSteerAvailable === true ? { activeSteerAvailable: true } : {}),
      ...(run.activityUnknown === true ? { activityUnknown: true } : {}),
      ...(operationKind ? { operationKind } : {}),
      observer: run.observer === true,
      executionOwner: run.executionOwner ?? null,
      runtime: run.appServer ?? null,
      model: run.model ?? null,
      reasoning: run.reasoning ?? null,
      stage: String(run.progressStage ?? "Выполняется…"),
      ...(run.providerStart ? { providerStart: structuredClone(run.providerStart) } : {}),
      ...(isInterstreamOnlyTurn(run) ? { interstreamOnly: true } : {}),
      prompt,
      ...(!assignment && receiptHasAttachmentCaption(promptReceipt, run) ? { promptAttachmentCaption: true } : {}),
      ...(promptOrigin ? {
        promptAuthor: interstreamOriginAuthor(promptOrigin),
        promptOrigin,
      } : {}),
      attachments: promptAttachments,
      userMessages: runUserMessages.flatMap((message, index) => {
        const rawText = String(message?.text ?? "");
        const role = message?.role === "agent" && message?.kind === "subagent" ? "agent" : "user";
        const turnReceipt = role === "user" ? turnReceiptBindings.get(index) ?? null : null;
        const clientUserMessageId = String(
          message.clientUserMessageId
            ?? turnReceipt?.clientUserMessageId
            ?? "",
        ).trim();
        const displayIdentity = { provider: run.provider, threadId: run.threadId, clientUserMessageId };
        const receipt = role === "user" && clientUserMessageId
          ? receipts.forMessage?.(displayIdentity) ?? turnReceipt
          : null;
        // The provider echo carries the origin only after the run enrichment
        // settles. Until then the exact receipt of this message is the
        // authoritative source, so the first frame already names its author and
        // renders the body instead of the raw transport envelope.
        const observedOrigin = message?.origin ?? message?.messageOrigin;
        const rootUserMessage = role === "user"
          && clientUserMessageId === rootClientUserMessageId;
        const ownsRootAttachments = rootUserMessage && clientUserMessageId && message.turnUserSlot !== "steer";
        const rootAssignment = ownsRootAttachments
          ? dashboardStartPrompt(rawText, { ...displayIdentity, turnId: run.turnId,
            messageOrigin: observedOrigin ?? assignment?.origin }, () => receipt)
            ?? (assignment && (!observedOrigin || sameInterstreamOrigin(observedOrigin, assignment.origin))
              && (!rawText || rawText === assignment.text) ? assignment : null)
          : null;
        const directOrigin = observedOrigin ?? receiptUserOrigin(receipt, displayIdentity)
          ?? (rootUserMessage && clientUserMessageId ? promptOrigin : null);
        const display = receiptUserDisplay(receipt, displayIdentity);
        const body = liveReceiptBody(receipt, display, displayIdentity, observedOrigin, rawText);
        const displayText = role === "user"
          ? display?.text ?? userDisplayText(message.userDisplay, displayIdentity) ?? rawText
          : rawText;
        const interstream = role === "user" && !body
          ? trustedInterstreamMessageDetails(displayText, { origin: directOrigin, clientUserMessageId })
          : null;
        const origin = rootAssignment?.origin ?? (role === "user"
          ? body ? body.origin : confirmedInterstreamOrigin(displayText, { origin: directOrigin, clientUserMessageId })
          : normalizeInterstreamOrigin(directOrigin));
        const text = rootAssignment?.text ?? (role === "user"
          ? body?.text ?? displayUserPrompt(interstream?.text ?? displayText)
          : rawText.trim());

        const rootAttachments = ownsRootAttachments ? promptAttachments : [];
        const messageAttachments = role === "user" && Array.isArray(message.attachments) ? message.attachments : [];
        const receiptAttachments = receipt?.result?.attachments;
        const acceptedAttachments = Array.isArray(receiptAttachments) ? receiptAttachments
          : ownsRootAttachments ? acceptedPromptAttachments : undefined;
        const messageTaskReferences = role === "user" && !Array.isArray(acceptedAttachments)
          ? userTaskReferencePromptDetails(rawText)?.references ?? [] : [];
        const projectedAttachments = projectUserMessageAttachments(
          acceptedAttachments,
          Array.isArray(acceptedAttachments) ? acceptedAttachments
            : rootAttachments.length ? rootAttachments : messageAttachments,
          messageAttachments, messageTaskReferences,
        );
        const attachments = rootAssignment
          ? projectUserMessageAttachments(undefined, projectedAttachments, rootAssignment.references)
          : projectedAttachments;
        if (!text && !attachments.length) return [];
        return [{
          itemId: String(message.itemId ?? ""),
          clientUserMessageId,
          ...(run.provider === "opencode" && role === "user" && message.turnUserSlot === "steer" ? { turnUserSlot: "steer" } : {}),
          ...(String(message.sourceOccurrenceId ?? "").trim()
            ? { sourceOccurrenceId: String(message.sourceOccurrenceId).trim() }
            : {}),
          role,
          text,
          ...(role === "user" && !rootAssignment && receiptHasAttachmentCaption(receipt, displayIdentity)
            ? { attachmentCaption: true } : {}),
          ...(message?.kind || origin
            ? { kind: message?.kind ? String(message.kind) : "interstream" }
            : {}),
          ...(message?.agentThreadId ? { agentThreadId: String(message.agentThreadId) } : {}),
          ...(message?.model ? { model: String(message.model) } : {}),
          ...((interstreamOriginAuthor(origin) || String(message.author ?? "").trim())
            ? { author: interstreamOriginAuthor(origin) || String(message.author).trim() }
            : {}),
          ...(origin ? { origin } : {}),
          ...(role === "user"
            ? responseAnnotationFields(message, interstream?.text ?? rawText, receipt?.result) : {}),
          ...(rootUserMessage ? {
            submittedAt: message.submittedAt ?? run.submittedAt ?? receipt?.createdAt ?? message.time ?? run.startedAt ?? null,
            startedAt: message.startedAt ?? run.startedAt ?? null,
          } : role === "user" ? {
            submittedAt: message.submittedAt ?? receipt?.createdAt ?? message.time ?? null,
          } : {}),
          time: rootUserMessage
            ? message.submittedAt ?? run.submittedAt ?? receipt?.createdAt ?? message.time ?? run.startedAt ?? null
            : role === "user"
              ? message.submittedAt ?? receipt?.createdAt ?? message.time ?? null
              : message.time ?? run.startedAt ?? null,
          attachments,
        }];
      }),
      progress: String(run.progressReasoning ?? ""),
      response: responseProjection.text,
      responseAttachments: Array.isArray(run.responseAttachments)
        ? run.responseAttachments.map((attachment) => ({ ...attachment }))
        : [],
      ...(responseProjection.text.trim() && !["analysis", "commentary", "reasoning", "partial_answer"].includes(responseItem?.phase)
        && (projectedReferences.length || authoritativeEmpty)
        ? {
          responseAnnotationReferences: projectedReferences,
        }
        : {}),
      ...(responseItem?.phase ? { responsePhase: String(responseItem.phase) } : {}),
      ...(run.provider === "codex" && run.turnId && run.responseItemId && responseItem?.turnId === run.turnId
        && responseItem.status === "completed" && responseItem.textComplete !== false
        && ["final", "final_answer", "finalAnswer"].includes(responseItem.phase)
        && responseProjection.text.trim() ? { responseFinalItemCompleted: true } : {}),
      clientUserMessageId: rootClientUserMessageId || null,
      submittedAt: run.submittedAt ?? runUserMessages[0]?.submittedAt ?? runUserMessages[0]?.time ?? run.startedAt ?? null,
      responseItemId: run.responseItemId ?? null,
      startedAt: run.startedAt ?? null,
      providerConnection: providerConnectionView(run),
      lastActivityAt: run.lastMeaningfulProgressAt ?? run.progressHeartbeatAt ?? run.startedAt ?? null,
      ...turnActivityPreview(run),
      context: desktopContextSnapshot(run.threadId, run.turnId),
    };
  }

  // `thread/compact/start` may wake a previously resumed Codex thread long
  // enough for the external-task watcher to manufacture an observer. That
  // observer is not a user turn when it belongs to a manual compaction or a
  // standalone automatic compaction with no prompt or answer. A real turn can
  // contain an automatic compaction, so keep it visible when user content is
  // present and hide only the maintenance-only observer.
  function isCompactionOnlyObserver(run, context) {
    const compaction = context?.compaction;
    if (
      run?.observer !== true
      || !String(compaction?.turnId ?? "").trim()
    ) return false;
    if (String(run.turnId ?? "").trim() !== String(compaction.turnId).trim()) return false;
    if (compaction.origin === "manual" || compaction.dedicatedProviderTurn === true) return true;
    return !String(run.promptPreview ?? "").trim()
      && !(Array.isArray(run.userMessages) && run.userMessages.some((message) => (
        String(message?.text ?? "").trim()
      )))
      && !String(run.responseText ?? "").trim();
  }

  function isInternalMaintenanceObserver(run, context) {
    if (!run) return false;
    return isCompactionOnlyObserver(run, context)
      || isClaudeCompactionRun(run);
  }

  function desktopTaskSnapshot(entry, {
    accountId = "", compactSnapshot = false, computeUnread = true, onProjection = null,
    backgroundThread = false,
  } = {}) {
    const displayTitle = taskDisplayTitle(entry);
    const task = {
      streamId: entry.streamId ?? null,
      provider: entry.provider,
      projectRoot: entry.projectRoot,
      threadId: entry.threadId,
    };
    const candidateRun = backgroundThread ? null : runs.forTask(task);
    const boundRun = candidateRun
      && String(candidateRun.provider ?? "") === String(entry.provider ?? "")
      && String(candidateRun.threadId ?? "") === String(entry.threadId ?? "")
      ? candidateRun
      : null;
    // Do not reuse a retained run from the previous Thread of this Stream.
    // When the catalog independently confirms that the new binding is active,
    // synthesize only the minimal current-binding projection until its observer
    // is registered. A matching terminal run remains authoritative and is not
    // converted back into an active one.
    const lastMessage = backgroundThread ? null : tasks.savedLastMessage(task);
    const savedAnswerTurnId = String(lastMessage?.turnId ?? "").trim();
    const catalogTurnId = String(entry.turnId ?? "").trim();
    const terminal = entry.catalogTerminal;
    const catalogTerminal = terminal?.provider === entry.provider && terminal?.threadId === entry.threadId
      && terminal?.turnId === catalogTurnId;
    const catalogTurnFinished = Boolean(catalogTurnId && (catalogTerminal || catalogTurnId === savedAnswerTurnId));
    const run = boundRun ?? (backgroundThread || catalogTurnFinished ? null : catalogActiveRun(entry, lastMessage));
    const context = backgroundThread ? null : desktopContextSnapshot(entry.threadId, run?.turnId, entry.contextUsage);
    const internalMaintenanceObserver = isInternalMaintenanceObserver(run, context);
    const runActive = taskRunIsActive(run);
    const runTurnId = String(run?.turnId ?? "").trim();
    const savedCompletionMatchesRun = Boolean(
      runActive
      && runTurnId
      && (savedAnswerTurnId === runTurnId || (catalogTerminal && catalogTurnId === runTurnId))
    );
    const visibleRun = internalMaintenanceObserver || !runActive || savedCompletionMatchesRun
      ? null
      : run;
    const selected = tasks.entryIsSelected(entry, selection.selectedTask());
    if (selected && typeof onProjection === "function") {
      onProjection({
        source: boundRun ? "registry-bound" : run ? "catalog-fallback" : "none",
        gate: internalMaintenanceObserver ? "maintenance"
          : !runActive ? "inactive" : savedCompletionMatchesRun ? "saved-same-turn" : "visible",
        provider: traceId(entry.provider),
        threadId: traceId(entry.threadId),
        streamId: traceId(entry.streamId),
        turnId: traceId(runTurnId || entry.turnId),
        clientUserMessageId: traceId(run?.clientUserMessageId),
        entryRunning: entry.running === true,
        providerStartPresent: Boolean(visibleRun?.providerStart),
      });
    }
    const unread = Boolean(
      computeUnread
      && accountId
      && lastMessage?.updatedAt
      && readState?.hasUnread?.({
        accountId,
        provider: entry.provider,
        threadId: entry.threadId,
        answerAt: lastMessage.updatedAt,
        answerTurnId: lastMessage.turnId,
      }),
    );
    const lastAnswer = compactSnapshot && lastMessage?.turnId ? "" : lastMessage?.text ?? "";
    const answerRevision = Number(lastMessage?.terminalRevision);
    const chatResultRevision = tasks.chatResultRevision?.(entry);
    return {
      workspaceId: entry.workspaceId ?? null,
      workspaceName: entry.workspaceName ?? null,
      workspaceKind: entry.workspaceKind ?? null,
      streamId: entry.streamId ?? null,
      streamName: entry.streamName ?? null,
      streamDisplayName: entry.streamDisplayName ?? "",
      streamOrdinal: Number(entry.streamOrdinal) || 1,
      threadPosition: Number(entry.threadPosition) || 1,
      provider: entry.provider,
      projectRoot: entry.projectRoot,
      sessionCwd: entry.sessionCwd ?? null,
      projectName: entry.projectName ?? tasks.projectNameFor(entry.projectRoot),
      threadId: entry.threadId,
      title: displayTitle,
      displayTitle,
      threadTitle: entry.title,
      model: visibleRun?.model ?? entry.model ?? null,
      selected,
      ...(backgroundThread ? { backgroundThread: true } : {}),
      running: Boolean(visibleRun) && visibleRun.activityUnknown !== true,
      activityUnknown: !backgroundThread && (visibleRun
        ? visibleRun.activityUnknown === true : entry.activityUnknown === true && !catalogTurnFinished),
      executionOwner: backgroundThread ? null : visibleRun?.executionOwner ?? entry.executionOwner ?? null,
      runtime: visibleRun?.appServer ?? (!backgroundThread && entry.executionOwner
        ? tasks.executionRuntimeLabel(entry.executionOwner)
        : null),
      startedAt: backgroundThread ? null : visibleRun?.startedAt ?? entry.startedAt ?? null,
      updatedAtMs: backgroundThread ? 0 : Math.max(
        Number(entry.lastActivityAtMs) || 0,
        Number(entry.updatedAtMs) || 0,
        Date.parse(visibleRun?.lastMeaningfulProgressAt ?? visibleRun?.startedAt ?? "") || 0,
      ),
      orderingActivityAtMs: backgroundThread ? 0 : tasks.orderingActivityAtMs(entry, { run: visibleRun, lastMessage }),
      lastAnswer,
      ...(lastAnswer && lastMessage?.turnId && Array.isArray(lastMessage.responseAnnotationReferences)
        ? { lastAnswerReferences: lastMessage.responseAnnotationReferences,
          lastAnswerClientUserMessageId: lastMessage.clientUserMessageId ?? null }
        : {}),
      lastAnswerAt: lastMessage?.updatedAt ?? null,
      lastAnswerTurnId: lastMessage?.turnId ?? null,
      ...(Number.isSafeInteger(answerRevision) && answerRevision > 0 ? { lastAnswerRevision: answerRevision } : {}),
      ...(chatResultRevision ? { chatResultRevision } : {}),
      unread,
      maintenance: backgroundThread ? null : maintenance.entryFor?.(task) ?? null,
      context,
      run: desktopRunSnapshot(visibleRun, {
        operationKind: visibleRun ? "user-turn" : "",
      }),
    };
  }

  function desktopReadTask({ provider, threadId, streamId } = {}) {
    const exactProvider = String(provider ?? "").trim().toLowerCase();
    const exactThread = String(threadId ?? "").trim();
    const exactStream = String(streamId ?? "").trim();
    if (!exactProvider || !exactThread) return null;
    if (backgroundVisibility()?.thread({ provider: exactProvider, threadId: exactThread, streamId: exactStream })) return null;
    const matchesThread = (entry) => String(entry?.provider ?? "").trim().toLowerCase() === exactProvider
      && String(entry?.threadId ?? "").trim() === exactThread;
    const matches = (entry) => matchesThread(entry)
      && (!exactStream || String(entry?.streamId ?? "").trim() === exactStream);
    const entry = catalog.entries().find(matches);
    if (entry) return entry;
    // A final from the locally projected OpenCode head is readable even if
    // selection still points at the previous Thread and discovery is pending.
    if (exactStream && exactProvider === "opencode") {
      const head = catalog.currentThread?.(exactStream);
      if (isBoundOpenCodeHead(head) && matches(head) && catalog.streamDetails?.(exactStream)) return head;
    }
    // Full snapshots retain the current selected Thread before catalog discovery
    // catches up. Preserve that same exact identity without building its UI.
    const selected = selection.hasThread() ? selection.selectedTurnTarget() : null;
    if (!matchesThread(selected)) return null;
    const transient = {
      ...selected,
      ...workspaceBindingForTask(selected, board.workspaces?.() ?? catalog.hierarchy?.() ?? []),
    };
    return matches(transient) ? transient : null;
  }

  async function desktopSnapshot({
    refresh = false,
    accountId = "",
    knownVersion = "",
    compactSnapshot = false,
    snapshotProtocol = 3,
    includeQuestionAnswers = false,
    knownQuestionAnswers,
    maxResponseBytes = 3_500_000,
    readyAnswerSummary = false,
    projectTask = null,
    projectTasks = null,
    conversationsVersion = "",
    workspacesVersion = "",
    boardTasksVersion = "",
    messageReceiptsVersion = "",
    messagePinsVersion = "",
    messageReceiptIds = [],
    clientTraceId = "",
  } = {}, requestContext = null) {
    if (!Array.isArray(messageReceiptIds) || messageReceiptIds.some(id => typeof id !== "string" || !id.trim())) {
      throw new TypeError("messageReceiptIds must contain exact command identities");
    }
    const requestedReceiptIds = [...new Set(messageReceiptIds)].sort();
    const receiptRequestKey = JSON.stringify(requestedReceiptIds);
    const snapshotStartedAt = monotonicNow();
    const snapshotTiming = { catalogTerminalReads: 0, conversationItems: 0, conversationSerializations: 0 };
    const finishTiming = (result, cacheHit = false) => ({
      ...result,
      snapshotTiming: {
        cacheHit,
        ...snapshotTiming,
        totalMs: Math.round((monotonicNow() - snapshotStartedAt) * 10) / 10,
      },
    });
    const protocol = Number(snapshotProtocol) >= 4 ? 4 : 3;
    if (refresh || catalog.stale()) {
      // A Desktop RPC must remain responsive while Codex App Server is slow or
      // recovering. The catalog owns refresh de-duplication; return its last
      // known state now and let the following poll receive the refreshed list.
      scheduleCatalogRefresh(refresh);
    }
    const settingsTraceId = traceId(clientTraceId) || traceId(requestContext?.commandId);
    void server.refreshSettings?.(settingsTraceId && commandTrace ? (component, outcome, duration, loop) => {
      commandTrace.recordBestEffort?.({
        commandId: settingsTraceId, stage: "snapshot-server-setting", outcome,
        transport: requestContext?.source || "desktop-control", monotonicDurationMs: duration,
        metadata: { component, ...loop },
      });
    } : null);
    const cacheKey = versionCacheKey({ accountId, compactSnapshot, snapshotProtocol: protocol, readyAnswerSummary });
    const revisionParams = { accountId, compactSnapshot, snapshotProtocol: protocol };
    const requestedCollectionVersions = {
      conversations: String(conversationsVersion),
      workspaces: String(workspacesVersion),
      boardTasks: String(boardTasksVersion),
      messageReceipts: String(messageReceiptsVersion),
      messagePins: String(messagePinsVersion),
    };
    let phaseStartedAt = monotonicNow();
    const beforeRevision = refresh ? null : await sourceRevision(revisionParams);
    snapshotTiming.revisionBeforeMs = Math.round((monotonicNow() - phaseStartedAt) * 10) / 10;
    const cached = versionCache.get(cacheKey);
    const collectionVersionsMatch = (versions) => protocol < 4 || (
      versions
      && Object.entries(requestedCollectionVersions).every(([name, value]) => (
        value && value === versions[name]
      ))
    );
    if (
      knownVersion
      && beforeRevision !== null
      && cached?.version === knownVersion
      && cached.revision === beforeRevision
      && cached.receiptRequestKey === receiptRequestKey
      && collectionVersionsMatch(cached.collectionVersions)
    ) {
      return finishTiming({ notModified: true, version: knownVersion }, true);
    }
    phaseStartedAt = monotonicNow();
    const boardTrace = settingsTraceId ? commandTrace?.startBestEffortSpan?.({
      commandId: settingsTraceId, stage: "snapshot-board-read",
      transport: requestContext?.source || "desktop-control",
    }) : null;
    let boardState;
    try {
      const result = await boardSnapshotState();
      boardState = result.state;
      snapshotTiming.boardReadMs = Math.round((monotonicNow() - phaseStartedAt) * 10) / 10;
      snapshotTiming.boardWorkerMs = Math.round(result.workMs * 10) / 10;
      boardTrace?.finish({ outcome: "succeeded", metadata: {
        workerMs: result.workMs, revisionRetries: result.revisionRetries,
      } });
    } catch (error) {
      boardTrace?.finish({ outcome: "failed" });
      throw error;
    }
    phaseStartedAt = monotonicNow();
    const { workspaces } = boardState;
    const visibility = backgroundVisibility();
    const background = visibility?.thread;
    const selected = selection.selectedTask();
    let entries = catalog.entries().filter(entry => !background?.(entry) || visibility?.stream(entry.streamId));
    const openCodeEntries = new Set(entries.filter(entry => entry.provider === "opencode")
      .map(entry => `${entry.streamId}\0${entry.threadId}`));
    // A locally bound OpenCode head is navigable before provider discovery
    // publishes it. Live activity still comes from the exact registered run.
    for (const workspace of workspaces) {
      for (const stream of workspace.streams ?? []) {
        const head = stream.threads?.findLast(thread => thread.detachedAtMs == null);
        if (!isBoundOpenCodeHead(head) || openCodeEntries.has(`${stream.id}\0${head.threadId}`)) continue;
        entries.push({
          ...workspaceThreadBinding(workspace, stream, head),
          provider: head.provider,
          threadId: head.threadId,
          projectRoot: head.projectRoot ?? "",
        });
      }
    }
    if (
      !entries.some((entry) => tasks.entryIsSelected(entry, selected))
      && selection.hasThread() && !background?.(selected)
    ) {
      const selectedTarget = selection.selectedTurnTarget();
      const transientTitle = String(
        selectedTarget.taskTitle ?? selection.activeThreadTitle?.() ?? "",
      ).trim() || `${selectedTarget.provider} · ${String(selectedTarget.threadId).slice(0, 8)}`;
      entries = catalog.merge([...entries, {
        ...selectedTarget,
        ...workspaceBindingForTask(selectedTarget, workspaces),
        projectName: selection.activeProject().name,
        title: transientTitle,
        model: selectedTarget.modelId ?? null,
        updatedAtMs: 0,
        running: false,
      }]);
    }
    const rawTasks = entries.map((entry) => {
      const task = desktopTaskSnapshot(entry, {
        accountId, compactSnapshot, computeUnread: !(projectTask || projectTasks),
        backgroundThread: background?.(entry),
        onProjection: (diagnostic) => { snapshotTiming.selectedProjection = diagnostic; },
      });
      return !projectTasks && projectTask ? projectTask(task) : task;
    });
    const projected = projectTasks ? await projectTasks(rawTasks) : null;
    if (projected) snapshotTiming.answerWorkerMs = Math.round(projected.workMs * 10) / 10;
    if (readyAnswerSummary && projected) {
      snapshotTiming.readyAnswerCompactCards = projected.compactCount;
      snapshotTiming.readyAnswerWorkerCards = projected.workerCount;
      snapshotTiming.readyAnswerCompactBatches = projected.compactBatches;
      snapshotTiming.readyAnswerSharedRead = projected.sharedCompactRead;
    }
    const taskSnapshots = projected?.tasks ?? rawTasks;
    snapshotTiming.taskProjectionMs = Math.round((monotonicNow() - phaseStartedAt) * 10) / 10;
    const selectedTaskSnapshot = taskSnapshots.find((task) => task.selected) ?? null;
    phaseStartedAt = monotonicNow();
    if (selectedTaskSnapshot && !selectedTaskSnapshot.backgroundThread && !selectedTaskSnapshot.running && telemetry.recent) {
      try {
        const [latestTelemetry] = await telemetry.recent({
          provider: selectedTaskSnapshot.provider,
          threadId: selectedTaskSnapshot.threadId,
          limit: 1,
        });
        if (latestTelemetry) {
          selectedTaskSnapshot.providerTurnTelemetry = structuredClone(latestTelemetry);
        }
      } catch (error) {
        warn?.("Cannot read latest provider turn telemetry:", error.message);
      }
    }
    snapshotTiming.telemetryMs = Math.round((monotonicNow() - phaseStartedAt) * 10) / 10;
    const selectedIdentity = selected;
    const current = settings.current();
    const activeProvider = current.activeProvider;
    const selectedStreamId = selectedTaskSnapshot?.streamId ?? selectedIdentity.streamId;
    const openCodeSelection = activeProvider === "opencode"
      ? workspaces.map(workspace => workspace.streams?.find(stream => stream.id === selectedStreamId)).find(Boolean)?.settings
      : null;
    const savedOpenCodeModel = String(openCodeSelection?.model ?? "").trim();
    const openCodeModel = savedOpenCodeModel.includes("/") ? savedOpenCodeModel : `openai/${savedOpenCodeModel || OPEN_CODE_MODEL}`;
    const claudeReasoningEfforts = current.claudeReasoningEfforts ?? current.reasoningEfforts;
    const claudeReasoningLabels = current.claudeReasoningLabels ?? current.reasoningLabels;
    const claudeLabel = current.claudeModelLabel
      ?? ((value) => current.claudeModelLabels[value] ?? value);
    const claudeOptions = claudeModelOptions({
      aliases: current.claudeModels,
      observed: taskSnapshots
        .filter((task) => task.provider === "claude")
        .map((task) => task.model),
      selected: current.claudeModel,
    });
    const reasoningEfforts = activeProvider === "codex"
      ? current.reasoningEfforts
      : claudeReasoningEfforts;
    const reasoningLabels = activeProvider === "codex"
      ? current.reasoningLabels
      : claudeReasoningLabels;
    const activeCount = taskSnapshots.filter((item) => item.running).length;
    const queuedInputs = deferred.queuedValues().filter((item) => !background?.(item));
    const legacyIdleIntake = (item) => item.conflictKind === "message-intake"
      && !item.waitReason && !item.dispatchingAt;
    const waitingBehindPending = deferred.queuedBehindPending?.(queuedInputs.filter(legacyIdleIntake));
    const queuedLaneCounts = new Map();
    for (const item of queuedInputs) {
      const lane = taskOccupancyIdentity(item)?.key;
      if (lane) queuedLaneCounts.set(lane, (queuedLaneCounts.get(lane) ?? 0) + 1);
    }
    // Older intake rows may have recorded the idle reason despite same-lane work.
    const legacyIntakeHasBacklog = (item) => {
      if (!legacyIdleIntake(item)) return false;
      if (waitingBehindPending?.has(item.id)) return true;
      const lane = taskOccupancyIdentity(item)?.key;
      if (!lane) return false;
      if (queuedLaneCounts.get(lane) > 1) return true;
      const run = runs.forTask(item);
      return taskRunIsActive(run) && taskOccupancyIdentity(run)?.key === lane;
    };
    const restartRequest = restart.request();
    const restartProjection = restartUiProjection(restartRequest);
    const restartBlockingCount = restartProjection.blockingCount;
    const restartWaiting = restartProjection.waiting;
    phaseStartedAt = monotonicNow();
    const serverSnapshot = typeof server.snapshot === "function"
      ? await server.snapshot({
        activeCount,
        restart: {
          pending: restartProjection.pending,
          waiting: restartWaiting,
          blockingCount: restartBlockingCount,
        },
      })
      : null;
    snapshotTiming.serverStateMs = Math.round((monotonicNow() - phaseStartedAt) * 10) / 10;
    phaseStartedAt = monotonicNow();
    const { boardTasks, archivedWorkspaces, boardLayout } = boardState;
    const receiptStartedAt = monotonicNow();
    let blockedByRestart;
    const restartAdmissionClosed = () => blockedByRestart ??= restart.admissionClosed?.() ?? true;
    const messageReceipts = desktopMessageReceiptSnapshot(requestedReceiptIds, background, restartAdmissionClosed);
    snapshotTiming.messageReceiptProjectionMs = Math.round((monotonicNow() - receiptStartedAt) * 10) / 10;
    snapshotTiming.addressedMessageReceipts = requestedReceiptIds.length;
    const messagePins = (pins.snapshot?.() ?? []).filter(pin => !background?.(pin));
    const codexModelOptions = current.codexModels.map((model) => ({
      value: model.value, label: model.label,
    }));
    const snapshot = {
      apiVersion: protocol,
      catalogRevision: boardState.catalogRevision,
      workspaceFolders: boardState.workspaceFolders,
      workspaces,
      archivedWorkspaces,
      boardTasks,
      boardLayout,
      selected: {
        ...selectedIdentity,
        workspaceId: selectedTaskSnapshot?.workspaceId ?? selectedIdentity.workspaceId ?? null,
        workspaceName: selectedTaskSnapshot?.workspaceName ?? null,
        streamId: selectedTaskSnapshot?.streamId ?? selectedIdentity.streamId ?? null,
        streamName: selectedTaskSnapshot?.streamName ?? null,
        streamDisplayName: selectedTaskSnapshot?.streamDisplayName ?? "",
        streamOrdinal: selectedTaskSnapshot?.streamOrdinal ?? 1,
        title: selectedTaskSnapshot?.displayTitle
          ?? taskDisplayTitle(selectedTaskSnapshot, selection.activeThreadTitle()),
        projectName: selection.activeProject().name,
        model: activeProvider === "opencode"
          ? (openCodeModel === `openai/${OPEN_CODE_MODEL}` ? OPEN_CODE_MODEL_LABEL : openCodeModel)
          : activeProvider === "codex" ? current.codexModelLabel(current.codexModel) : claudeLabel(current.claudeModel),
        reasoning: activeProvider === "opencode" ? openCodeSelection?.reasoning || null : reasoningLabels[activeProvider === "codex"
          ? current.codexReasoningEffort
          : current.claudeReasoningEffort],
        mode: current.collaborationModeLabels[
          activeProvider === "codex"
            ? current.codexCollaborationMode
            : activeProvider === "opencode" ? openCodeSelection?.mode || "default" : current.claudeCollaborationMode
        ],
      },
      settings: {
        provider: activeProvider,
        providerModelDefaults: current.providerModelDefaults,
        codexStreamModelFallback: current.codexStreamModelFallback,
        ...(current.openCodeEnabled ? { openCodeEnabled: true, openCodeDefaultModel: `openai/${OPEN_CODE_MODEL}` } : {}),
        model: activeProvider === "opencode" ? openCodeModel : activeProvider === "codex" ? current.codexModel : current.claudeModel,
        reasoning: activeProvider === "opencode" ? openCodeSelection?.reasoning || null : activeProvider === "codex"
          ? current.codexReasoningEffort
          : current.claudeReasoningEffort,
        mode: activeProvider === "opencode" ? openCodeSelection?.mode || "default" : activeProvider === "codex"
          ? current.codexCollaborationMode
          : current.claudeCollaborationMode,
        approvalMode: current.autoApprove ? "auto" : "manual",
        includeClaudeUsage: current.includeClaudeUsage !== false,
        activityRecentMinutes: current.activityRecentMinutes,
        streamOrderMode: current.streamOrderMode,
        streamCardWidthMode: current.streamCardWidthMode,
        streamCardFixedWidth: current.streamCardFixedWidth,
        streamCardGapEnabled: current.streamCardGapEnabled === true,
        pinnedWorkspaceStreams: current.pinnedWorkspaceStreams ?? {},
        quickMessages: current.quickMessages ?? { global: [], streams: {}, workspaces: {} },
        quickMessageActionMode: current.quickMessageActionMode === "send" ? "send" : "insert",
        ...(current.interfaceLanguage ? { interfaceLanguage: current.interfaceLanguage } : {}),
        voiceInputLanguage: current.voiceInputLanguage ?? null,
        voiceInputLanguages: VOICE_INPUT_LANGUAGES,
        textPreviewWordWrap: current.textPreviewWordWrap === true,
        models: activeProvider === "opencode" ? []
          : activeProvider === "codex" ? codexModelOptions : claudeOptions,
        modelOptionsByProvider: {
          codex: codexModelOptions,
          claude: claudeOptions,
          ...(current.openCodeEnabled ? { opencode: [] } : {}),
        },
        reasoningOptions: reasoningEfforts.map((value) => ({
          value,
          label: reasoningLabels[value],
        })),
        reasoningOptionsByProvider: {
          codex: current.reasoningEfforts.map((value) => ({
            value,
            label: current.reasoningLabels[value],
          })),
          claude: claudeReasoningEfforts.map((value) => ({
            value,
            label: claudeReasoningLabels[value],
          })),
        },
        modeOptions: current.collaborationModes.map((value) => ({
          value,
          label: current.collaborationModeLabels[value],
        })),
        projects: current.projects.map((project) => ({
          name: project.name,
          path: project.path,
          selected: tasks.samePath(project.path, current.activeProjectRoot),
        })),
      },
      pendingApprovals: approvals.snapshot().filter(approval => !background?.(approval)),
      messageReceipts,
      messagePins,
      deferredInputs: [
        ...deferred.pendingValues().filter(item => !background?.(item)).map((item) => (
          deferredPendingInputSnapshot(item, deferred, receipts, deferredTaskTitle(item), restartAdmissionClosed)
        )),
        ...queuedInputs.map((item) => ({
          id: item.id,
          state: item.dispatchingAt
            ? "dispatching"
            : item.conflictKind === "message-steer"
              ? "steering"
              : item.paused === true ? "paused" : "queued",
          provider: item.provider,
          threadId: item.threadId,
          streamId: item.streamId ?? null,
          taskTitle: deferredTaskTitle(item),
          clientUserMessageId: item.clientUserMessageId ?? null,
          ...(item.clientProjectionIntent ? { clientProjectionIntent: item.clientProjectionIntent } : {}),
          ...deferredMessageProjection(item, deferred, receipts),
          annotations: deferred.responseAnnotations?.(item.input) ?? [],
          allowForce: false,
          manualPaused: item.manualPaused === true,
          ...(legacyIntakeHasBacklog(item) ? { waitReason: "queue-backlog" } : {}),
          ...deferredWaitProjection(item, restartAdmissionClosed),
          attempts: Number(item.attempts) || 0,
          queueOrder: Number.isFinite(Number(item.queueOrder)) ? Number(item.queueOrder) : null,
          createdAt: item.createdAt ?? null,
          attachments: deferredInputAttachments(item, deferred.describeAttachments),
        })),
      ].sort((left, right) => {
        const leftAt = Date.parse(String(left.createdAt ?? ""));
        const rightAt = Date.parse(String(right.createdAt ?? ""));
        return (Number.isFinite(leftAt) ? leftAt : Number.POSITIVE_INFINITY)
          - (Number.isFinite(rightAt) ? rightAt : Number.POSITIVE_INFINITY);
      }),
      restartPending: restartProjection.pending,
      restartWaiting,
      restartBlockingCount,
      restartFailure: restart.failure?.() ?? null,
      exchangeRates: exchangeRates?.snapshot?.() ?? null,
      activeCount,
      server: serverSnapshot,
      openTurnHistoryOnly: true,
      ...(protocol >= 4 ? { conversations: taskSnapshots } : { tasks: taskSnapshots }),
    };
    snapshotTiming.stateAssemblyMs = Math.round((monotonicNow() - phaseStartedAt) * 10) / 10;
    phaseStartedAt = monotonicNow();
    const collectionDeltas = protocol >= 4 ? {
      conversations: conversationDelta(taskSnapshots, conversationsVersion, { contextKey: cacheKey, timing: snapshotTiming }),
      workspaces: workspaceDelta(workspaces, workspacesVersion, {
        sourceVersion: boardState.sourceVersion,
      }),
      boardTasks: boardTaskDelta(boardTasks, boardTasksVersion, {
        sourceVersion: boardState.sourceVersion,
      }),
      messageReceipts: messageReceiptDelta(messageReceipts, messageReceiptsVersion),
      messagePins: messagePinDelta(messagePins, messagePinsVersion),
    } : null;
    const collectionVersions = collectionDeltas ? Object.fromEntries(
      Object.entries(collectionDeltas).map(([name, delta]) => [name, delta.version]),
    ) : null;
    const {
      workspaces: _workspaces,
      boardTasks: _boardTasks,
      messageReceipts: _messageReceipts,
      messagePins: _messagePins,
      conversations: _conversations,
      ...transportSnapshot
    } = protocol >= 4 ? snapshot : {};
    const version = createHash("sha256")
      .update(JSON.stringify(protocol >= 4
        ? { ...transportSnapshot, collectionVersions }
        : snapshot))
      .digest("base64url")
      .slice(0, 22);
    snapshotTiming.versioningMs = Math.round((monotonicNow() - phaseStartedAt) * 10) / 10;
    phaseStartedAt = monotonicNow();
    const afterRevision = await sourceRevision(revisionParams);
    snapshotTiming.revisionAfterMs = Math.round((monotonicNow() - phaseStartedAt) * 10) / 10;
    if (beforeRevision !== null && beforeRevision === afterRevision
      && boardState.sourceVersion && boardState.sourceVersion === boardRevision()) {
      versionCache.set(cacheKey, { revision: afterRevision, version, collectionVersions, receiptRequestKey });
    } else {
      versionCache.delete(cacheKey);
    }
    if (
      knownVersion
      && knownVersion === version
      && collectionVersionsMatch(collectionVersions)
    ) return finishTiming({ notModified: true, version });
    const response = finishTiming({
      ...(protocol < 4 ? snapshot : { ...transportSnapshot, collectionDeltas }),
      generatedAt: clock.nowIso(),
      version,
    });
    return includeQuestionAnswers === true
      ? withLiveAnswers(response, taskSnapshots, maxResponseBytes, snapshotStartedAt, knownQuestionAnswers) : response;
  }

  return {
    desktopContextSnapshot,
    desktopRunSnapshot,
    desktopTaskSnapshot,
    desktopReadTask,
    desktopSnapshot,
  };
}
