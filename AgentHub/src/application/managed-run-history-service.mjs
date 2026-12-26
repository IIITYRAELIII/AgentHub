import { performance } from "node:perf_hooks";
import { applyTerminalFailureFields, retainedTerminalFailure } from "../domain/provider-terminal-failure.mjs";
import { codexAssistantResponseProjection } from "../domain/codex-response-annotation.mjs";
import { retainedReceiptUserDisplay } from "../domain/user-message-display.mjs";
import { isClaudeCompactionRun } from "../domain/claude-context-maintenance.mjs";
import { providerTurnTelemetrySnapshot } from "../domain/task-runs.mjs";
import { providerReceiptTraceInput } from "../domain/command-trace-span.mjs";
import { commandFingerprint } from "../domain/command-fingerprint.mjs";

export class ManagedRunHistoryService {
  constructor({
    taskSyncStore,
    mergeActiveHistory,
    hubExecutionOwner,
    nowIso,
    nowMs,
    telemetryStore = null,
    terminalCommits = null,
    commandTrace = null,
    receiptForMessage = () => null,
    logger = console,
  }) {
    this.taskSyncStore = taskSyncStore;
    this.mergeActiveHistory = mergeActiveHistory;
    this.hubExecutionOwner = hubExecutionOwner;
    this.nowIso = nowIso;
    this.nowMs = nowMs;
    this.telemetryStore = telemetryStore;
    this.terminalCommits = terminalCommits;
    this.commandTrace = commandTrace;
    this.receiptForMessage = receiptForMessage;
    this.logger = logger;
  }

