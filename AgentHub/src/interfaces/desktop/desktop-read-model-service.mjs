import { projectReadyAnswers } from "../../application/ready-answer-projection.mjs";
import { readyAnswerTitle } from "../../application/turn-title.mjs";

function sameFinal(requested, final) {
  return final && String(requested?.provider ?? "").trim().toLowerCase() === final.provider
    && requested?.threadId === final.threadId && requested.turnId === final.turnId
    && Number(requested.revision) === final.revision;
}

export class DesktopReadModelService {
  #answerProjectionCache = new Map();
  #answerProjectionRevision = null;

  constructor({
    snapshot,
    resolveReadTask,
    readStateStore,
    trustedDeviceUserId,
    hasAllowedUsers = () => false,
    androidEnabled = () => false,
    lastTaskMessage,
    hasUnread,
    commandTrace = null,
  } = {}) {
    if (typeof snapshot !== "function") throw new TypeError("snapshot is required");
    if (typeof resolveReadTask !== "function") throw new TypeError("resolveReadTask is required");
    if (!readStateStore || typeof readStateStore.markRead !== "function") {
      throw new TypeError("readStateStore is required");
    }
    if (typeof trustedDeviceUserId !== "function") {
      throw new TypeError("trustedDeviceUserId is required");
    }
    if (typeof lastTaskMessage !== "function") {
      throw new TypeError("lastTaskMessage is required");
    }
    if (typeof hasUnread !== "function") throw new TypeError("hasUnread is required");
    Object.assign(this, {
      snapshotImpl: snapshot,
      resolveReadTask,
      readStateStore,
      trustedDeviceUserId,
      hasAllowedUsers,
      androidEnabled,
      lastTaskMessage,
      hasUnread,
      commandTrace,
    });
  }

  accountId(context = null) {
    const requested = String(context?.userId ?? "").trim();
    if (requested) return this.trustedDeviceUserId(context);
    if (this.hasAllowedUsers() || this.androidEnabled()) {
      return this.trustedDeviceUserId(null);
    }
    return "local";
  }

  async snapshot(params = {}, context = null) {
    const accountId = this.accountId(context);
    let revision;
    const projectOffThread = Boolean(this.readStateStore.snapshotAnswerReader);
    return this.snapshotImpl({
      ...(params ?? {}),
      // Read state belongs to the authenticated/local Hub account. Request
      // parameters cannot switch the account whose unread markers are read.
      accountId,
      // Apply canonical read/run state before collection hashes are calculated.
      ...(projectOffThread ? {
        projectTasks: tasks => this.#projectSnapshotTasks(tasks, accountId),
      } : {
        projectTask: task => {
          revision ??= this.readStateStore.projectionRevision;
          return this.projectTask(task, accountId, revision);
        },
      }),
    }, context);
  }

  latestFinal(entry, lastMessage = this.lastTaskMessage(entry)) {
    const provider = String(entry?.provider ?? lastMessage?.provider ?? "").trim().toLowerCase();
    const threadId = String(entry?.threadId ?? lastMessage?.threadId ?? "").trim();
    const turnId = String(lastMessage?.turnId ?? "").trim();
    const completedAt = String(lastMessage?.updatedAt ?? "").trim();
    if (!provider || !threadId || !turnId || !completedAt) return null;
    const title = lastMessage?.interstreamOnly ? "" : readyAnswerTitle(lastMessage?.text);
    const terminalRevision = Number(lastMessage?.terminalRevision);
    const revision = Number.isSafeInteger(terminalRevision) && terminalRevision > 0
      ? terminalRevision
      : 1;
    return {
      provider,
      threadId,
      turnId,
      revision,
      completedAt,
      ...(lastMessage?.status === "failed" ? { status: "failed",
        ...(lastMessage.terminalFailureCode ? { terminalFailureCode: lastMessage.terminalFailureCode } : {}) } : {}),
      ...(title ? { title } : {}),
      ...(lastMessage?.interstreamOnly ? { interstreamOnly: true } : {}),
      ...(terminalRevision > 0 ? {} : { migrationGuard: "legacy-terminal-revision" }),
    };
  }

