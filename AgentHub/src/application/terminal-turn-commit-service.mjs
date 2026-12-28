import { createHash } from "node:crypto";
import { applyTerminalFailureFields, terminalFailureFields } from "../domain/provider-terminal-failure.mjs";
import { setImmediate } from "node:timers/promises";
import {
  mergeTerminalResponseAttachments, normalizeProviderRunTerminalStatus, terminalMessageCommandEvidence,
  terminalResponseAttachmentKey,
} from "../domain/provider-run-terminal.mjs";
import { providerTurnAcceptance } from "../domain/task-runs.mjs";
import { providerTerminalCompletionTime, terminalCompletionTime } from "../domain/turn-completion-time.mjs";

import {
  consistentInterstreamRecordIdentity,
  interstreamMessageDetails,
  normalizeInterstreamClientUserMessageId,
  sameAuditedInterstreamOrigin,
} from "../domain/interstream-message.mjs";

function usageIdentity(completion) {
  const value = {
    usage: completion?.usage ?? {},
    usageReported: completion?.usageReported === true,
    ...(completion?.imageGenerationCount > 0 && !completion.estimatedCredits
      ? { imageGenerationCount: completion.imageGenerationCount } : {}),
    estimatedCredits: Number(completion?.estimatedCredits) || 0,
    estimateKind: String(completion?.estimateKind ?? ""),
    model: String(completion?.model ?? ""),
    serviceTier: String(completion?.serviceTier ?? ""),
  };
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function terminalKey(value) {
  return [value?.provider, value?.threadId, value?.turnId]
    .map((part) => String(part ?? "").trim())
    .join("\0");
}

// Compatibility for retained terminals written while rollout-body auditing
// replaced the admitted origin. Remove with support for those retained rows.
function matchesLegacyInterstreamConflict(terminal, command, record) {
  const { payload, terminalRevision } = terminal;
  const { completion, history, identity } = payload ?? {};
  const id = command.clientUserMessageId;
  if (!command.exactReceipt || !id.startsWith("mcp:") || record?.state !== "started"
    || record.revision !== command.revision || !command.runId
    || terminal.provider !== "codex" || payload?.commandIdentityConflicted
    || history?.commandIdentityConflicted !== true || terminalRevision !== payload.terminalRevision
    || identity?.terminalRevision !== terminalRevision
    || [identity, history, completion].some(value => terminalKey(value) !== terminalKey(terminal))
    || history.operationKind !== "user-turn" || completion.operationKind !== "user-turn"
    || history.id !== command.runId || completion.runId !== command.runId
    || !Array.isArray(history.userMessages)
    || record.receipt?.provider !== terminal.provider || record.receipt?.threadId !== terminal.threadId
    || history.clientUserMessageId || completion.clientUserMessageId
    || history.messageOrigin || completion.messageOrigin) return false;

  const { id: startId } = terminalMessageCommandEvidence({
    history: { ...history, commandIdentityConflicted: false },
  }, terminal);
  const receiptOrigin = record.receipt?.result?.origin;
  const retainedOrigin = interstreamMessageDetails(history.promptPreview)?.origin;
  const strippedRoot = history.userMessages.filter(message =>
    message?.role === "user" && message.kind === "interstream" && message.itemId === id
    && !message.clientUserMessageId && !message.origin && !message.messageOrigin
    && /^(?:codex-rollout|codex-app-server):[a-f0-9]{64}$/u.test(message.sourceOccurrenceId ?? ""));
  return startId === id && record.result?.clientUserMessageId === id
    && record.receipt?.result?.clientUserMessageId === id && id === `mcp:${receiptOrigin?.requestId}`
    && strippedRoot.length === 1 && sameAuditedInterstreamOrigin(retainedOrigin, receiptOrigin);
}

function responseAttachments(value) {
  return Array.isArray(value) ? value.map((item) => structuredClone(item)) : [];
}

function sameAttachments(left, right) {
  if (left.length !== right.length) return false;
  return left.every((item, index) => (
    terminalResponseAttachmentKey(item) === terminalResponseAttachmentKey(right[index])
    && (item?.missing === true) === (right[index]?.missing === true)
  ));
}

function generatedOutputAttachments(value) {
  return value.filter((item) => /^codex-generated-/u.test(String(item?.id ?? "")));
}

function richerAttachments(current, candidate) {
  if (!candidate.length) return current;
  if (candidate.length > current.length) return candidate;
  if (candidate.length < current.length) return current;
  const sameIdentity = candidate.every((item, index) => (
    terminalResponseAttachmentKey(item) === terminalResponseAttachmentKey(current[index])
  ));
  if (!sameIdentity) return current;
  const currentMissing = current.filter((item) => item?.missing === true).length;
  const candidateMissing = candidate.filter((item) => item?.missing === true).length;
  return candidateMissing < currentMissing ? candidate : current;
}

function historySnapshot(run, completion) {
  const source = run ?? {};
  const rootMessage = (Array.isArray(source.userMessages) ? source.userMessages : [])
    .find((message) => message?.role === "user") ?? null;
  const identity = consistentInterstreamRecordIdentity({
    clientUserMessageIds: [
      source.clientUserMessageId,
      completion.clientUserMessageId,
      rootMessage?.clientUserMessageId,
    ],
    origins: [
      source.messageOrigin,
      completion.messageOrigin,
      rootMessage?.origin ?? rootMessage?.messageOrigin,
    ],
  });
  const userMessages = (Array.isArray(source.userMessages) ? source.userMessages : []).map((message) => {
    const value = structuredClone(message);
    const messageIdentity = consistentInterstreamRecordIdentity({
      clientUserMessageIds: [value?.clientUserMessageId],
      origins: [value?.origin ?? value?.messageOrigin],
    });
    if (messageIdentity.conflicted || (message === rootMessage && identity.conflicted)) {
      delete value.clientUserMessageId;
      delete value.origin;
      delete value.messageOrigin;
      return value;
    }
    if (messageIdentity.clientUserMessageId) {
      value.clientUserMessageId = messageIdentity.clientUserMessageId;
    }
    return value;
  });
  const responseAnnotationReferences = Array.isArray(completion.responseAnnotationReferences)
    && completion.responseAnnotationReferences.length
    ? completion.responseAnnotationReferences
    : source.responseAnnotationReferences;
  return {
    id: String(source.id ?? "").trim() || null,
    streamId: source.streamId ?? completion.streamId ?? null,
    provider: completion.provider,
    projectRoot: completion.projectRoot,
    threadId: completion.threadId,
    turnId: completion.turnId,
    operationKind: completion.operationKind ?? source.operationKind,
    taskTitle: completion.taskTitle,
    promptPreview: String(source.rawPrompt ?? source.promptPreview ?? completion.prompt ?? ""),
    responseText: String(completion.finalAnswer ?? source.responseText ?? ""),
    ...(responseAnnotationReferences?.length
      ? {
        responseAnnotationReferences: structuredClone(
          responseAnnotationReferences,
        ),
      }
      : {}),
    ...(identity.conflicted ? { commandIdentityConflicted: true } : {}),
    responseItemId: String(source.responseItemId ?? ""),
    clientUserMessageId: identity.conflicted
      ? null
      : normalizeInterstreamClientUserMessageId(
        identity.clientUserMessageId ?? completion.clientUserMessageId,
      ),
    ...(!identity.conflicted && identity.messageOrigin
      ? { messageOrigin: structuredClone(identity.messageOrigin) }
      : {}),
    submittedAt: source.submittedAt ?? source.userMessages?.[0]?.submittedAt ?? source.userMessages?.[0]?.time ?? source.startedAt ?? null,
    userMessages,
    activities: Array.isArray(source.activities) ? structuredClone(source.activities) : [],
    activityGroups: Array.isArray(source.activityGroups) ? structuredClone(source.activityGroups) : [],
    messageAttachments: Array.isArray(source.messageAttachments)
      ? structuredClone(source.messageAttachments)
      : [],
    responseAttachments: Array.isArray(source.responseAttachments)
      ? structuredClone(source.responseAttachments)
      : Array.isArray(completion.responseAttachments)
        ? structuredClone(completion.responseAttachments)
        : [],
    progressStage: source.progressStage,
    startedAt: completion.startedAt || source.startedAt,
    providerStart: source.providerStart && source.provider === completion.provider
      && source.threadId === completion.threadId && source.turnId === completion.turnId
      ? structuredClone(source.providerStart) : null,
    model: completion.model || source.model,
    modelId: source.modelId,
    serviceTier: completion.serviceTier || source.serviceTier,
    executionOwner: source.executionOwner,
  };
}

export class TerminalTurnCommitService {
  constructor({ store, messageCommands = null, commandTrace = null, readTerminalTelemetry = null,
    isBackgroundThread = () => false, onTerminalCommitted = () => {}, logger = console }) {
    if (!store?.commit || !store?.get) throw new TypeError("terminal turn store is required");
    if (messageCommands && typeof messageCommands.transitionMessageCommand !== "function") {
      throw new TypeError("message command transition port is invalid");
    }
    this.store = store;
    this.messageCommands = messageCommands;
    this.commandTrace = commandTrace;
    this.readTerminalTelemetry = readTerminalTelemetry;
    this.isBackgroundThread = isBackgroundThread;
    this.onTerminalCommitted = onTerminalCommitted;
    this.logger = logger;
    this.terminals = new Map();
  }

  async #commitTerminal(value) {
    const result = await this.store.commit(value);
    if (result.terminal && !result.conflict) this.onTerminalCommitted(result.terminal);
    return result;
  }

  async commit(completion, {
    run = null,
    channelIntents = {},
    attachmentRecovery = null,
    preserveResponseAttachments = false,
    expectedTerminalRevision = null,
  } = {}) {
    if (!completion?.provider || !completion?.threadId || !completion?.turnId) {
      throw new Error("terminal completion requires provider, threadId and turnId");
    }
    const finalAnswer = String(completion.finalAnswer ?? "").trim();
    const durableCompletion = structuredClone(completion);
    delete durableCompletion.journalProjectRoot;
    if (run?.journalProjectRoot && run.provider === completion.provider
      && run.threadId === completion.threadId && run.turnId === completion.turnId) {
      durableCompletion.journalProjectRoot = run.journalProjectRoot;
    }
    if (run?.providerStart) {
      // Accounting retains its original admission timestamp. Command delivery
      // keeps the separately observed provider acceptance, including unknown time.
      const exactRun = run.provider === completion.provider && run.threadId === completion.threadId
        && run.turnId === completion.turnId;
      durableCompletion.providerAcceptedAt = exactRun ? providerTurnAcceptance(run).acceptedAt : null;
    }
    durableCompletion.status = normalizeProviderRunTerminalStatus(completion.status) ?? completion.status;
    applyTerminalFailureFields(durableCompletion, completion, durableCompletion.status);
    const completionRootMessage = (Array.isArray(durableCompletion.userMessages)
      ? durableCompletion.userMessages
      : []).find((message) => message?.role === "user") ?? null;
    const completionIdentity = consistentInterstreamRecordIdentity({
      clientUserMessageIds: [
        durableCompletion.clientUserMessageId,
        completionRootMessage?.clientUserMessageId,
      ],
      origins: [
        durableCompletion.messageOrigin,
        completionRootMessage?.origin ?? completionRootMessage?.messageOrigin,
      ],
    });
    if (completionIdentity.conflicted) {
      delete durableCompletion.clientUserMessageId;
      delete durableCompletion.messageOrigin;
      if (completionRootMessage) {
        delete completionRootMessage.clientUserMessageId;
        delete completionRootMessage.origin;
        delete completionRootMessage.messageOrigin;
      }
    } else if (completionIdentity.clientUserMessageId) {
      durableCompletion.clientUserMessageId = completionIdentity.clientUserMessageId;
    }
    const body = durableCompletion.status === "failed"
      ? finalAnswer : finalAnswer || String(completion.message?.text ?? "").trim();
    const lastMessage = completion.aggregateOnly ? null : {
      text: body,
      updatedAt: completion.completedAt,
      startedAt: completion.startedAt || null,
      status: durableCompletion.status,
      ...terminalFailureFields(durableCompletion),
    };
    const terminalHistory = historySnapshot(run, durableCompletion);
    const commandId = terminalMessageCommandEvidence({
      completion: durableCompletion, history: terminalHistory, commandIdentityConflicted: completionIdentity.conflicted,
    }, completion).id;
    const trace = this.commandTrace?.startBestEffortSpan?.({
      commandId,
      stage: "terminal-commit",
      transport: String(run?.clientSource ?? "server-runtime").trim().toLowerCase() || "server-runtime",
      metadata: { provider: completion.provider, threadId: completion.threadId, turnId: completion.turnId },
    });
    let result;
    try {
      result = await this.#commitTerminal({
        provider: completion.provider,
        threadId: completion.threadId,
        turnId: completion.turnId,
        status: durableCompletion.status,
        finalAnswer,
        usageIdentity: usageIdentity(completion),
        lastMessage,
        payload: {
          completion: {
            ...durableCompletion,
            ...(String(run?.id ?? "").trim() ? { runId: String(run.id).trim() } : {}),
          },
          history: terminalHistory,
          ...(completionIdentity.conflicted ? { commandIdentityConflicted: true } : {}),
        },
        channels: this.isBackgroundThread(completion) ? { ...channelIntents, telegram: null } : channelIntents,
        attachmentRecovery,
        preserveResponseAttachments,
        ...Number.isSafeInteger(expectedTerminalRevision)
          ? { expectedTerminalRevision }
          : {},
      });
    } catch (error) {
      trace?.finish({ outcome: "failed", metadata: { errorCode: error?.code ?? null } });
      throw error;
    }
    trace?.finish({
      outcome: "succeeded",
      metadata: { terminalRevision: result?.terminal?.terminalRevision ?? null, runId: run?.id ?? null },
    });
    this.terminals.set(terminalKey(completion), result.terminal);
    const persistedCommand = result.outbox?.channels?.command;
    result.commandReconciled = persistedCommand?.state === "acked" && !persistedCommand.lastError
      ? true
      : await this.#reconcileTerminal(result.terminal);
    return result;
  }

  async correctFromExactProviderTerminal(identity, {
    status,
    completedAt,
    finalAnswer = "",
    terminalFailureCode = null,
    terminalFailureDetail = null,
  } = {}) {
    if (identity?.provider !== "codex" || !identity.threadId || !identity.turnId) {
      throw new Error("exact Codex terminal identity is required for correction");
    }
    if (!["completed", "failed", "aborted", "cancelled"].includes(status)
      || !terminalCompletionTime(completedAt)) {
      throw new Error("exact provider terminal status and time are required for correction");
    }
    const current = await this.get(identity);
    if (!current || current.status === status) {
      return { corrected: false, terminal: current, outbox: null };
    }
    const evidence = await this.completionTimeEvidence(current);
    const previousAt = Date.parse(evidence?.completedAt || current.payload?.completion?.completedAt || "");
    if (!terminalCompletionTime(completedAt, current.payload?.completion?.startedAt)
      || !Number.isFinite(previousAt) || Date.parse(completedAt) <= previousAt) {
      return { corrected: false, stale: true, terminal: current, outbox: null };
    }
    const answer = String(finalAnswer ?? "").trim();
    const completion = {
      ...structuredClone(current.payload?.completion ?? {}),
      status,
      completedAt,
      finalAnswer: answer,
      message: answer ? { text: answer } : null,
    };
    applyTerminalFailureFields(completion, { terminalFailureCode, terminalFailureDetail }, status);
    const history = {
      ...structuredClone(current.payload?.history ?? {}),
      responseText: answer,
    };
    const result = await this.#commitTerminal({
      ...identity,
      status,
      finalAnswer: answer,
      usageIdentity: current.usageIdentity,
      lastMessage: answer || status === "failed" ? { text: answer, updatedAt: completedAt, status,
        startedAt: completion.startedAt ?? null, ...terminalFailureFields(completion) } : null,
      payload: { ...structuredClone(current.payload), completion, history },
      expectedTerminalRevision: current.terminalRevision,
      terminalStatusCorrection: true,
    });
    if (result.conflict) return { corrected: false, conflict: true, ...result };
    if (result.created) {
      this.terminals.set(terminalKey(identity), result.terminal);
      result.commandReconciled = await this.#reconcileTerminal(result.terminal);
    }
    return { ...result, corrected: result.created === true };
  }

  async enrichResponseAttachments(identity, {
    expectedCount = 1,
    resolveAttachments,
    maximumAttempts = 4,
    mergeRecovered = false,
  } = {}) {
    if (typeof resolveAttachments !== "function") {
      throw new TypeError("terminal attachment resolver is required");
    }
    const targetCount = Math.max(1, Math.floor(Number(expectedCount) || 1));
    let terminal = await this.get(identity);
    if (!terminal) return { enriched: false, terminal: null, outbox: null };

    const completionAttachments = responseAttachments(
      terminal.payload?.completion?.responseAttachments,
    );
    const historyAttachments = responseAttachments(
      terminal.payload?.history?.responseAttachments,
    );
    let recovered = richerAttachments(completionAttachments, historyAttachments);
    let authoritativeRecovery = false;
    if (mergeRecovered) {
      recovered = mergeTerminalResponseAttachments(mergeTerminalResponseAttachments(completionAttachments, historyAttachments),
        responseAttachments(await resolveAttachments()));
    } else if (recovered.length < targetCount) {
      const resolved = responseAttachments(await resolveAttachments());
      authoritativeRecovery = generatedOutputAttachments(resolved).length >= targetCount;
      recovered = authoritativeRecovery ? resolved : richerAttachments(recovered, resolved);
    } else if (generatedOutputAttachments(recovered).length < targetCount
      || generatedOutputAttachments(recovered).length !== recovered.length) {
      const resolved = responseAttachments(await resolveAttachments());
      authoritativeRecovery = generatedOutputAttachments(resolved).length >= targetCount;
      recovered = authoritativeRecovery ? resolved : richerAttachments(recovered, resolved);
    }
    if (!recovered.length) return { enriched: false, terminal, outbox: null };

    const attempts = Math.max(1, Math.min(10, Math.floor(Number(maximumAttempts) || 4)));
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      terminal = attempt === 0 ? terminal : await this.get(identity);
      if (!terminal) return { enriched: false, terminal: null, outbox: null };
      const currentCompletion = terminal.payload?.completion ?? {};
      const currentHistory = terminal.payload?.history ?? {};
      const currentCompletionAttachments = responseAttachments(
        currentCompletion.responseAttachments,
      );
      const currentHistoryAttachments = responseAttachments(
        currentHistory.responseAttachments,
      );
      const currentBest = richerAttachments(
        currentCompletionAttachments,
        currentHistoryAttachments,
      );
      const currentGenerated = generatedOutputAttachments(currentBest);
      const desired = mergeRecovered
        ? mergeTerminalResponseAttachments(mergeTerminalResponseAttachments(currentCompletionAttachments, currentHistoryAttachments), recovered)
        : authoritativeRecovery && (currentGenerated.length < targetCount || currentGenerated.length !== currentBest.length)
          ? recovered : richerAttachments(currentBest, recovered);
      if (sameAttachments(currentCompletionAttachments, desired)
        && sameAttachments(currentHistoryAttachments, desired)) {
        return { enriched: false, terminal, outbox: null };
      }
      const result = await this.#commitTerminal({
        provider: terminal.provider,
        threadId: terminal.threadId,
        turnId: terminal.turnId,
        status: terminal.status,
        finalAnswer: terminal.finalAnswer,
        usageIdentity: terminal.usageIdentity,
        lastMessage: terminal.lastMessage,
        payload: {
          ...structuredClone(terminal.payload),
          completion: {
            ...structuredClone(currentCompletion),
            responseAttachments: desired,
          },
          history: {
            ...structuredClone(currentHistory),
            responseAttachments: desired,
          },
        },
        expectedTerminalRevision: terminal.terminalRevision,
      });
      if (result.conflict) continue;
      this.terminals.set(terminalKey(identity), result.terminal);
      result.commandReconciled = await this.#reconcileTerminal(result.terminal);
      return { ...result, enriched: result.created === true };
    }
    throw new Error(`terminal attachment enrichment did not settle for ${terminalKey(identity)}`);
  }

  async get(identity) {
    const key = terminalKey(identity);
    const terminal = await this.store.get(identity);
    if (terminal) this.terminals.set(key, terminal);
    else this.terminals.delete(key);
    await this.#reconcileTerminal(terminal);
    return terminal;
  }

  async getRevision(identity) {
    if (typeof this.store.readRevision === "function") {
      const current = await this.store.readRevision(identity);
      if (!current) return null;
      // A successful acknowledgement belongs to this exact revision.
      // Pending and legacy commands still use the reconciliation read.
      if (!this.messageCommands || current.commandAcknowledged) return current.terminalRevision;
    }
    return (await this.get(identity))?.terminalRevision ?? null;
  }

  isTerminal(identity) {
    return this.get(identity).then(Boolean);
  }

  async hasCommittedTerminal(identity) {
    // Older revisions may persist "unknown"; only a confirmed terminal supersedes a start.
    const row = this.store.readRevision
      ? await this.store.readRevision(identity, { includeStatus: true })
      : await this.store.get(identity);
    return Boolean(normalizeProviderRunTerminalStatus(row?.status));
  }

  legacyHandoffRunEvidence(completion, run) {
    const exact = terminalKey(run) === terminalKey(completion);
    return JSON.stringify({
      completion: {
        runId: String(run.id ?? "").trim() || undefined,
        journalProjectRoot: exact ? run.journalProjectRoot : undefined,
        ...(run.providerStart && { providerAcceptedAt: exact ? providerTurnAcceptance(run).acceptedAt : null }),
      },
      history: historySnapshot(run, completion),
    });
  }

  confirmLegacyHandoffs(completions, signal, options) {
    return this.store.confirmLegacyHandoffs?.(completions, signal, options) ?? [];
  }

  readLegacyCompletionReferences(references, signal) {
    return this.store.readLegacyCompletionReferences(references, signal);
  }

  committedProjectionKeys(items) {
    return this.store.committedProjectionKeys(items);
  }

  async reconcileStartupCommands({ activeRun = () => false } = {}) {
    let reconciled = 0;
    let after = null;
    for (;;) {
      const page = await this.store.startupPendingCommands({ after });
      if (!page.length) break;
      for (const item of page) {
        if (activeRun(item)) continue;
        const current = await this.store.get(item);
        if (current?.terminalRevision !== item.terminalRevision || activeRun(current)) continue;
        const result = await this.#reconcileTerminal(current, {
          pendingCommandId: item.channels.command.clientUserMessageId, activeRun,
        });
        if (result === false) {
          throw new Error(`Cannot reconcile startup command for ${item.provider}/${item.threadId}/${item.turnId}`);
        }
        if (result) reconciled++;
      }
      after = page.at(-1);
    }
    // Old not-required outbox rows cannot seed the intent scan. Walk only the
    // bounded active ledger, and point-read the current terminal for each
    // unique provider acceptance. No provider dispatch or payload scan.
    if (this.store.commandRecoveryEvidence && this.messageCommands?.acceptedTerminalCommands) {
      const groups = new Map();
      for (const command of this.messageCommands.acceptedTerminalCommands()) {
        const key = terminalKey(command);
        groups.set(key, groups.has(key) ? null : command);
      }
      const candidates = [...groups.values()].filter(Boolean);
      for (const identity of await this.store.committedProjectionKeys(candidates)) {
        const command = groups.get(terminalKey(identity));
        if (!activeRun(command) && await this.#recoverCommand(command, activeRun)) reconciled++;
      }
    }
    return { reconciled };
  }

  async reconcileConflictedCommands({ activeRun }) {
    let reconciled = 0;
    for (const command of this.messageCommands.acceptedTerminalCommands()) {
      await setImmediate();
      if (command.provider !== "codex" || !command.exactReceipt || activeRun(command)) continue;
      const current = await this.store.get(command);
      if (!current || !matchesLegacyInterstreamConflict(
        current, command, this.messageCommands.messageCommand(command.clientUserMessageId),
      )) continue;
      if (current.terminalRevision > 1) {
        const prior = await this.store.commandRecoveryEvidence(current, current.terminalRevision - 1);
        if (prior?.id !== command.clientUserMessageId || prior?.runId !== command.runId) continue;
      }
      if (await this.#reconcileTerminal(current, {
        startupCommand: command, activeRun, legacyHistoryConflict: true,
      })) reconciled++;
    }
    return { reconciled };
  }

  async pending(options) {
    const items = await this.store.pending(options);
    if (options?.channel === "telegram") return items;
    for (const item of items) {
      await this.#reconcileTerminal({
        ...item,
        status: item.payload?.completion?.status,
        payload: item.payload,
      });
    }
    return items;
  }

  async completionTimeEvidence(identity, { verifyTelemetry = false } = {}) {
    const stored = await this.store.completionTime?.(identity);
    if (!stored) return null;
    if (stored.completedAt && !verifyTelemetry) return stored;
    const telemetry = await this.readTerminalTelemetry?.(stored);
    const providerCompletedAt = providerTerminalCompletionTime(stored, telemetry);
    return {
      ...stored,
      completedAt: stored.completedAt || providerCompletedAt,
      providerCompletedAt,
    };
  }

  withCurrentCompletionRevision(evidence, operation) {
    return this.store.withCurrentCompletionRevision(evidence, operation);
  }

  pendingProjections(options) {
    return this.store.pendingProjections(options);
  }

  backfillReadyAnswerTitles(options) {
    return this.store.backfillReadyAnswerTitles(options);
  }

  recoverLegacyCitation(identity) {
    return this.store.recoverLegacyCitation(identity);
  }

  recoverProjecting() {
    return this.store.recoverProjecting();
  }

  claim(identity, options) {
    return this.store.claim(identity, options);
  }

  precedingProjectionCompletedAt(identity) {
    return this.store.precedingProjectionCompletedAt?.(identity) ?? Promise.resolve(null);
  }

  acknowledge(identity) {
    return this.store.acknowledge(identity);
  }

  retry(identity, error) {
    return this.store.retry(identity, error);
  }

  markChannelUncertain(identity, options) {
    return this.store.updateChannel(identity, "telegram", "uncertain", options);
  }

  async authorizeTelegramOutboxAttempt(identity, { deliveryId } = {}) {
    if (this.isBackgroundThread(identity)) return false;
    const current = await this.get(identity);
    if (current?.terminalRevision !== identity?.terminalRevision) return false;
    const channel = await this.markChannelUncertain(identity, { deliveryId });
    return channel?.channels?.telegram?.state === "uncertain";
  }

  acknowledgeChannel(identity, options) {
    return this.store.updateChannel(identity, "telegram", "acked", options);
  }

  failChannel(identity, options) {
    return this.store.updateChannel(identity, "telegram", "failed", options);
  }

  async #recoverCommand(command, activeRun) {
    const started = performance.now();
    const current = await this.store.get(command);
    if (!current) return false;
    const evidence = terminalMessageCommandEvidence(current.payload, current);
    if (evidence.conflicted || (evidence.id && evidence.id !== command.clientUserMessageId)) return false;
    if (!evidence.id) {
      // A sparse correction can name the same turn with no command metadata.
      // Consult only the immutable preceding revision; an empty legacy body
      // does not inherit the payload from the current revision.
      const prior = current.terminalRevision > 1
        ? await this.store.commandRecoveryEvidence?.(current, current.terminalRevision - 1) : null;
      if (prior?.conflicted || (prior?.id && prior.id !== command.clientUserMessageId)
        || prior?.runId && prior.runId !== command.runId) return false;
      if ((!prior?.id || !prior.runId) && !command.exactReceipt) return false;
    }
    const latest = await this.store.readRevision(current, { includeCommandId: true });
    if (latest?.terminalRevision !== current.terminalRevision || activeRun(command)
      || (latest.commandId && latest.commandId !== command.clientUserMessageId)) return false;
    return this.#reconcileTerminal(current, { startupCommand: command, recoveryReadMs: performance.now() - started, activeRun });
  }

  async #reconcileTerminal(terminal, {
    startupCommand = null, recoveryReadMs = null, pendingCommandId = "", activeRun = () => false,
    legacyHistoryConflict = false,
  } = {}) {
    if (!terminal || !this.messageCommands) return false;
    const completion = terminal.payload?.completion ?? {};
    const history = terminal.payload?.history ?? {};
    const lookupStarted = performance.now();
    const evidence = terminalMessageCommandEvidence(terminal.payload, terminal);
    if (evidence.conflicted && !legacyHistoryConflict) {
      await this.store.acknowledgeCommand?.(terminal, { error: "conflicting terminal command identity", readback: false });
      return true;
    }
    const accepted = startupCommand ? [startupCommand]
      : this.messageCommands.acceptedTerminalCommands?.(terminal) ?? [];
    const matching = evidence.id ? accepted.find(command => command.clientUserMessageId === evidence.id)
      : accepted.length === 1 ? accepted[0] : null;
    const clientUserMessageId = evidence.id || (matching?.exactReceipt ? matching.clientUserMessageId : startupCommand?.clientUserMessageId);
    if (!clientUserMessageId && !pendingCommandId) return false;
    if (pendingCommandId && pendingCommandId !== clientUserMessageId) {
      await this.store.acknowledgeCommand?.(terminal, { error: "terminal command intent does not match", readback: false });
      return true;
    }
    const record = this.messageCommands.messageCommand?.(clientUserMessageId);
    if (legacyHistoryConflict && (record?.state !== "started" || record.revision !== matching?.revision)) {
      return false;
    }
    const boundResults = [record?.result, record?.receipt?.result].filter(result =>
      result?.providerAccepted === true || result?.terminalRevision > 0);
    if (record && (boundResults.some(result => result.provider && result.threadId && result.turnId
      && terminalKey(result) !== terminalKey(terminal))
      || (matching && (matching.revision !== record.revision
        || (matching.runId && (history.id ?? completion.runId) && matching.runId !== (history.id ?? completion.runId))))
      || (!matching && record.state === "started" && boundResults.some(result =>
        result.providerAccepted === true && result.provider && result.threadId && result.turnId))
      || (!evidence.explicit && !matching && !boundResults.some(result =>
        result.terminalRevision > 0 && terminalKey(result) === terminalKey(terminal))))) {
      await this.store.acknowledgeCommand?.(terminal, { error: "terminal command acceptance does not match", readback: false });
      return true;
    }
    const acceptedResult = matching ?? boundResults.find(result =>
      result.providerAccepted === true && terminalKey(result) === terminalKey(terminal));
    const acceptedAt = Object.hasOwn(completion, "providerAcceptedAt") ? completion.providerAcceptedAt
      : acceptedResult && Object.hasOwn(acceptedResult, "providerAcceptedAt")
        ? acceptedResult.providerAcceptedAt : acceptedResult?.deliveredAt ?? null;
    const normalizedStatus = normalizeProviderRunTerminalStatus(terminal.status ?? completion.status);
    if (!normalizedStatus) return false;
    const commandState = normalizedStatus === "completed"
      ? "completed"
      : normalizedStatus.includes("cancel") || normalizedStatus === "aborted" ? "cancelled" : "failed";
    const trace = this.commandTrace?.startBestEffortSpan?.({
      commandId: clientUserMessageId, stage: "terminal-command-ledger", transport: "runtime",
      metadata: { provider: terminal.provider, threadId: terminal.threadId, turnId: terminal.turnId,
        terminalRevision: terminal.terminalRevision, lookupMs: performance.now() - lookupStarted,
        ...(recoveryReadMs === null ? {} : { recoveryReadMs }) },
    });
    try {
      const command = {
        clientUserMessageId,
        ...(record ? { expectedRevision: record.revision } : {}),
        expectedStates: legacyHistoryConflict ? ["started"] : [
          "accepted", "queued", "attention-required", "dispatching", "started", "unknown",
          "completed", "failed", "cancelled",
        ],
        state: commandState,
        authoritativeTerminal: !legacyHistoryConflict,
        requireUniqueProviderAcceptance: legacyHistoryConflict,
        result: {
          accepted: true,
          completed: commandState === "completed",
          failed: commandState === "failed",
          cancelled: commandState === "cancelled",
          provider: terminal.provider,
          threadId: terminal.threadId,
          turnId: terminal.turnId,
          terminalRevision: terminal.terminalRevision,
          status: terminal.status,
          runId: history.id ?? completion.runId ?? matching?.runId ?? record?.result?.runId ?? null,
          ...(acceptedResult ? { providerAccepted: true } : {}),
          ...(acceptedResult || Object.hasOwn(completion, "providerAcceptedAt") ? {
            providerAcceptedAt: acceptedAt,
            deliveredAt: acceptedAt,
            admittedAt: completion.startedAt ?? history.startedAt ?? record?.result?.admittedAt ?? null,
          } : {}),
          startedAt: acceptedResult || Object.hasOwn(completion, "providerAcceptedAt")
            ? acceptedAt : completion.startedAt ?? history.startedAt ?? null,
          completedAt: completion.completedAt ?? null,
        },
      };
      const transition = async () => {
        if (activeRun(legacyHistoryConflict ? matching : terminal)) return null;
        return { outcome: await this.messageCommands.transitionMessageCommand(command) };
      };
      const applied = this.store.withCurrentCommandRevision
        ? await this.store.withCurrentCommandRevision(terminal, clientUserMessageId, transition,
          { requireNoCommandIntent: legacyHistoryConflict })
        : await transition();
      if (!applied) {
        trace?.finish({ outcome: "cancelled", metadata: { reason: "active-claim-or-stale-terminal" } });
        return null;
      }
      const { outcome } = applied;
      trace?.finish({ outcome: outcome?.conflict ? "failed" : "succeeded" });
      if (outcome?.conflict) {
        this.logger.error(`Cannot reconcile terminal message command ${clientUserMessageId}: state conflict`);
        return false;
      }
      // The old writer never created a command intent for this conflict.
      // Recovery settles only the ledger and leaves the saved outbox intact.
      if (legacyHistoryConflict) return outcome?.changed === true;
      const reconciled = outcome?.changed === true
        || outcome?.idempotent === true
        || outcome?.record == null;
      if (reconciled && typeof this.store.acknowledgeCommand === "function") {
        await this.store.acknowledgeCommand(terminal, {
          error: outcome?.record == null ? "message command not found; no admission owner" : "",
          ...(matching && outcome?.record ? { recoveredClientUserMessageId: clientUserMessageId } : {}),
          readback: false,
        });
      }
      return reconciled;
    } catch (error) {
      trace?.finish({ outcome: "failed" });
      this.logger.error(`Cannot reconcile terminal message command ${clientUserMessageId}:`, error.message);
      return false;
    }
  }
}
