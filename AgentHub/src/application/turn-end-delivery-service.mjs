import { legacyCompletionReference, turnEndKey } from "./turn-end-notifications.mjs";
import { conciseTurnTitle } from "./turn-title.mjs";
import { normalizeServiceTier } from "../domain/token-usage.mjs";
import { journalAccountingCoversTerminal, sameProjectRoot } from "./work-log-usage-projection.mjs";
import { terminalCompletionTime } from "../domain/turn-completion-time.mjs";
import { terminalCoversLegacyCompletion, terminalCoversLegacyRunEvidence } from "../domain/provider-run-terminal.mjs";
import { taskRunIsActive } from "../domain/task-runs.mjs";
import { normalizedCodexResponseAnnotationReferences } from "../domain/codex-response-annotation.mjs";

const DEFAULT_PROJECTION_RETRY_BASE_MS = 250;
const DEFAULT_PROJECTION_RETRY_MAX_MS = 30_000;
const DEFAULT_PROJECTION_RETRY_LIMIT = 6;
const LEGACY_HANDOFF_PAGE_SIZE = 64;
const MISSING_JOURNAL_PROJECT_RETRY_MS = 5 * 60_000;
const ATTACHMENT_RECOVERY_RETRY_MS = 30_000;
const ATTACHMENT_RECOVERY_MAX_QUIET_ATTEMPTS = 7;
const ATTACHMENT_RECOVERY_MAX_RETRY_MS = 30 * 60_000;

function terminalTraceCommandId(item) {
  const completion = item?.payload?.completion ?? item ?? {};
  return String(item?.payload?.history?.clientUserMessageId ?? completion.clientUserMessageId ?? "").trim()
    || `terminal:${completion.provider ?? "hub"}:${completion.threadId ?? "recovery"}:${completion.turnId ?? "outbox"}`;
}

function terminalTraceInput(stage, item, metadata) {
  const completion = item?.payload?.completion ?? item ?? {};
  return {
    commandId: terminalTraceCommandId(item), stage, transport: "server-runtime",
    metadata: {
      provider: item?.provider ?? completion.provider,
      threadId: item?.threadId ?? completion.threadId,
      turnId: item?.turnId ?? completion.turnId,
      streamId: completion.streamId,
      terminalRevision: item?.terminalRevision,
      outboxId: item?.id,
      ...metadata,
    },
  };
}

export function transientTurnProjectionFailure(error) {
  const code = String(error?.code ?? "").trim().toUpperCase();
  const primarySqliteCode = Number(error?.errcode) & 0xff;
  return primarySqliteCode === 5
    || primarySqliteCode === 6
    || /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/u.test(code)
    || code === "JOURNAL_REVISION_CONFLICT"
    || code === "JOURNAL_PROJECTION_CONFLICT";
}

function projectionIdentityMatches(record, completion) {
  if (!record) return false;
  return String(record.provider ?? "").trim().toLowerCase() === String(completion.provider ?? "").trim().toLowerCase()
    && String(record.threadId ?? "") === String(completion.threadId ?? "")
    && String(record.turnId ?? "") === String(completion.turnId ?? "");
}

function preservesReportedUsage(record, completion) {
  return record?.usageReported === true && completion.usageReported !== true;
}

function projectionRecordMatches(status, completion, body) {
  const record = status?.record;
  if (status?.current !== true || !projectionIdentityMatches(record, completion)) return false;
  if (completion.journalProjectRoot && !sameProjectRoot(record.projectRoot, completion.journalProjectRoot)) return false;
  // Like mergeLedgerRecord, keep the known journal model when the terminal omitted it.
  const model = String(completion.model ?? "").trim().toLowerCase();
  // The journal retains independently reported usage over an unreported input.
  // A retained journal time can cover sparse input only when no exact terminal time was recovered.
  return journalAccountingCoversTerminal(record, completion)
    && String(record.status ?? "") === String(completion.status ?? "")
    && (!model || String(record.model ?? "").trim().toLowerCase() === model)
    && normalizeServiceTier(record.serviceTier) === normalizeServiceTier(completion.serviceTier)
    && String(record.startedAt ?? "") === String(completion.startedAt ?? "")
    && (!completion.completedAt
      ? !record.completedAt || Number.isFinite(Date.parse(record.completedAt))
      : record.completedAt === completion.completedAt)
    && String(record.body ?? "").trim() === String(body ?? "").trim();
}

function existingProjectionRecordMatches(status, completion, body) {
  return projectionRecordMatches({ ...status, current: true }, completion, body);
}

function unconfirmedProjectionError(result) {
  const reason = String(result?.projectionError ?? result?.reason ?? "unconfirmed");
  const error = new Error(`journal projection failed: ${reason}`);
  if (result?.conflict || result?.projectionDeferred || reason === "stale-journal-revision") {
    error.code = "JOURNAL_REVISION_CONFLICT";
  }
  return error;
}

export function fallbackTurnEndMessage(status) {
  if (status === "completed") return "Ход завершён.";
  if (status === "aborted") return "Ход остановлен пользователем.";
  if (status === "cancelled") return "Ход отменён.";
  if (status === "failed") return "Ход завершился с ошибкой.";
  return `Ход завершён со статусом ${status}.`;
}

/**
 * Migration adapter for runtime snapshots written before TURN-001.
 *
 * Removal condition: every producer commits through TerminalTurnCommitService
 * and one supported runtime upgrade has drained all legacy completion entries.
 * It must never decide terminal identity or suppress a durable outbox retry.
 */
export class LegacyTurnEndProjectionAdapter {
  #handedOff = new WeakMap();
  #superseded = new WeakSet();

  constructor(notifications) {
    this.notifications = notifications;
  }

  values() {
    return this.notifications?.values?.() ?? [];
  }

  token(completion) {
    return this.notifications?.legacyImportToken?.(completion) ?? null;
  }