  #answerSource(task) {
    const record = this.lastTaskMessage(task);
    const savedFinal = this.latestFinal(task, record);
    const directFinal = record?.lastDirectFinal ? this.latestFinal(task, record.lastDirectFinal) : null;
    return { provider: task?.provider, threadId: task?.threadId, savedFinal, directFinal };
  }

  #resetAnswerCache(revision) {
    if (revision != null && revision !== this.#answerProjectionRevision) {
      this.#answerProjectionRevision = revision;
      this.#answerProjectionCache.clear();
    }
  }

  #answerKey(accountId, source, revision) {
    return revision == null ? null : JSON.stringify([
      accountId, source.provider, source.threadId, source.savedFinal, source.directFinal,
    ]);
  }

  #cacheAnswers(key, answers, revision) {
    if (key && revision === this.#answerProjectionRevision) {
      this.#answerProjectionCache.set(key, answers);
      if (this.#answerProjectionCache.size > 2_000) {
        this.#answerProjectionCache.delete(this.#answerProjectionCache.keys().next().value);
      }
    }
  }

  async #projectSnapshotTasks(tasks, accountId) {
    const revision = this.readStateStore.projectionRevision;
    this.#resetAnswerCache(revision);
    const missing = new Map();
    const entries = tasks.map(task => {
      if (task.backgroundThread) return { task };
      const source = this.#answerSource(task);
      const key = this.#answerKey(accountId, source, revision);
      const cached = key && this.#answerProjectionCache.get(key);
      if (cached) return { task, answers: cached };
      const existing = missing.get(key);
      if (existing) return { task, request: existing };
      const request = { key, source, index: missing.size };
      missing.set(key ?? request, request);
      return { task, request };
    });
    const requested = [...missing.values()];
    const projection = requested.length
      ? await this.readStateStore.snapshotAnswerReader.read({
        accountId,
        sources: requested.map(request => request.source),
        key: JSON.stringify([accountId, revision, requested.map(request => request.key ?? request.source)]),
      })
      : { answers: [], workMs: 0 };
    for (const request of requested) this.#cacheAnswers(request.key, projection.answers[request.index], revision);
    return {
      tasks: entries.map(({ task, answers, request }) => this.#applyAnswers(task,
        answers ?? (request && projection.answers[request.index]))),
      workMs: projection.workMs,
    };
  }

  projectTask(task, accountId = this.accountId(), projectionRevision = null) {
    if (task?.backgroundThread) return this.#applyAnswers(task);
    const source = this.#answerSource(task);
    this.#resetAnswerCache(projectionRevision);
    const key = this.#answerKey(accountId, source, projectionRevision);
    const cached = key && this.#answerProjectionCache.get(key);
    if (cached) return this.#applyAnswers(task, cached);
    const answers = projectReadyAnswers(this.readStateStore, accountId, source, this.hasUnread);
    this.#cacheAnswers(key, answers, projectionRevision);
    return this.#applyAnswers(task, answers);
  }

  #applyAnswers(task, answers) {
    if (task?.backgroundThread) {
      return { ...task, readyAnswers: [], latestFinal: null, lastAnswerRevision: null, readCursor: null, unread: false };
    }
    const { latestFinal } = answers;
    const run = task?.run;
    const operation = this.projectedOperation(run, task?.context);
    const terminalAbsorbsRun = Boolean(
      latestFinal?.turnId
      && String(run?.turnId ?? "").trim() === latestFinal.turnId,
    );
    const userRunning = task?.running === true
      && operation.kind === "user-turn"
      && !terminalAbsorbsRun;
    return {
      ...task,
      ...answers,
      running: userRunning,
      activityUnknown: !terminalAbsorbsRun
        && (task?.activityUnknown === true || (task?.running === true && operation.kind === "unknown")),
      run: userRunning ? {
        ...run,
        operationKind: operation.kind,
        ...(operation.migrationGuard ? { operationKindMigrationGuard: operation.migrationGuard } : {}),
        projectionState: "active",
      } : null,
    };
  }

  projectedOperation(run, context) {
    const explicit = String(run?.operationKind ?? "").trim().toLowerCase();
    if (explicit) {
      return { kind: explicit };
    }
    if (!run) return { kind: "unknown" };
    const clientId = String(run.clientUserMessageId ?? "").trim();
    if (context?.compaction?.status === "running"
      && String(context.compaction.turnId ?? "") === String(run.turnId ?? "")) {
      return { kind: "compaction", migrationGuard: "legacy-compaction-observer" };
    }
    const hasUserEvidence = Boolean(
      clientId
      || String(run.prompt ?? "").trim()
      || (Array.isArray(run.userMessages) && run.userMessages.length),
    );
    if (hasUserEvidence) return { kind: "user-turn", migrationGuard: "legacy-managed-run-shape" };
    if (run.observer === true && context?.usagePending === true) {
      return { kind: "measurement", migrationGuard: "legacy-usage-observer" };
    }
    return { kind: "unknown" };
  }

  async markTaskRead(params, context = null) {
    const requested = params?.final ?? params;
    const accountId = this.accountId(context);
    const commandId = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u.test(params?.clientTraceId ?? "")
      ? params.clientTraceId : "";
    // Resolve the exact catalog/selection identity and its saved final through
    // the same read owner. Board, telemetry, live payloads and server snapshots
    // are unrelated to this cursor write and must not gate its receipt.
    const resolve = () => this.resolveReadTask({
      provider: requested?.provider,
      threadId: requested?.threadId,
      streamId: params?.streamId,
    });
    const task = this.commandTrace?.measureBestEffort
      ? await this.commandTrace.measureBestEffort({ commandId, stage: "read-final-resolve", transport: "server" }, resolve)
      : await resolve();
    const projection = task ? this.projectTask(task, accountId) : null;
    const cursorBefore = projection?.readCursor;
    if (cursorBefore && requested && cursorBefore.answerTurnId === requested.turnId && cursorBefore.answerRevision === requested.revision
      && requested.provider === projection.latestFinal?.provider && requested.threadId === projection.latestFinal.threadId
      && !this.readStateStore.supersedes?.(requested)
      && !projection.readyAnswers.some(answer => answer.turnId === requested.turnId && answer.revision !== requested.revision)) {
      return { marked: true, final: { provider: requested.provider, threadId: requested.threadId,
        turnId: cursorBefore.answerTurnId, revision: cursorBefore.answerRevision,
        completedAt: new Date(cursorBefore.answerAtMs).toISOString() }, cursor: cursorBefore };
    }
    const newest = projection?.readyAnswers.at(-1) ?? projection?.latestFinal;
    const current = params?.scope === "queue" ? projection?.readyAnswers.find(answer => sameFinal(requested, answer))
      : params?.scope === "all" ? newest : projection?.priorityFinal ?? newest;
    const recordDecision = (decision) => this.commandTrace?.recordBestEffort?.({
      commandId, stage: "read-final-decision", transport: "server", outcome: "succeeded",
      metadata: { decision, ...(current ? { provider: current.provider, threadId: current.threadId,
        turnId: current.turnId, terminalRevision: current.revision } : {}) },
    });
    if (!current) {
      const reason = newest ? "stale-final" : "no-final";
      recordDecision(reason);
      return { marked: false, reason, ...(newest ? { latestFinal: newest } : {}) };
    }
    const exact = sameFinal(requested, current) && (params?.scope !== "interstream" || current.interstreamOnly);
    if (!exact) { recordDecision("stale-final"); return { marked: false, reason: "stale-final", latestFinal: current }; }
    recordDecision("exact");
    const cursor = await this.readStateStore.markRead({
      accountId,
      provider: current.provider,
      threadId: current.threadId,
      answerAt: current.completedAt,
      answerTurnId: current.turnId,
      answerRevision: current.revision,
    }, { commandId, commandTrace: this.commandTrace });
    if (cursor === null) {
      const latest = this.projectTask(task, accountId).latestFinal;
      return { marked: false, reason: "stale-final", ...(latest ? { latestFinal: latest } : {}) };
    }
    this.commandTrace?.recordBestEffort?.({ commandId, stage: "read-cursor-confirmed", transport: "server",
      outcome: "succeeded", metadata: { provider: current.provider, threadId: current.threadId,
        turnId: current.turnId, terminalRevision: current.revision, streamId: task?.streamId ?? null } });
    const projected = this.projectTask(task, accountId);
    this.commandTrace?.recordBestEffort?.({ commandId, stage: "read-cursor-projected", transport: "server",
      outcome: "succeeded", metadata: { provider: projected.latestFinal?.provider,
        threadId: projected.latestFinal?.threadId, turnId: projected.latestFinal?.turnId,
        terminalRevision: projected.latestFinal?.revision, unread: projected.unread } });
    return { marked: true, final: current, cursor };
  }
}
