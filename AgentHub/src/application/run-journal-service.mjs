import path from "node:path";
import { createHash } from "node:crypto";
import { retainedTerminalFailure, terminalFailureFields } from "../domain/provider-terminal-failure.mjs";
import { normalizeProviderRunTerminalStatus } from "../domain/provider-run-terminal.mjs";
import { terminalCompletionTime } from "../domain/turn-completion-time.mjs";
import { stat } from "node:fs/promises";

import { legacyTaskRunKeys, taskRunKey } from "../domain/task-runs.mjs";
import { isInterstreamOnlyTurn, normalizeInterstreamClientUserMessageId } from "../domain/interstream-message.mjs";
import { displayUserPrompt } from "./task-history.mjs";
import { conciseTurnTitle } from "./turn-title.mjs";
import { normalizedCodexResponseAnnotationReferences } from "../domain/codex-response-annotation.mjs";

function normalizedIsoTimestamp(value) {
  const timestamp = Date.parse(String(value ?? ""));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function journalPrompt(completion) {
  const prompts = Array.isArray(completion?.prompts) && completion.prompts.length
    ? completion.prompts
    : [completion?.prompt];
  return prompts
    .map((prompt) => displayUserPrompt(prompt))
    .map((prompt) => String(prompt ?? "").trim())
    .filter(Boolean)
    .join("\n\n");
}

function lastMessageMatchesTask(record, task) {
  const threadId = String(task?.threadId ?? "").trim();
  const recordThreadId = String(record?.threadId ?? "").trim();
  if (threadId && recordThreadId !== threadId) return false;
  const provider = String(task?.provider ?? "").trim().toLowerCase();
  const recordProvider = String(record?.provider ?? "").trim().toLowerCase();
  return !provider || !recordProvider || provider === recordProvider;
}

function lastMessageTimestamp(record) {
  return Date.parse(String(record?.updatedAt ?? "")) || 0;
}

export class RunJournalService {
  #revision = 0;

  constructor({
    usageStore,
    workspaceCatalogStore = null,
    findProject,
    resolveJournalProject = null,
    defaultProjectRoot,
    projectionProjectRoots,
    legacyLedgerFile,
    legacyWorkLogFile,
    messageLimit = 500,
    now = () => new Date(),
    statImpl = stat,
    logger = console,
  }) {
    this.usageStore = usageStore;
    this.workspaceCatalogStore = workspaceCatalogStore;
    this.findProject = findProject;
    this.resolveJournalProject = resolveJournalProject;
    this.defaultProjectRoot = defaultProjectRoot;
    this.projectionProjectRoots = projectionProjectRoots;
    this.legacyLedgerFile = legacyLedgerFile;
    this.legacyWorkLogFile = legacyWorkLogFile;
    this.messageLimit = messageLimit;
    this.now = now;
    this.statImpl = statImpl;
    this.logger = logger;
    this.lastTaskMessages = new Map();
  }

  rememberLastMessage(run, text, {
    updatedAt = null, terminalRevision = null, removeTurnId = false, responseAnnotationReferences: terminalReferences,
    terminalFailureCode = null,
    terminalFailureDetail = null,
  } = {}) {
    const value = String(text ?? "").trim();
    if (!run?.threadId) return false;
    const key = taskRunKey(run);
    const current = this.lastMessageRecord(run);
    const turnId = String(run.turnId ?? "").trim() || null;
    if (!value && removeTurnId === true) {
      if (!turnId || current?.turnId !== turnId) return false;
      this.lastTaskMessages.delete(key);
      this.#revision += 1;
      return true;
    }
    const sameTurn = Boolean(turnId) && current?.turnId === turnId;
    const terminalStatus = normalizeProviderRunTerminalStatus(run.providerTerminalStatus ?? run.status)
      ?? (sameTurn ? normalizeProviderRunTerminalStatus(current?.status) : null);
    if (!value && !(terminalStatus === "failed" && turnId && Number(terminalRevision) > 0)) return false;
    const authoritativeUpdatedAt = normalizedIsoTimestamp(updatedAt);
    const startedAt = normalizedIsoTimestamp(run.startedAt);
    if (sameTurn && Number(terminalRevision) > 0
      && Number(current.terminalRevision) > Number(terminalRevision)) return false;
    const currentStartedAt = normalizedIsoTimestamp(current?.startedAt);
    if (
      current
      && !sameTurn
      && (
        (startedAt && currentStartedAt && Date.parse(startedAt) < Date.parse(currentStartedAt))
        || (
          authoritativeUpdatedAt
          && Date.parse(authoritativeUpdatedAt) < Date.parse(String(current.updatedAt ?? ""))
        )
      )
    ) return false;
    const references = terminalReferences?.length ? normalizedCodexResponseAnnotationReferences(terminalReferences) : [];
    const sameAnswer = sameTurn && current.text === value
      && (!Number(terminalRevision) || Number(terminalRevision) === Number(current.terminalRevision));
    const responseAnnotationReferences = references.length ? references
      : sameAnswer ? current.responseAnnotationReferences : null;
    const retainedFailure = sameTurn ? retainedTerminalFailure(current, Number(terminalRevision)) : null;
    const next = {
      text: value,
      ...terminalFailureFields({
        terminalFailureCode: terminalFailureCode ?? retainedFailure?.terminalFailureCode,
        terminalFailureDetail: terminalFailureDetail ?? retainedFailure?.terminalFailureDetail,
      }, terminalStatus),
      ...(responseAnnotationReferences?.length ? { responseAnnotationReferences } : {}),
      ...(isInterstreamOnlyTurn(run)
        || (sameTurn && !run.messageOrigin && !run.userMessages && current?.interstreamOnly)
        ? { interstreamOnly: true } : {}),
      ...(terminalStatus ? { status: terminalStatus } : {}),
      provider: String(run.provider ?? "").trim() || null,
      threadId: String(run.threadId ?? "").trim(),
      updatedAt: authoritativeUpdatedAt
        || (sameTurn ? current.updatedAt : null)
        || this.now().toISOString(),
      startedAt: startedAt || (sameTurn ? current.startedAt : null) || null,
      turnId,
      terminalRevision: Number(terminalRevision) || (sameTurn ? current?.terminalRevision : null) || null,
      operationKind: String(run.operationKind ?? "").trim()
        || "user-turn",
      clientUserMessageId: normalizeInterstreamClientUserMessageId(run.clientUserMessageId)
        || (sameAnswer ? current.clientUserMessageId : null),
    };
    // The account cursor determines whether this identity is still unread.
    // Retain no second copy of the answer body or the intervening turns.
    if (next.interstreamOnly && current) {
      if (!current.interstreamOnly && !sameTurn && current.turnId) {
        next.lastDirectFinal = { turnId: current.turnId, updatedAt: current.updatedAt,
          terminalRevision: current.terminalRevision };
      } else if (current.lastDirectFinal) {
        next.lastDirectFinal = current.lastDirectFinal;
      }
    }
    if (
      current
      && current.interstreamOnly === next.interstreamOnly
      && current.text === next.text
      && current.status === next.status
      && current.terminalFailureCode === next.terminalFailureCode
      && current.terminalFailureDetail === next.terminalFailureDetail
      && current.provider === next.provider
      && current.threadId === next.threadId
      && current.updatedAt === next.updatedAt
      && current.startedAt === next.startedAt
      && current.turnId === next.turnId
      && current.terminalRevision === next.terminalRevision
      && current.operationKind === next.operationKind
      && current.clientUserMessageId === next.clientUserMessageId
      && JSON.stringify(current.responseAnnotationReferences) === JSON.stringify(next.responseAnnotationReferences)
    ) return false;
    this.lastTaskMessages.delete(key);
    this.lastTaskMessages.set(key, next);
    while (this.lastTaskMessages.size > this.messageLimit) {
      this.lastTaskMessages.delete(this.lastTaskMessages.keys().next().value);
    }
    this.#revision += 1;
    return true;
  }

  get revision() {
    return this.#revision;
  }

  lastMessage(task) {
    return this.lastMessageRecord(task)?.text ?? "";
  }

  lastMessageRecord(task) {
    const key = taskRunKey(task);
    const exact = this.lastTaskMessages.get(key) ?? null;
    if (exact) return exact;
    const legacyMatches = legacyTaskRunKeys(task)
      .map((legacyKey) => [legacyKey, this.lastTaskMessages.get(legacyKey) ?? null])
      .filter(([, record]) => record && lastMessageMatchesTask(record, task));
    if (!legacyMatches.length) return null;
    const [, migrated] = legacyMatches.reduce((latest, candidate) => (
      lastMessageTimestamp(candidate[1]) > lastMessageTimestamp(latest[1]) ? candidate : latest
    ));
    for (const [legacyKey] of legacyMatches) this.lastTaskMessages.delete(legacyKey);
    this.lastTaskMessages.set(key, migrated);
    this.#revision += 1;
    return migrated;
  }

  restoreLastMessages(entries) {
    if (!Array.isArray(entries)) return 0;
    let restored = 0;
    for (const entry of entries.slice(-this.messageLimit)) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1]?.text !== "string") {
        continue;
      }
      this.lastTaskMessages.set(entry[0], { ...entry[1] });
      restored += 1;
    }
    if (restored) this.#revision += 1;
    return restored;
  }

  lastMessageSnapshot() {
    return [...this.lastTaskMessages.entries()].slice(-this.messageLimit);
  }

  async projectForWorkingDirectory(directory, identity = {}) {
    return this.resolveJournalProject
      ? await this.resolveJournalProject(directory, identity)
      : this.findProject(directory);
  }

  async #journalProject({ projectRoot, journalProjectRoot }) {
    // The exact terminal carries its launch-time project even after a Workspace
    // moves. Journal storage is independent of the directory on disk.
    if (typeof journalProjectRoot === "string" && path.isAbsolute(journalProjectRoot)) {
      return { path: journalProjectRoot };
    }
    const project = await this.projectForWorkingDirectory(projectRoot);
    if (!project) throw new Error(`Cannot find journal project for ${projectRoot}`);
    return project;
  }

  async projectTurn(completion, { title = "", body = "", deferProjection = false } = {}) {
    const workLogId = completion?.message?.workLogId;
    const project = await this.#journalProject(completion);
    const fields = {
      provider: completion.provider,
      threadId: completion.threadId,
      turnId: completion.turnId,
      runId: completion.runId,
      terminalRevision: completion.terminalRevision,
      usage: completion.usage,
      usageReported: completion.usageReported,
      estimatedCredits: completion.estimatedCredits,
      estimateKind: completion.estimateKind,
      imageGenerationCount: completion.imageGenerationCount,
      limitSamples: completion.limitSamples,
      resolveAccount: completion.resolveAccount,
      model: completion.model,
      serviceTier: completion.serviceTier,
      taskThreadId: completion.taskThreadId,
      parentThreadId: completion.parentThreadId,
      parentTurnId: completion.parentTurnId,
      aggregateOnly: completion.aggregateOnly,
      serviceUsageKind: completion.serviceUsageKind,
      provisional: completion.provisional,
      taskTitle: completion.taskTitle,
      title: title || (body ? conciseTurnTitle(body, completion.status) : ""),
      body,
      prompt: journalPrompt(completion),
      clientUserMessageId: completion.clientUserMessageId,
      messageOrigin: completion.messageOrigin,
      changedFiles: completion.changedFiles,
      diff: completion.diff,
      skillsUsed: completion.skillsUsed,
      mcpCalls: completion.mcpCalls,
      toolMetricsKnown: completion.toolMetricsKnown,
      startedAt: completion.startedAt,
      completedAt: completion.provider === "codex" && Number.isSafeInteger(completion.terminalRevision)
        ? terminalCompletionTime(completion.completedAt, completion.startedAt) : completion.completedAt,
      status: completion.status,
      deferProjection,
      projectRoot: project.path,
      projectionProjectRoots: this.projectionProjectRoots,
    };
    const result = !workLogId
      ? await this.usageStore.recordAutomaticAndProject(fields)
      : await this.usageStore.recordAndProject({ ...fields, workLogId });
    try {
      const resolved = this.workspaceCatalogStore?.resolveThread?.({
        provider: completion.provider,
        threadId: completion.threadId,
      });
      if (resolved && !completion.serviceUsageKind) {
        await this.workspaceCatalogStore.recordWorkspaceEvent?.({
          workspaceId: resolved.workspaceId,
          streamId: resolved.streamId,
          type: "run.completed",
          subjectId: completion.turnId,
          dedupeKey: `run.completed:${createHash("sha256").update([
            completion.provider, completion.threadId, completion.turnId,
          ].join("\0")).digest("hex")}`,
          payload: {
            provider: completion.provider,
            threadId: completion.threadId,
            turnId: completion.turnId,
            status: completion.status,
            title: fields.title,
          },
        });
      }
    } catch (error) {
      this.logger.error(`Cannot record Workspace event for ${completion.turnId}:`, error.message);
    }
    return result;
  }

  async flushTurnProjections(completions) {
    const projectRoots = this.projectionProjectRoots?.length
      ? this.projectionProjectRoots
      : [...new Set(await Promise.all(completions.map(async completion =>
        (await this.#journalProject(completion)).path)))];
    return this.usageStore.project(null, {
      projectRoot: this.defaultProjectRoot,
      projectionProjectRoots: projectRoots,
      traceCommandId: completions[0]?.clientUserMessageId || "",
    });
  }

  async recoverTurnCompletion(evidence, options) {
    const recovery = await this.usageStore.recoverTurnCompletion(evidence, options);
    if (!options.apply || !recovery.eligible) return recovery;
    await this.ensureTurnUsageFact(evidence);
    const projection = await this.flushTurnProjections([{ projectRoot: recovery.projectRoot }]);
    if (projection?.projectionError || (!projection?.projected && projection?.reason !== "unchanged")) {
      throw new Error(`journal completion repair projection incomplete: ${projection?.projectionError || projection?.reason || "unconfirmed"}`);
    }
    const readback = await this.turnProjectionStatus(evidence);
    if (!readback?.current || readback.record?.completedAt !== evidence.completedAt) {
      throw new Error("journal completion repair readback incomplete");
    }
    return { ...recovery, projectionPending: false };
  }

  ensureTurnUsageFact(completion, options) {
    return this.usageStore.ensureTurnUsageFact?.(completion, options) ?? Promise.resolve({ supported: false });
  }

  turnProjectionStatus(completion) {
    return this.usageStore.turnProjectionStatus?.(completion) ?? Promise.resolve(null);
  }

  async initialize(restoredTurnEndSnapshot = {}) {
    const restoredTurnMessages = [
      ...(Array.isArray(restoredTurnEndSnapshot.pending) ? restoredTurnEndSnapshot.pending : []),
      ...(Array.isArray(restoredTurnEndSnapshot.completions)
        ? restoredTurnEndSnapshot.completions.map((completion) => completion?.message)
        : []),
    ].filter(Boolean);
    if (restoredTurnMessages.length) {
      await this.usageStore.mergeTurnTexts(restoredTurnMessages).catch((error) => {
        this.logger.error("Cannot restore journal turn texts:", error.message);
      });
    }
    let projectionReady = false;
    try {
      await this.usageStore.project(null, {
        projectRoot: this.defaultProjectRoot,
        projectionProjectRoots: this.projectionProjectRoots,
      });
      projectionReady = true;
    } catch (error) {
      this.logger.error("Cannot refresh global journal usage:", error.message);
    }
    if (!projectionReady || !await this.statImpl(this.legacyLedgerFile).then(() => true).catch((error) => {
      if (error?.code === "ENOENT") return false;
      throw error;
    })) return null;
    const retirement = await this.usageStore.retireLegacyStorage({
      workLogFile: this.legacyWorkLogFile,
    });
    this.logger.log(
      `Retired ${retirement.removed.length} legacy journal file(s) after verified SQLite cutover`,
    );
    return retirement;
  }
}
