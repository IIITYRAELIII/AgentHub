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
    return this.snapshotImpl({
      ...(params ?? {}),
      // Read state belongs to the authenticated/local Hub account. Request
      // parameters cannot switch the account whose unread markers are read.
      accountId,
      // Apply canonical read/run state before collection hashes are calculated.
      projectTask: (task) => {
        revision ??= this.readStateStore.projectionRevision;
        return this.projectTask(task, accountId, revision);
      },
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

  #projectAnswers(task, accountId, revision) {
    const record = this.lastTaskMessage(task);
    const savedFinal = this.latestFinal(task, record);
    const directFinal = record?.lastDirectFinal ? this.latestFinal(task, record.lastDirectFinal) : null;
    if (revision != null && revision !== this.#answerProjectionRevision) {
      this.#answerProjectionRevision = revision;
      this.#answerProjectionCache.clear();
    }
    const key = revision == null ? null : JSON.stringify([
      accountId, task?.provider, task?.threadId, savedFinal, directFinal,
    ]);
    const cached = key && this.#answerProjectionCache.get(key);
    if (cached) return cached;
    const retained = (final) => final && !this.readStateStore.supersedes?.(final) ? final : null;
    const saved = retained(savedFinal);
    const provider = saved?.provider ?? task?.provider;
    const threadId = saved?.threadId ?? task?.threadId;
    const identified = ["codex", "claude", "opencode"].includes(provider) && Boolean(threadId);
    const cursor = identified && typeof this.readStateStore.get === "function"
      ? this.readStateStore.get({ accountId, provider, threadId }) : null;
    const indexed = identified ? this.readStateStore.readyAnswers?.(provider, threadId, cursor) ?? [] : [];
    const direct = retained(directFinal);
    const byTurn = new Map();
    for (const final of [direct, saved, ...indexed]) {
      if (!final) continue;
      const previous = byTurn.get(final.turnId);
      if (previous && previous.revision > final.revision) continue;
      if (previous?.revision === final.revision) {
        // Keep the legacy cursor guard and a saved direct title while the
        // background fills the index. The exact index owns classification.
        byTurn.set(final.turnId, { ...final,
          ...(previous.migrationGuard ? { migrationGuard: previous.migrationGuard } : {}),
          ...(!final.interstreamOnly && !final.title && previous.title ? { title: previous.title } : {}),
        });
      } else {
        byTurn.set(final.turnId, final);
      }
    }
    const ordered = [...byTurn.values()].sort((a, b) => Date.parse(a.completedAt) - Date.parse(b.completedAt)
      || (a.turnId < b.turnId ? -1 : a.turnId > b.turnId ? 1 : 0));
    const latestFinal = ordered.at(-1) ?? null;
    const isUnread = final => final && this.hasUnread({
      accountId,
      provider: final.provider, threadId: final.threadId, answerAt: final.completedAt,
      answerTurnId: final.turnId, answerRevision: final.revision, migrationGuard: final.migrationGuard,
    }, cursor);
    const readyAnswers = ordered.filter(isUnread);
    const unread = readyAnswers.length > 0;
    const priority = latestFinal?.interstreamOnly && readyAnswers.findLast(answer => !answer.interstreamOnly);
    const result = {
      readyAnswers, latestFinal,
      ...(priority ? { priorityFinal: priority } : {}),
      readCursor: cursor ? { answerAtMs: cursor.answerAtMs, answerTurnId: cursor.answerTurnId,
        answerRevision: cursor.answerRevision } : null,
      unread,
    };
    if (key) {
      this.#answerProjectionCache.set(key, result);
      if (this.#answerProjectionCache.size > 2_000) {
        this.#answerProjectionCache.delete(this.#answerProjectionCache.keys().next().value);
      }
    }
    return result;
  }

  projectTask(task, accountId = this.accountId(), projectionRevision = null) {
    if (task?.backgroundThread) {
      return { ...task, readyAnswers: [], latestFinal: null, lastAnswerRevision: null, readCursor: null, unread: false };
    }
    const answers = this.#projectAnswers(task, accountId, projectionRevision);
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
      lastAnswerRevision: latestFinal?.revision ?? null,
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