  async persist(run, {
    answer = "",
    status = "inProgress",
    terminalFailureCode = null,
    terminalFailureDetail = null,
    active = true,
    turnId = run?.turnId,
    terminalRevision = null,
    completedAt = null,
    historyOnly = false,
    historyPriority = null,
    onHistoryWriteTiming,
    missingTurnOnly = false,
    reuseTerminalHistory = false,
  } = {}) {
    if (!run?.threadId || !turnId) return;
    // Служебная свёртка контекста Claude не является ходом разговора.
    if (isClaudeCompactionRun(run)) return;
    const traceStartedAt = !active && run.clientUserMessageId && this.commandTrace?.recordBestEffort
      ? performance.now() : null;
    const transport = traceStartedAt === null ? null
      : String(run.clientSource ?? "server-runtime").trim().toLowerCase() || "server-runtime";
    let outcome = "failed";
    let resolvedTerminalRevision = terminalRevision;
    let prepareMs = null;
    let writeTiming = null;
    let historyReused = false;
    const prepareTimings = traceStartedAt === null ? null : {};
    let preparePhase = "revisionLookupMs";
    let phaseStartedAt = traceStartedAt;
    let prepareFailedPhase = null;
    const advancePreparePhase = prepareTimings && ((nextPhase, at = performance.now()) => {
      prepareTimings[preparePhase] = at - phaseStartedAt;
      preparePhase = nextPhase;
      phaseStartedAt = at;
    });
    try {
      const identity = { provider: run.provider, threadId: run.threadId, turnId };
      const committedRevision = typeof this.terminalCommits?.getRevision === "function"
        ? await this.terminalCommits.getRevision(identity)
        : (await this.terminalCommits?.get(identity))?.terminalRevision;
      advancePreparePhase?.("responsePreparationMs");
      if (active && committedRevision != null) {
        return {
          absorbed: true,
          terminalRevision: committedRevision,
        };
      }
      if (terminalRevision && committedRevision != null && terminalRevision < committedRevision) {
        outcome = "absorbed";
        return { absorbed: true, terminalRevision: committedRevision };
      }
      resolvedTerminalRevision = Number(terminalRevision)
        || Number(committedRevision)
        || null;
      const activityAtMs = this.nowMs();
      const exactCompletionMs = Date.parse(String(completedAt ?? ""));
      const exactCompletion = Number.isFinite(exactCompletionMs)
        ? new Date(exactCompletionMs).toISOString()
        : null;
      const telemetry = providerTurnTelemetrySnapshot(run, {
        turnId,
        status,
        completedAtMs: active ? null : exactCompletion ? exactCompletionMs : activityAtMs,
      });
      const projection = codexAssistantResponseProjection(answer || run.responseText, run.responseAnnotationReferences);
      const readUserDisplay = clientUserMessageId => {
        const key = { provider: run.provider, threadId: run.threadId, clientUserMessageId };
        return retainedReceiptUserDisplay(this.receiptForMessage(key), key) ?? null;
      };
      let historyReceipt = null;
      if (reuseTerminalHistory && !active && !historyOnly && !missingTurnOnly && exactCompletion
        && Number.isSafeInteger(terminalRevision) && terminalRevision > 0) {
        advancePreparePhase?.("historyProofMs");
        try {
          // Volatile save timestamps are not part of the terminal projection.
          const taskFields = ["projectRoot", "projectName", "sessionCwd", "title", "taskTitle", "model",
            "modelLabel", "updatedAtMs", "progressStage", "startedAt", "promptPreview", "clientUserMessageId",
            "userMessages", "responseItemId", "activities", "activityGroups", "messageAttachments", "responseAttachments"];
          const inputFingerprint = commandFingerprint({
            version: 1, exactCompletion, status, terminalFailureCode, terminalFailureDetail, projection, telemetry,
            task: Object.fromEntries(taskFields.map(key => [key, run[key]])),
          });
          historyReceipt = { ...identity, terminalRevision, inputFingerprint };
          const saved = await this.taskSyncStore.terminalHistoryReceipt?.(historyReceipt);
          if (saved && saved.displayFingerprint === commandFingerprint(
            saved.clientIds.map(id => [id, readUserDisplay(id)]))) {
            historyReused = true;
            outcome = "succeeded";
            return { absorbed: false, terminalRevision: resolvedTerminalRevision };
          }
        } catch (error) {
          if (prepareTimings) prepareTimings.historyProofErrorCode = error?.code ?? "HISTORY_PROOF_UNAVAILABLE";
          // Outbox owns retry on a failed read. A missing proof still uses the writer.
          throw error;
        }
      }
      advancePreparePhase?.("historyReadMs");
      // The writer reads and merges the current Thread after this exact turn
      // reaches the queue. Do not copy the whole history into the runtime.
      const history = missingTurnOnly ? [] : this.taskSyncStore.history(run);
      const hadTurn = history.some(item => item?.id === turnId);
      advancePreparePhase?.("historyMergeMs");
      this.mergeActiveHistory(history, {
        active: true,
        provider: run.provider,
        turnId,
        prompt: run.promptPreview,
        answer: projection.text,
        clientUserMessageId: run.clientUserMessageId,
        userMessages: run.userMessages,
        responseItemId: run.responseItemId,
        responseAnnotationReferences: projection.responseAnnotationReferences,
        activities: run.activities,
        activityGroups: run.activityGroups,
        startedAt: run.startedAt,
        attachments: run.messageAttachments ?? [],
      });
      const current = history.findLast((item) => String(item?.id ?? "") === String(turnId));
      advancePreparePhase?.("receiptProjectionMs");
      const receiptDisplays = historyReceipt && current ? new Map() : null;
      for (const message of current?.messages ?? []) {
        if (message.role !== "user" || !message.clientUserMessageId) continue;
        const display = readUserDisplay(message.clientUserMessageId);
        receiptDisplays?.set(message.clientUserMessageId, display);
        if (display) message.userDisplay = display;
      }
      if (receiptDisplays) {
        historyReceipt.clientIds = [...receiptDisplays.keys()];
        historyReceipt.displayFingerprint = commandFingerprint([...receiptDisplays]);
      } else historyReceipt = null;
      advancePreparePhase?.("historyFinalizeMs");
      if (current) {
        const responseAttachments = Array.isArray(run.responseAttachments)
          ? run.responseAttachments.map((attachment) => ({ ...attachment }))
          : [];
        current.active = active;
        current.completed = !active;
        current.status = status;
        applyTerminalFailureFields(current, { terminalFailureCode, terminalFailureDetail }, active ? null : status,
          retainedTerminalFailure(current, resolvedTerminalRevision));
        current.answer = projection.text.trim();
        current.activities = Array.isArray(run.activities)
          ? run.activities.map((item) => ({ ...item }))
          : [];
        current.activityGroups = Array.isArray(run.activityGroups)
          ? structuredClone(run.activityGroups)
          : [];
        if (!active) current.completedAt = exactCompletion ?? current.completedAt ?? this.nowIso();
        if (!active && exactCompletion && terminalRevision) current.completedAtRevision = terminalRevision;
        if (resolvedTerminalRevision) current.terminalRevision = resolvedTerminalRevision;
        if (telemetry) current.telemetry = structuredClone(telemetry);
        if (current.answer || responseAttachments.length) {
          const messages = Array.isArray(current.messages) ? current.messages : [];
          const itemId = String(run.responseItemId ?? "").trim() || `${turnId}:agent:final`;
          const existing = messages.find((message) => (
            message.role === "agent" && String(message.itemId ?? "") === itemId
          ));
          if (existing) {
            existing.text = current.answer || existing.text || "Изображение";
            if (!active && status === "completed") existing.phase = "final";
            if (projection.responseAnnotationReferences.length) {
              existing.responseAnnotationReferences = projection.responseAnnotationReferences;
            }
            existing.time = current.completedAt ?? existing.time;
            if (responseAttachments.length) existing.attachments = responseAttachments;
          } else {
            messages.push({
              itemId,
              role: "agent",
              text: current.answer || "Изображение",
              ...(!active && status === "completed" ? { phase: "final" } : {}),
              ...(projection.responseAnnotationReferences.length
                ? { responseAnnotationReferences: projection.responseAnnotationReferences }
                : {}),
              ...(responseAttachments.length ? { attachments: responseAttachments } : {}),
              ...(current.completedAt ? { time: current.completedAt } : {}),
            });
          }
          current.messages = messages;
        }
      }
      if (!active && !hadTurn && current) {
        const at = Date.parse(current.startedAt || current.completedAt);
        const successor = history.findIndex(item => Date.parse(item.startedAt || item.completedAt) > at);
        if (successor >= 0) {
          history.splice(history.indexOf(current), 1);
          history.splice(successor, 0, current);
        }
      }
      const snapshot = historyOnly ? { historyOnly: true } : {
        active,
        turnId: active ? turnId : null,
        activityAtMs,
        stage: run.progressStage,
        answer: projection.text.trim(),
        executionOwner: active ? this.hubExecutionOwner : null,
        ...(resolvedTerminalRevision ? { terminalRevision: resolvedTerminalRevision } : {}),
      };
      if (traceStartedAt !== null) {
        const preparedAt = performance.now();
        advancePreparePhase(null, preparedAt);
        prepareMs = preparedAt - traceStartedAt;
      }
      const onTiming = traceStartedAt !== null || onHistoryWriteTiming ? timing => {
        writeTiming = timing;
        onHistoryWriteTiming?.(timing);
      } : null;
      if (onTiming || historyPriority || missingTurnOnly || historyReceipt) {
        await this.taskSyncStore.recordHistory(run, history, snapshot, undefined, {
          onTiming, historyPriority, missingTurnOnly, ...(historyReceipt ? { historyReceipt } : {}),
        });
      } else {
        await this.taskSyncStore.recordHistory(run, history, snapshot);
      }
      // Terminal delivery waits for its own committed write. The save fence
      // also waits for later, unrelated mutations to the same store.
      if (active) await this.taskSyncStore.save();
      if (!active && !historyOnly && telemetry && this.telemetryStore?.upsert) {
        // The canonical history already retains telemetry. Its optional query
        // index cannot hold terminal delivery or invalidate committed history.
        void Promise.resolve().then(() => this.telemetryStore.upsert(telemetry)).catch((error) => {
          this.logger.error(`Cannot index provider turn telemetry ${run.threadId}/${turnId}:`, error.message);
        });
      }
      if (!active && run.clientUserMessageId) {
        for (const [stage, observedAtMs, boundary] of [
          ["first-event", telemetry?.firstEventAtMs, telemetry?.firstEventBoundary],
          ["first-content", telemetry?.firstContentAtMs, telemetry?.firstContentBoundary],
          ["first-visible", telemetry?.firstVisibleAtMs, telemetry?.firstVisibleBoundary],
        ]) {
          const input = providerReceiptTraceInput(run, turnId, stage, observedAtMs, boundary);
          if (input) this.commandTrace?.recordBestEffort?.(input);
        }
        this.commandTrace?.recordBestEffort?.({
          commandId: run.clientUserMessageId,
          stage: "terminal-history",
          outcome: "succeeded",
          transport,
          metadata: { provider: run.provider, threadId: run.threadId, turnId, terminalRevision: resolvedTerminalRevision },
        });
      }
      outcome = "succeeded";
      return {
        absorbed: false,
        terminalRevision: resolvedTerminalRevision,
        ...(historyOnly && current ? { turn: current } : {}),
      };
    } catch (error) {
      if (advancePreparePhase && preparePhase) {
        const failedAt = performance.now();
        prepareFailedPhase = preparePhase;
        advancePreparePhase(null, failedAt);
        prepareMs = failedAt - traceStartedAt;
      }
      this.logger.error(`Cannot persist managed task history ${run.threadId}:`, error.message);
      return { absorbed: false, failed: true, error: error.message, code: error.code, errcode: error.errcode };
    } finally {
      if (traceStartedAt !== null && outcome !== "absorbed") {
        const finishedAt = performance.now();
        try {
          this.commandTrace.recordBestEffort({
            commandId: run.clientUserMessageId,
            stage: "terminal-history-phases",
            outcome,
            transport,
            monotonicDurationMs: finishedAt - traceStartedAt,
            queueDepth: writeTiming?.queueDepth,
            sqliteBusyWaitMs: writeTiming?.contentionWaitMs,
            metadata: {
              provider: run.provider, threadId: run.threadId, turnId,
              terminalRevision: resolvedTerminalRevision,
              prepareMs: prepareMs ?? finishedAt - traceStartedAt,
              ...prepareTimings,
              ...(historyReused ? { historyReused: true } : {}),
              ...(prepareFailedPhase ? { prepareFailedPhase } : {}),
              ...(writeTiming ? {
                captureMs: writeTiming.captureMs,
                queueWaitMs: writeTiming.queueWaitMs,
                ...(writeTiming.mutationPriority ? { mutationPriority: writeTiming.mutationPriority,
                  overtook: writeTiming.overtook, timesOvertaken: writeTiming.timesOvertaken } : {}),
                storeWorkOutsideTransactionMs: Math.max(0,
                  (writeTiming.workerExecutionMs ?? writeTiming.persistenceMs) - writeTiming.transactionMs),
                ...(writeTiming.workerRoundTripMs != null ? { workerRoundTripMs: writeTiming.workerRoundTripMs } : {}),
                transactionMs: writeTiming.transactionMs,
                attempts: writeTiming.attempts,
              } : {}),
              ...(writeTiming?.committedAt != null ? { postCommitMs: finishedAt - writeTiming.committedAt } : {}),
            },
          });
        } catch { /* Diagnostic failure cannot replace the history result. */ }
      }
    }
  }
}