  handedOff(token, runEvidence = null) {
    return (this.#handedOff.has(token) || Boolean(this.reference(token)))
      && (!runEvidence || this.#handedOff.get(token) === runEvidence);
  }

  reference(token) {
    return this.notifications?.completionReference?.(token) ?? null;
  }

  superseded(token) {
    return this.#superseded.has(token);
  }

  markSuperseded(token) {
    if (token) this.#superseded.add(token);
  }

  confirm(completion, token, runEvidence = null, reference = null) {
    if (!token || this.token(completion) !== token) return;
    if (runEvidence || !this.#handedOff.has(token)) this.#handedOff.set(token, runEvidence);
    this.notifications?.confirmCompletionReference?.(completion, token, reference);
  }

  completion(identity) {
    return this.notifications?.get?.(identity) ?? null;
  }

  markProjected(identity) {
    this.notifications?.markDelivered?.(identity);
  }
}

export const MAX_HISTORY_REPLAY_PAYLOAD_BYTES = 1024 * 1024;

export class TurnEndDeliveryService {
  #projectionRetryTimer = null;
  #projectionRecoveryEnabled = false;
  #projectionDrain = null;
  #startupProjectionRetryBefore = null;
  #projectionFollowup = null;
  #readyAnswerRecovery = null;
  #readyAnswerBackfill = null;
  #telegramDeliveryLanes = new Map();
  #attachmentRecoveryTimer = null;
  #attachmentRecoveryDrain = null;
  #attachmentRecoveryWake = false;
  #heldAttachmentRecoveries = new Set();

  constructor({
    notifications,
    terminalCommits = null,
    attachmentRecoveryStore = null,
    resolveCodexTerminalAttachments = null,
    runLifecycleTerminals = null,
    taskRuns,
    persistHistory = async () => {},
    readHistoryProjection = null,
    readHistoryTerminal = null,
    projectTurn,
    flushTurnProjections = null,
    ensureTurnUsageFact = null,
    readTurnProjection = null,
    recoverTurnCompletion = null,
    finalizeRunDelivery = null,
    releaseSettledPreviousRun = null,
    rememberLastMessage,
    rememberSeenTurn,
    saveState,
    logger = console,
    now = Date.now,
    commandTrace = null,
    isBackgroundThread = () => false,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    projectionRetryBaseMs = DEFAULT_PROJECTION_RETRY_BASE_MS,
    projectionRetryMaxMs = DEFAULT_PROJECTION_RETRY_MAX_MS,
    projectionRetryLimit = DEFAULT_PROJECTION_RETRY_LIMIT,
  }) {
    this.notifications = notifications;
    this.legacy = new LegacyTurnEndProjectionAdapter(notifications);
    this.terminalCommits = terminalCommits;
    this.attachmentRecoveryStore = attachmentRecoveryStore;
    this.resolveCodexTerminalAttachments = resolveCodexTerminalAttachments;
    this.runLifecycleTerminals = runLifecycleTerminals;
    this.taskRuns = taskRuns;
    this.persistHistory = persistHistory;
    this.readHistoryProjection = readHistoryProjection;
    this.readHistoryTerminal = readHistoryTerminal;
    this.projectTurn = projectTurn;
    this.flushTurnProjections = flushTurnProjections;
    this.ensureTurnUsageFact = ensureTurnUsageFact;
    this.readTurnProjection = readTurnProjection;
    this.recoverTurnCompletion = recoverTurnCompletion;
    this.finalizeRunDelivery = finalizeRunDelivery;
    this.releaseSettledPreviousRun = releaseSettledPreviousRun;
    this.rememberLastMessage = rememberLastMessage;
    this.rememberSeenTurn = rememberSeenTurn;
    this.saveState = saveState;
    this.logger = logger;
    this.now = now;
    this.commandTrace = commandTrace;
    this.isBackgroundThread = isBackgroundThread;
    this.sleep = sleep;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.projectionRetryBaseMs = Math.max(1, Number(projectionRetryBaseMs) || DEFAULT_PROJECTION_RETRY_BASE_MS);
    this.projectionRetryMaxMs = Math.max(this.projectionRetryBaseMs,
      Number(projectionRetryMaxMs) || DEFAULT_PROJECTION_RETRY_MAX_MS);
    this.projectionRetryLimit = Math.max(1, Math.floor(Number(projectionRetryLimit) || DEFAULT_PROJECTION_RETRY_LIMIT));
    this.delivering = new Set();
    this.recoveredOutbox = false;
  }

  #measure(stage, item, operation, metadata = {}) {
    return this.commandTrace?.measureBestEffort
      ? this.commandTrace.measureBestEffort(terminalTraceInput(stage, item, metadata), operation)
      : operation();
  }

  async #measureAttachmentLookup(terminal, operation) {
    const span = this.commandTrace?.startBestEffortSpan?.({
      ...terminalTraceInput("codex-terminal-attachment-lookup", terminal),
      recordStarted: true,
    });
    let outcome = "failed";
    try {
      const path = await operation();
      outcome = path ? "succeeded" : "unknown";
      return path;
    } finally {
      span?.finish({ outcome });
    }
  }

  async #withTelegramDeliveryLane(identity, operation) {
    const key = turnEndKey(identity);
    const previous = this.#telegramDeliveryLanes.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    this.#telegramDeliveryLanes.set(key, current);
    await previous;
    try {
      return await operation();
    } finally {
      if (this.#telegramDeliveryLanes.get(key) === current) this.#telegramDeliveryLanes.delete(key);
      release();
    }
  }

  withTelegramOutboxAttempt(item, operation) {
    if (!item?.intent?.terminalRevision) return operation();
    return this.#withTelegramDeliveryLane(item.intent, operation);
  }

  rememberCompletion(completion, body = "") {
    if (!completion || completion.aggregateOnly) return false;
    const finalAnswer = String(completion.finalAnswer ?? "").trim();
    const answer = completion.status === "failed" ? finalAnswer
      : String(body || finalAnswer || completion.message?.text || fallbackTurnEndMessage(completion.status)).trim();
    if (!answer && (completion.status !== "failed" || !Number(completion.terminalRevision))) return false;
    const responseAnnotationReferences = answer === finalAnswer
      ? normalizedCodexResponseAnnotationReferences(completion.responseAnnotationReferences) : [];
    this.rememberLastMessage({
      streamId: completion.streamId ?? null,
      provider: completion.provider,
      projectRoot: completion.projectRoot,
      threadId: completion.threadId,
      turnId: completion.turnId,
      startedAt: completion.startedAt,
      operationKind: completion.operationKind,
      prompt: completion.prompt,
      messageOrigin: completion.messageOrigin,
      userMessages: completion.userMessages,
      clientUserMessageId: completion.clientUserMessageId,
      status: completion.status,
    }, answer, {
      ...(responseAnnotationReferences.length ? { responseAnnotationReferences } : {}),
      updatedAt: completion.completedAt,
      ...(completion.terminalFailureCode ? { terminalFailureCode: completion.terminalFailureCode } : {}),
      ...(completion.terminalFailureDetail ? { terminalFailureDetail: completion.terminalFailureDetail } : {}),
      ...(Number.isSafeInteger(completion.terminalRevision) && completion.terminalRevision > 0
        ? { terminalRevision: completion.terminalRevision }
        : {}),
    });
    if (completion.turnId) this.rememberSeenTurn(completion, completion.turnId);
    return true;
  }

  async commit(completion, options = {}) {
    if (!this.terminalCommits) return { terminal: null, outbox: null, completion };
    const token = this.legacy.token(completion);
    const reference = this.legacy.reference(token);
    const runEvidence = token && options.run
      ? this.terminalCommits.legacyHandoffRunEvidence?.(completion, options.run) : null;
    const result = await this.terminalCommits.commit(completion, reference && options.expectedTerminalRevision == null
      ? { ...options, expectedTerminalRevision: reference.terminalRevision } : options);
    if (reference && result?.conflict && result.terminal?.terminalRevision > reference.terminalRevision) {
      this.legacy.markSuperseded(token);
    }
    if (token && result && this.legacy.token(completion) === token && !result.conflict && !result.absorbed
      && terminalCoversLegacyCompletion(completion, result.terminal, result.outbox)) {
      const { terminal, outbox } = result;
      this.legacy.confirm(completion, token, runEvidence && terminalCoversLegacyRunEvidence(runEvidence, terminal, outbox)
        ? runEvidence : null, legacyCompletionReference(completion, outbox));
    }
    return result;
  }

  async correctFromExactProviderTerminal(identity, terminal) {
    const result = await this.#withTelegramDeliveryLane(identity, async () => {
      const committed = await this.terminalCommits?.correctFromExactProviderTerminal(identity, terminal);
      if (committed?.terminal?.status === terminal.status && !committed.conflict && !committed.stale) {
        const priorRunTerminal = this.runLifecycleTerminals?.get(identity);
        if (priorRunTerminal && priorRunTerminal.status !== terminal.status) {
          const runCorrection = await this.runLifecycleTerminals.correctFromExactTerminal({ ...identity, status: terminal.status }, {
            priorStatus: priorRunTerminal.status,
            priorCommittedAt: priorRunTerminal.committedAt,
          });
          if (runCorrection.current?.status !== terminal.status) {
            throw new Error(`run terminal correction did not settle for ${identity.turnId}`);
          }
        }
      }
      return committed;
    });
    if (result?.corrected) await this.deliverOutbox(result.outbox, { projectionOnly: true });
    return result;
  }

  async deliver(completion, { run = null } = {}) {
    if (!completion) return false;
    if (this.terminalCommits) {
      const committed = await this.commit(completion, { run });
      return this.deliverOutbox(committed.outbox);
    }
    const key = turnEndKey(completion);
    if (this.notifications.hasDelivered(key) || this.delivering.has(key)) return false;
    this.delivering.add(key);
    try {
      const notificationBody = completion.finalAnswer
        || completion.message?.text
        || fallbackTurnEndMessage(completion.status);
      const notificationTitle = completion.message?.title
        || conciseTurnTitle(notificationBody, completion.status);
      const journal = await this.#measure("terminal-journal-project", completion, () => this.projectTurn(completion, {
        title: notificationTitle,
        body: notificationBody,
      }));
      this.rememberCompletion(completion, notificationBody);
      if (journal?.projectionError) {
        this.logger.error(
          `Journal projection deferred for turn ${completion.turnId}: ${journal.projectionError}`,
        );
      }
      this.notifications.markDelivered(key);
      await this.#measure("terminal-state-save", completion, () => this.saveState());
      return true;
    } finally {
      this.delivering.delete(key);
    }
  }

  async reconcileResponseAttachments(identity, options = {}) {
    if (!this.terminalCommits?.enrichResponseAttachments) return { enriched: false };
    const result = await this.terminalCommits.enrichResponseAttachments(identity, options);
    if (!result?.enriched) return result;
    await this.deliverOutbox(result.outbox);
    return { ...result, delivered: true };
  }

  async recoverJournalCompletion(identity, { expectedCompletedAt, apply = false } = {}) {
    if (!this.recoverTurnCompletion || identity?.provider !== "codex"
      || !terminalCompletionTime(expectedCompletedAt)) return { eligible: false, applied: false };
    const evidence = await this.terminalCommits?.completionTimeEvidence(identity, { verifyTelemetry: true });
    if (!evidence?.completedAt || evidence.sourceRevision === evidence.terminalRevision) {
      return { eligible: false, applied: false };
    }
    if (apply !== true) return this.recoverTurnCompletion(evidence, { expectedCompletedAt });
    const result = await this.terminalCommits.withCurrentCompletionRevision(evidence,
      () => this.recoverTurnCompletion(evidence, { expectedCompletedAt, apply: true }));
    return result ?? { eligible: false, applied: false, reason: "stale-terminal-revision" };
  }

  async #projectionInputs(item) {
    const terminalRevision = item.terminalRevision;
    const rawCompletion = item.payload?.completion ?? {};
    const needsCodexTime = item.provider === "codex"
      && !terminalCompletionTime(rawCompletion.completedAt, rawCompletion.startedAt);
    let recoveredCompletedAt = null;
    if (needsCodexTime) {
      recoveredCompletedAt = (await this.terminalCommits.completionTimeEvidence?.(item))?.completedAt || null;
    } else if (rawCompletion.completedAt == null && terminalRevision > 1) {
      recoveredCompletedAt = await this.terminalCommits.precedingProjectionCompletedAt?.(item);
    }
    const completion = {
      ...rawCompletion,
      ...(recoveredCompletedAt ? { completedAt: recoveredCompletedAt, resolveAccount: false } : {}),
      terminalRevision,
    };
    const history = { ...(item.payload?.history ?? {}), terminalRevision };
    const body = completion.finalAnswer || completion.message?.text || fallbackTurnEndMessage(completion.status);
    return { rawCompletion, completion, history, body, recoveredCompletedAt };
  }

  async #persistTerminalHistory(history, completion, body, {
    historyOnly = false, historyPriority = null, onHistoryWriteTiming, missingTurnOnly = false, reuseTerminalHistory = false,
  } = {}) {
    const result = await this.persistHistory(history, {
      answer: completion.status === "failed" ? completion.finalAnswer || "" : body,
      status: completion.status, active: false,
      ...(completion.terminalFailureCode ? { terminalFailureCode: completion.terminalFailureCode } : {}),
      ...(completion.terminalFailureDetail ? { terminalFailureDetail: completion.terminalFailureDetail } : {}),
      turnId: completion.turnId, terminalRevision: completion.terminalRevision, completedAt: completion.completedAt,
      ...(historyOnly ? { historyOnly: true } : {}),
      ...(missingTurnOnly ? { missingTurnOnly: true } : {}),
      ...(reuseTerminalHistory ? { reuseTerminalHistory: true } : {}),
      ...(historyPriority ? { historyPriority } : {}),
      ...(onHistoryWriteTiming ? { onHistoryWriteTiming } : {}),
    });
    if (result?.failed) {
      throw Object.assign(new Error(`history projection failed: ${result.error || "unknown error"}`), {
        code: result.code,
        errcode: result.errcode,
      });
    }
    return result;
  }

  async restoreMissingHistoryTurn(identity, { timing, interactiveRecovery = false } = {}) {
    if (await this.readHistoryProjection?.(identity)) return;
    const readTerminal = () => this.readHistoryTerminal?.(identity);
    const terminal = timing ? await timing.measure("history-missing-turn-terminal-read", readTerminal)
      : await readTerminal();
    if (!terminal || !projectionIdentityMatches(terminal, identity)
      || terminal.payload?.completion?.aggregateOnly === true
      || !projectionIdentityMatches(terminal.payload?.completion, identity)
      || !projectionIdentityMatches(terminal.payload?.history, identity)) return;
    const { completion, history, body } = await this.#projectionInputs(terminal);
    if (await this.readHistoryProjection?.(identity)) return;
    const projected = await this.#persistTerminalHistory(history, completion, body, {
      historyOnly: true,
      missingTurnOnly: identity.provider === "codex",
      historyPriority: interactiveRecovery ? "interactive" : null,
      onHistoryWriteTiming: timing?.sqliteMutation?.("history-missing-turn-replay-sqlite"),
    });
    return projected?.turn;
  }

  recoverLegacyCitation(identity) {
    return this.terminalCommits?.recoverLegacyCitation(identity);
  }

  async prepareStartupCommandAdmission() {
    if (!this.terminalCommits) return { reconciled: 0 };
    // Legacy entries without a message command can be migrated by the background drain.
    const legacy = this.legacy.values().filter(item => item.clientUserMessageId);
    const committed = new Set((await this.terminalCommits.committedProjectionKeys(legacy)).map(turnEndKey));
    await this.#migrateLegacyProjections(legacy.filter(item => !committed.has(turnEndKey(item))), { required: true });
    return this.terminalCommits.reconcileStartupCommands({
      activeRun: identity => (this.taskRuns?.values?.() ?? []).some(run => turnEndKey(run) === turnEndKey(identity)),
    });
  }

  reconcileConflictedCommands(isReady) {
    if (!isReady()) throw new Error("Terminal command recovery requires a Ready runtime");
    return this.terminalCommits.reconcileConflictedCommands({
      activeRun: identity => !isReady() || this.taskRuns.values().some(run => taskRunIsActive(run)
        && run.provider === identity.provider && run.threadId === identity.threadId
        && (run.turnId === identity.turnId || run.clientUserMessageId === identity.clientUserMessageId)),
    });
  }

  async deliverOutbox(item, {
    waitForProjection = null, projectionOnly = false, startupTraceId = null, backgroundRecovery = false,
  } = {}) {
    if (!item || !this.terminalCommits) return false;
    const key = turnEndKey(item);
    const deliveryKey = `${key}\0${item.terminalRevision}`;
    if (this.delivering.has(deliveryKey)) return false;
    this.delivering.add(deliveryKey);
    let claimed = null;
    let failedReadback;
    const measure = (stage, input, operation, metadata) => this.#measure(stage, input, operation,
      { ...(startupTraceId ? { startupTraceId } : {}), ...metadata });
    try {
      if ((item.channels?.projection?.state ?? item.state) === "pending") {
        claimed = await measure("terminal-claim", item,
          () => this.terminalCommits.claim(item, this.#projectionRetryCutoffs()));
        if (claimed) {
          const terminalRevision = claimed.terminalRevision;
          const readRevision = typeof this.terminalCommits.getRevision === "function"
            ? () => this.terminalCommits.getRevision(claimed)
            : typeof this.terminalCommits.get === "function"
              ? async () => (await this.terminalCommits.get(claimed))?.terminalRevision
              : null;
          const { rawCompletion, completion, history, body: notificationBody, recoveredCompletedAt } = await this.#projectionInputs(claimed);
          const notificationTitle = completion.message?.title
            || conciseTurnTitle(notificationBody, completion.status);
          let projection = this.readTurnProjection
            ? await measure("terminal-projection-readback", claimed, () => this.readTurnProjection(completion))
            : null;
          const needsCodexTime = claimed.provider === "codex"
            && !terminalCompletionTime(rawCompletion.completedAt, rawCompletion.startedAt);
          const sparseTime = !rawCompletion.completedAt || needsCodexTime;
          if (needsCodexTime && !recoveredCompletedAt) {
            completion.completedAt = projectionIdentityMatches(projection?.record, completion)
              ? terminalCompletionTime(projection.record.completedAt, completion.startedAt)
              : "";
          }
          let journalCurrent = projectionRecordMatches(projection, completion, notificationBody);
          const repairHistoryDate = recoveredCompletedAt && projectionIdentityMatches(projection?.record, completion)
            && projection.record.completedAt !== recoveredCompletedAt;
          const historyMissing = journalCurrent && completion.aggregateOnly !== true && this.readHistoryProjection
            && !await measure("terminal-history-readback", claimed, () => this.readHistoryProjection(completion));
          // The Journal and chat are independent projections, including during retry.
          if (historyMissing || !journalCurrent || sparseTime || preservesReportedUsage(projection?.record, completion)) {
            await measure("terminal-history-persist", claimed,
              () => this.#persistTerminalHistory(history, completion, notificationBody, {
                historyOnly: Boolean(historyMissing), historyPriority: backgroundRecovery ? "background" : null,
                reuseTerminalHistory: !journalCurrent,
              }));
            // The exact final is already durable and readable by task-history.
            // Publish its existing last-message projection before accounting or
            // the global journal index can stall. This is not an outbox ACK:
            // all projection checks below still own acknowledgement/recovery.
            if (readRevision) {
              const currentRevision = await measure("terminal-revision-read", claimed, readRevision);
              if (currentRevision !== terminalRevision) return false;
            }
            this.rememberCompletion(completion, notificationBody);
            if (journalCurrent) {
              projection = await measure("terminal-projection-readback", claimed, () => this.readTurnProjection(completion));
              journalCurrent = projectionRecordMatches(projection, completion, notificationBody);
            }
          }
          if (!journalCurrent) {
            const matchingRecord = existingProjectionRecordMatches(projection, completion, notificationBody);
            const projectedCompletion = claimed.attempts > 1
              ? { ...completion, resolveAccount: false }
              : completion;
            if (!matchingRecord) {
              // Reuse only prior journal time for this exact turn, never a value
              // inferred from the current wall clock on every replay.
              const record = projection?.record;
              const journalCompletion = completion.completedAt == null
                && projectionIdentityMatches(record, completion)
                && Number.isFinite(Date.parse(record.completedAt))
                ? { ...projectedCompletion, completedAt: record.completedAt }
                : projectedCompletion;
              await measure("terminal-journal-project", claimed, async () => {
                const journal = await this.projectTurn(journalCompletion, {
                  title: notificationTitle,
                  body: notificationBody,
                  ...(this.flushTurnProjections ? { deferProjection: true } : {}),
                });
                if (journal?.projectionError) throw unconfirmedProjectionError(journal);
              });
            }
            if (this.ensureTurnUsageFact) {
              await measure("terminal-usage-fact", claimed,
                () => this.ensureTurnUsageFact(projectedCompletion, { traceCommandId: terminalTraceCommandId(claimed) }));
            }
            let flushFailure = null;
            if (waitForProjection) {
              const batchResult = await measure("terminal-projection-batch-wait", claimed,
                () => waitForProjection(projectedCompletion));
              flushFailure = batchResult?.error ?? null;
            } else if (this.flushTurnProjections) {
              const flushed = await measure("terminal-projection-flush", claimed,
                () => this.flushTurnProjections([projectedCompletion]));
              if (!flushed || (flushed.projected !== true && flushed.reason !== "unchanged")
                || flushed.projectionError) flushFailure = unconfirmedProjectionError(flushed);
            }
            projection = this.readTurnProjection
              ? await measure("terminal-projection-readback", claimed, () => this.readTurnProjection(projectedCompletion))
              : null;
            if (this.readTurnProjection && !projectionRecordMatches(projection, projectedCompletion, notificationBody)) {
              failedReadback = {
                recordPresent: Boolean(projection?.record),
                projectionCurrent: projection?.current,
                indexFresh: projection?.indexFresh,
                usageFactMatches: projection?.usageFactMatches,
              };
              if (flushFailure) throw flushFailure;
              const readbackError = new Error(`terminal projection readback is incomplete for ${completion.turnId}`);
              readbackError.code = projection?.record ? "JOURNAL_REVISION_CONFLICT" : "TERMINAL_PROJECTION_INCOMPLETE";
              throw readbackError;
            }
            if (!this.readTurnProjection && flushFailure) throw flushFailure;
          }
          if (readRevision) {
            const currentRevision = await measure("terminal-revision-read", claimed, readRevision);
            if (currentRevision !== terminalRevision) return false;
          }
          if (repairHistoryDate) {
            // The history owner merges existing journal records. Publish the corrected date
            // again after the record and its derived projections have been verified.
            await measure("terminal-history-persist", claimed,
              () => this.#persistTerminalHistory(history, completion, notificationBody, {
                historyPriority: backgroundRecovery ? "background" : null,
              }));
          }
          this.rememberCompletion(completion, notificationBody);
          this.legacy.markProjected(completion);
          await measure("terminal-state-save", completion, () => this.saveState());
          const ackIdentity = recoveredCompletedAt && claimed.provider === "codex"
            ? { ...claimed, resolvedCompletedAt: recoveredCompletedAt } : claimed;
          const acknowledged = await measure("terminal-outbox-ack", claimed,
            () => this.terminalCommits.acknowledge(ackIdentity));
          if ((waitForProjection || recoveredCompletedAt) && !acknowledged) return false;
          if (acknowledged && rawCompletion.runId) {
            const { provider, threadId, turnId } = ackIdentity;
            await this.releaseSettledPreviousRun?.(rawCompletion.runId, { provider, threadId, turnId, terminalRevision });
          }
          const commandId = String(history.clientUserMessageId ?? completion.clientUserMessageId ?? "").trim();
          if (!projectionOnly) {
            this.commandTrace?.recordBestEffort?.({
              commandId,
              stage: "projection-visible",
              outcome: "succeeded",
              transport: String(history.clientSource ?? "server-runtime").trim().toLowerCase() || "server-runtime",
              metadata: {
                provider: completion.provider,
                threadId: completion.threadId,
                turnId: completion.turnId,
                terminalRevision,
                surface: "server-read-model",
              },
            });
          }
        }
      }
      const telegram = projectionOnly ? null
        : await measure("terminal-telegram-intent", claimed ?? item,
          () => this.#materializeTelegramIntent(claimed ?? item));
      return { projection: Boolean(claimed), telegram };
    } catch (error) {
      if (claimed) {
        await measure("terminal-outbox-retry", claimed, () => this.terminalCommits.retry(claimed, error), failedReadback).then(() => {
          if (transientTurnProjectionFailure(error)) this.#scheduleProjectionRetry(claimed.attempts);
        }).catch((retryError) => {
          this.logger.error(
            `Cannot return terminal revision ${claimed.terminalRevision} for ${claimed.turnId} to retry:`,
            retryError,
          );
        });
      }
      throw error;
    } finally {
      this.delivering.delete(deliveryKey);
    }
  }

  holdAttachmentRecovery(identity) {
    const key = turnEndKey(identity);
    this.#heldAttachmentRecoveries.add(key);
    return () => {
      this.#heldAttachmentRecoveries.delete(key);
      this.#scheduleAttachmentRecovery(0);
    };
  }

  #scheduleAttachmentRecovery(delay) {
    if (!this.#projectionRecoveryEnabled || !this.attachmentRecoveryStore
      || !this.resolveCodexTerminalAttachments) return;
    if (this.#attachmentRecoveryDrain) {
      this.#attachmentRecoveryWake = true;
      return;
    }
    if (this.#attachmentRecoveryTimer !== null) this.clearTimer(this.#attachmentRecoveryTimer);
    this.#attachmentRecoveryTimer = this.setTimer(() => {
      this.#attachmentRecoveryTimer = null;
      this.#attachmentRecoveryDrain = this.#recoverAttachments().catch(error => {
        this.logger.error("Cannot retry terminal attachment recovery:", error?.code ?? error?.name);
        return ATTACHMENT_RECOVERY_RETRY_MS;
      }).then(nextDelay => {
        this.#attachmentRecoveryDrain = null;
        const delay = this.#attachmentRecoveryWake ? 0 : nextDelay;
        this.#attachmentRecoveryWake = false;
        if (delay !== null) this.#scheduleAttachmentRecovery(delay);
      });
    }, delay);
    this.#attachmentRecoveryTimer?.unref?.();
  }

  async #recoverAttachments() {
    // At most one scan per timer turn, outside the terminal transaction.
    const store = this.attachmentRecoveryStore;
    const jobs = await store.nextAttachmentRecoveries();
    const job = jobs.find(candidate => !this.#heldAttachmentRecoveries.has(turnEndKey(candidate)));
    if (!job) return jobs.length ? ATTACHMENT_RECOVERY_RETRY_MS : null;
    if (job.retryAtMs > this.now()) return job.retryAtMs - this.now();
    const terminal = await store.get(job);
    if (!terminal) {
      await store.updateAttachmentRecovery(job, null);
      return 0;
    }
    let complete = false;
    let check = "no-complete-evidence";
    let reusedImages = false;
    const span = this.commandTrace?.startBestEffortSpan?.({
      ...terminalTraceInput("codex-terminal-attachment-recovery", terminal),
      recordStarted: true,
    });
    let outcome = "failed";
    let retryDelayMs = null;
    let currentTerminal = terminal;
    try {
      try {
        const result = await this.reconcileResponseAttachments(job, {
          mergeRecovered: true,
          resolveAttachments: () => this.resolveCodexTerminalAttachments(
            { ...job.details, threadId: job.threadId, historicalRecovery: true },
            job.turnId,
            {
              imageGenerationCount: job.details.imageGenerationCount,
              verifySnapshotCompleteness: true,
              onRolloutLookup: operation => this.#measureAttachmentLookup(terminal, operation),
              onRecoveryCheck: (result, details) => { check = result; reusedImages = details?.reusedImages === true; },
              onSettled: () => { complete = true; },
            },
          ),
        });
        currentTerminal = result?.terminal ?? terminal;
      } catch (error) {
        this.logger.error("Cannot reconcile terminal attachments:", error?.code ?? error?.name);
        complete = false;
        check = "reconciliation-failed";
      }
      const missingGeneratedImage = [currentTerminal.payload?.completion, currentTerminal.payload?.history]
        .some(item => Array.isArray(item?.responseAttachments) && item.responseAttachments.some(attachment =>
          attachment?.missing === true && String(attachment.id ?? "").startsWith("codex-generated-")));
      // Discovery can temporarily lose access to the rollout after the exact
      // attachment was recorded. That cannot settle this still-missing file.
      if (missingGeneratedImage) complete = false;
      const hasImageEvidence = missingGeneratedImage || check === "image-evidence"
        || job.details.imageGenerationCount > 0 || job.details.generatedImageSources?.length > 0;
      const previousQuietAttempts = Number.isSafeInteger(job.details.quietAttempts)
        ? Math.max(0, job.details.quietAttempts) : 0;
      const quietAttempts = hasImageEvidence ? 0
        : Math.min(previousQuietAttempts + 1, ATTACHMENT_RECOVERY_MAX_QUIET_ATTEMPTS);
      if (!complete) retryDelayMs = Math.min(ATTACHMENT_RECOVERY_MAX_RETRY_MS,
        ATTACHMENT_RECOVERY_RETRY_MS * 2 ** (hasImageEvidence ? 0 : quietAttempts - 1));
      await store.updateAttachmentRecovery(job, complete ? null : this.now() + retryDelayMs, quietAttempts);
      outcome = complete ? "succeeded" : "unknown";
    } finally {
      span?.finish({ outcome, metadata: { recoveryCheck: complete ? "settled" : check, retryDelayMs, reusedImages } });
    }
    return 0;
  }

  startProjectionRecovery() {
    if (!this.#projectionRecoveryEnabled) {
      this.#projectionRecoveryEnabled = true;
      this.#readyAnswerRecovery?.owner?.resume();
      this.#scheduleProjectionRetry(0, 0);
    }
    this.#scheduleAttachmentRecovery(0);
  }

  stopProjectionRecovery() {
    this.#projectionRecoveryEnabled = false;
    if (this.#attachmentRecoveryTimer !== null) this.clearTimer(this.#attachmentRecoveryTimer);
    this.#attachmentRecoveryTimer = null;
    if (this.#projectionRetryTimer) this.clearTimer(this.#projectionRetryTimer.handle);
    this.#projectionRetryTimer = null;
    this.#projectionFollowup = null;
  }

  #scheduleProjectionRetry(attempts = 1, explicitDelay = null) {
    if (!this.#projectionRecoveryEnabled || attempts >= this.projectionRetryLimit) return false;
    const delay = explicitDelay == null
      ? Math.min(this.projectionRetryMaxMs, this.projectionRetryBaseMs * (2 ** Math.max(0, attempts - 1)))
      : Math.max(0, Number(explicitDelay) || 0);
    const dueAt = performance.now() + delay;
    const pending = this.#projectionRetryTimer;
    if (pending && pending.dueAt <= dueAt) return false;
    if (pending) this.clearTimer(pending.handle);
    const timer = { dueAt, handle: null };
    this.#projectionRetryTimer = timer;
    timer.handle = this.setTimer(async () => {
      if (this.#projectionRetryTimer !== timer) return;
      this.#projectionRetryTimer = null;
      const drain = explicitDelay == null ? this.#projectionDrain : null;
      const logFailure = error => this.logger.error("Cannot retry terminal projections:", error.message);
      const retry = this.retryPendingProjections().catch(logFailure);
      // The title backfill runs now and can rearm the shared timer. A fast wake
      // also needs one follow-up drain if the current pass had already listed its rows.
      if (drain && this.#projectionFollowup?.drain !== drain) {
        const followup = { drain };
        this.#projectionFollowup = followup;
        await drain.catch(() => {});
        if (this.#projectionFollowup === followup) {
          this.#projectionFollowup = null;
          await this.#drainProjections({}).catch(logFailure);
        }
      }
      await retry;
    }, delay);
    return true;
  }

  async #materializeTelegramIntent(item) {
    return this.#withTelegramDeliveryLane(item, async () => {
      const channel = item?.channels?.telegram;
      if (!channel || !["intent", "uncertain"].includes(channel.state)) return null;
      const current = await this.terminalCommits.get(item);
      if (current?.terminalRevision !== item.terminalRevision) return null;
      if (this.isBackgroundThread(item)) {
        if (channel.state === "intent") {
          await this.terminalCommits.failChannel(item, { error: "Background Thread has no user notification" });
        }
        return null;
      }
      if (!channel.intent || typeof this.finalizeRunDelivery !== "function") {
        throw new Error("Telegram terminal intent cannot be materialized");
      }
      const intent = channel.intent;
      return this.finalizeRunDelivery({ ...intent.run }, {
        answer: intent.answer,
        message: intent.message,
        speechText: intent.speechText,
        forceSpeechButton: intent.forceSpeechButton === true,
        deliver: true,
        silent: intent.silent === true,
        complete: false,
        refreshDiff: false,
        description: intent.description,
        terminalIntent: {
          id: intent.id,
          provider: item.provider,
          threadId: item.threadId,
          turnId: item.turnId,
          terminalRevision: item.terminalRevision,
          channel: "telegram",
          supersedeKey: `${item.provider}\0${item.threadId}\0${item.turnId}\0telegram`,
        },
      });
    });
  }

  async retryPendingProjections({ recoverProjecting = false, startupTraceId = null, signal, titleRecoveryOwner } = {}) {
    signal?.throwIfAborted();
    if (recoverProjecting && this.terminalCommits?.backfillReadyAnswerTitles) {
      this.#readyAnswerRecovery ??= { startupTraceId, signal, owner: titleRecoveryOwner };
    }
    // Both projections read committed terminals. A journal/usage batch can stay
    // open while the answer list already needs its saved titles and origins.
    const [projection, titles] = await Promise.allSettled([
      this.#drainProjections({ recoverProjecting, startupTraceId, signal }),
      this.#restoreReadyAnswerTitles(),
    ]);
    if (titles.status === "rejected") throw titles.reason;
    if (projection.status === "rejected") throw projection.reason;
    return projection.value;
  }

  #restoreReadyAnswerTitles() {
    if (this.#readyAnswerBackfill || !this.#readyAnswerRecovery) return this.#readyAnswerBackfill;
    // Retain unfinished work across quiesce. Each attempt captures one generation.
    const { startupTraceId, signal: initialSignal, owner } = this.#readyAnswerRecovery;
    const signal = owner?.currentSignal() ?? initialSignal;
    if (signal?.aborted) {
      this.#retryReadyAnswerTitles();
      return;
    }
    this.#readyAnswerBackfill = Promise.resolve().then(() =>
      this.#measure("terminal-ready-title-backfill", null,
        () => this.terminalCommits.backfillReadyAnswerTitles({ signal }), { startupTraceId }))
      .then(() => { this.#readyAnswerRecovery = null; })
      .finally(() => {
        this.#readyAnswerBackfill = null;
        this.#retryReadyAnswerTitles();
      });
    owner?.track(this.#readyAnswerBackfill);
    return this.#readyAnswerBackfill;
  }

  #retryReadyAnswerTitles() {
    if (!this.#readyAnswerRecovery) return;
    const { owner, signal } = this.#readyAnswerRecovery;
    if ((owner?.currentSignal() ?? signal)?.aborted) {
      // Quiesce can consume the only timer while the journal drain is held.
      if (owner) owner.onResume(() => this.#scheduleProjectionRetry(0, 0));
      else this.#readyAnswerRecovery = null;
      return;
    }
    this.#scheduleProjectionRetry(0, this.projectionRetryMaxMs);
  }

  async #drainProjections({ recoverProjecting, startupTraceId, signal }) {
    signal?.throwIfAborted();
    if (this.#projectionDrain) {
      if (!recoverProjecting || this.recoveredOutbox) return this.#projectionDrain;
      // An ordinary timer may have started first. Restore abandoned claims once
      // its current drain settles, without racing either owner.
      await this.#projectionDrain.catch(() => {});
      return this.#drainProjections({ recoverProjecting, startupTraceId, signal });
    }
    const drain = this.#retryPendingProjections({ recoverProjecting, startupTraceId, signal })
      .finally(() => {
        if (this.#projectionDrain === drain) this.#projectionDrain = null;
        if (this.#projectionRecoveryEnabled) {
          this.#scheduleProjectionRetry(0, this.projectionRetryMaxMs);
        }
      });
    this.#projectionDrain = drain;
    return drain;
  }

  async #migrateLegacyProjections(completions = this.legacy.values(), { required = false, signal } = {}) {
    const migratedOutbox = [];
    const runFor = ({ provider, threadId, turnId }) =>
      this.taskRuns.forEvent({ provider, threadId, turnId, allowThreadFallback: true });
    const running = run => run && ["running", "finishing"].includes(run.status);
    const handedOff = (completion, token, run) => {
      if (this.legacy.superseded(token)) return true;
      if (!this.legacy.handedOff(token)) return false;
      if (!run) return true;
      // A late run can supply new evidence without changing the notification.
      const evidence = this.terminalCommits.legacyHandoffRunEvidence?.(completion, run);
      return Boolean(evidence && this.legacy.handedOff(token, evidence));
    };
    for (let offset = 0; offset < completions.length; offset += LEGACY_HANDOFF_PAGE_SIZE) {
      signal?.throwIfAborted();
      const candidates = completions.slice(offset, offset + LEGACY_HANDOFF_PAGE_SIZE).flatMap(completion => {
        const run = runFor(completion);
        const token = this.legacy.token(completion);
        return running(run) || handedOff(completion, token, run) ? [] : [{ completion, token, run }];
      });
      const checkable = candidates.filter(({ token, run }) => token && !run);
      if (!required && checkable.length && this.terminalCommits?.confirmLegacyHandoffs) {
        try {
          const covered = await this.#measure("terminal-legacy-handoff-read", null,
            () => this.terminalCommits.confirmLegacyHandoffs(checkable.map(({ completion }) => completion), signal,
              { withReferences: true }),
            { candidateCount: checkable.length });
          for (const proof of covered) {
            const index = typeof proof === "number" ? proof : proof.index;
            const { completion, token } = checkable[index];
            this.legacy.confirm(completion, token, null, typeof proof === "number" ? null : proof.reference);
          }
        } catch (error) {
          signal?.throwIfAborted();
          this.logger.error("Cannot confirm legacy terminal handoff:", error.code ?? error.name);
        }
      }
      for (const { completion, token } of candidates) {
        signal?.throwIfAborted();
        const currentToken = this.legacy.token(completion);
        const run = runFor(completion);
        if ((token && !currentToken) || running(run) || handedOff(completion, currentToken, run)) continue;
        try {
          const result = await (this.terminalCommits ? this.commit(completion, { run }) : this.deliver(completion, { run }));
          const outbox = result?.outbox;
          // Existing revisions come from the durable eligible page.
          if (result?.created && outbox && (outbox.channels?.projection?.state ?? outbox.state) === "pending") {
            migratedOutbox.push(outbox);
          }
        } catch (error) {
          this.logger.error(`Cannot deliver pending turn-end notification ${completion.turnId}:`, error.message);
          if (required) throw error;
        }
      }
    }
    return migratedOutbox;
  }

  #projectionRetryCutoffs() {
    return {
      missingProjectRetryBefore: new Date(this.now() - MISSING_JOURNAL_PROJECT_RETRY_MS).toISOString(),
      missingProjectStartupBefore: this.#startupProjectionRetryBefore,
    };
  }

  async #retryPendingProjections({ recoverProjecting, startupTraceId, signal }) {
    const trace = startupTraceId ? { startupTraceId } : {};
    const recoveringAfterStartup = this.terminalCommits && recoverProjecting && !this.recoveredOutbox;
    if (recoveringAfterStartup) {
      // The store stamps renewed projection attempts with the system clock.
      // Keep this cutoff across startup batches, so a failed attempt is not
      // eligible for the startup exception a second time.
      const startupRetryBefore = new Date().toISOString();
      await this.#measure("terminal-outbox-recover", null, () => this.terminalCommits.recoverProjecting(), trace);
      this.#startupProjectionRetryBefore = startupRetryBefore;
      this.recoveredOutbox = true;
    }
    if (this.terminalCommits?.readLegacyCompletionReferences) {
      await this.notifications?.recoverCompletionReferences?.(
        (references, signal) => this.terminalCommits.readLegacyCompletionReferences(references, signal),
        this.commandTrace, { signal });
    }
    const migrate = () => this.#migrateLegacyProjections(this.legacy.values(), { signal });
    const migratedOutbox = startupTraceId && this.commandTrace?.measureBestEffort
      ? await this.commandTrace.measureBestEffort({
        commandId: `startup:${startupTraceId}`,
        stage: "terminal-legacy-migration",
        transport: "server-runtime",
        metadata: trace,
      }, migrate)
      : await migrate();
    if (!this.terminalCommits) return { processed: 0 };
    // A project lookup failure is durable, including rows written by older
    // versions. Fast wakes for unrelated turns must not reclaim those rows.
    // Startup can resolve the project with a new configuration or checkout.
    const pending = [...new Map([
      ...migratedOutbox,
      ...await this.#measure("terminal-outbox-list", null,
        () => this.terminalCommits.pendingProjections({
          limit: 100,
          signal,
          ...this.#projectionRetryCutoffs(),
        }), trace),
    ].map((item) => [`${turnEndKey(item)}\0${item.terminalRevision}`, item])).values()];
    if (this.flushTurnProjections) {
      for (let offset = 0; offset < pending.length; offset += 16) {
        signal?.throwIfAborted();
        await this.#deliverProjectionBatch(pending.slice(offset, offset + 16), startupTraceId);
      }
      return { processed: pending.length };
    }
    for (const item of pending) {
      signal?.throwIfAborted();
      await this.deliverOutbox(item, { projectionOnly: true, startupTraceId, backgroundRecovery: true }).catch((error) => {
        this.logger.error(
          `Cannot project terminal revision ${item.terminalRevision} for ${item.turnId}:`,
          error.message,
        );
      });
    }
    return { processed: pending.length };
  }

  async retryPendingTelegram({ startupTraceId, signal } = {}) {
    if (!this.terminalCommits) return { processed: 0 };
    const trace = startupTraceId ? { startupTraceId } : {};
    const pending = await this.#measure("terminal-outbox-list", null,
      () => this.terminalCommits.pending({ channel: "telegram", signal }), trace);
    let processed = 0;
    for (const item of pending) {
      signal?.throwIfAborted();
      if (!["intent", "uncertain"].includes(item.channels?.telegram?.state)) continue;
      await this.#measure("terminal-telegram-intent", item, () => this.#materializeTelegramIntent(item), trace);
      processed += 1;
    }
    return { processed };
  }

  async retryPending({ recoverProjecting = true, includeTelegram = true } = {}) {
    const projection = await this.retryPendingProjections({ recoverProjecting });
    const telegram = includeTelegram ? await this.retryPendingTelegram() : { processed: 0 };
    return { projection, telegram };
  }

  async #deliverProjectionBatch(items, startupTraceId) {
    const prepared = [];
    const deliveries = [];
    const staging = [];
    for (const [index, item] of items.entries()) {
      let arrive;
      const staged = new Promise((resolve) => { arrive = resolve; });
      const delivery = this.deliverOutbox(item, {
        projectionOnly: true,
        backgroundRecovery: true,
        startupTraceId,
        waitForProjection: (completion) => new Promise((resolve, reject) => {
          prepared.push({ index, completion, resolve, reject, delivery });
          arrive();
        }),
      }).catch((error) => {
        this.logger.error(
          `Cannot project terminal revision ${item.terminalRevision} for ${item.turnId}:`,
          error.message,
        );
      }).finally(() => arrive());
      deliveries.push(delivery);
      // Each exact revision retains its history/ledger ordering. Independent
      // revisions in this already-bounded page need not await each other's IO.
      staging.push(staged);
    }
    await Promise.all(staging);
    prepared.sort((left, right) => left.index - right.index);
    let projectionError = null;
    if (prepared.length) {
      try {
        const projection = await this.#measure("terminal-projection-batch-flush", prepared[0].completion,
          () => this.flushTurnProjections(prepared.map((entry) => entry.completion)),
          { batchSize: prepared.length, ...(startupTraceId ? { startupTraceId } : {}) });
        if (!projection || (projection.projected !== true && projection.reason !== "unchanged")
          || projection.conflict || projection.projectionDeferred || projection.projectionError) {
          throw unconfirmedProjectionError(projection);
        }
      } catch (error) {
        projectionError = error;
      }
    }
    for (const entry of prepared) {
      entry.resolve(projectionError ? { error: projectionError } : { projected: true });
    }
    // Admit all persistence fences together so the existing state owner can
    // coalesce them. Each delivery still awaits its own durable save before ACK.
    await Promise.all(deliveries);
  }

  async waitForCompletion(identity, timeoutMs = 2_000) {
    const deadline = this.now() + timeoutMs;
    while (this.now() < deadline) {
      const terminal = await this.terminalCommits?.get(identity);
      if (terminal) return {
        ...(terminal.payload?.completion ?? {}),
        terminalRevision: terminal.terminalRevision,
      };
      const completion = this.legacy.completion(identity);
      if (completion?.usageReported || completion?.imageGenerationCount > 0 || Number(completion?.estimatedCredits) > 0) return completion;
      await this.sleep(50);
    }
    const terminal = await this.terminalCommits?.get(identity);
    return terminal ? {
      ...(terminal.payload?.completion ?? {}),
      terminalRevision: terminal.terminalRevision,
    } : this.legacy.completion(identity);
  }
}
