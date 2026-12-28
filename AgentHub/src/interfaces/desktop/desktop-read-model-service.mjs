import { setImmediate } from "node:timers/promises";
import { pageReadyAnswers, projectReadyAnswers, summarizeReadyAnswers } from "../../application/ready-answer-projection.mjs";
import { readyAnswerTitle } from "../../application/turn-title.mjs";

function sameFinal(requested, final) {
  return final && String(requested?.provider ?? "").trim().toLowerCase() === final.provider
    && requested?.threadId === final.threadId && requested.turnId === final.turnId
    && Number(requested.revision) === final.revision;
}

export class DesktopReadModelService {
  #answerProjectionCache = new Map();
  #compactReads = new WeakMap();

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
    if (params?.view === "ready-answers-page") return this.readyAnswersPage(params, context);
    const accountId = this.accountId(context);
    let revision;
    const answerReader = this.readStateStore.snapshotAnswerReader;
    const { readyAnswerSummary, ...snapshotParams } = params ?? {};
    const summary = readyAnswerSummary === true && Number(snapshotParams.snapshotProtocol) >= 4
      && Boolean(answerReader);
    answerReader?.assertOpen();
    const result = await this.snapshotImpl({
      ...snapshotParams,
      // Read state belongs to the authenticated/local Hub account. Request
      // parameters cannot switch the account whose unread markers are read.
      accountId,
      ...(summary ? { readyAnswerSummary: true } : {}),
      // Apply canonical read/run state before collection hashes are calculated.
      ...(answerReader ? {
        projectTasks: tasks => this.#projectSnapshotTasks(tasks, accountId, answerReader, summary),
      } : {
        projectTask: task => {
          revision ??= this.readStateStore.projectionRevision;
          return this.projectTask(task, accountId, revision);
        },
      }),
    }, context);
    answerReader?.assertOpen();
    return result;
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
        ...(lastMessage.terminalFailureCode ? { terminalFailureCode: lastMessage.terminalFailureCode } : {}),
        ...(lastMessage.terminalFailureDetail ? { terminalFailureDetail: lastMessage.terminalFailureDetail } : {}) } : {}),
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

  #cachedAnswers(key, revision, compactRevision = null) {
    const cached = key && this.#answerProjectionCache.get(key);
    return cached && (cached.revision === revision || cached.revision === compactRevision) ? cached : null;
  }

  #answerKey(accountId, source, revision) {
    return revision == null ? null : JSON.stringify([
      accountId, source.provider, source.threadId, source.savedFinal, source.directFinal,
    ]);
  }

  #cacheAnswers(key, answers, revision) {
    const entry = { answers, revision };
    if (key && revision != null) {
      this.#answerProjectionCache.set(key, entry);
      if (this.#answerProjectionCache.size > 2_000) {
        this.#answerProjectionCache.delete(this.#answerProjectionCache.keys().next().value);
      }
    }
    return entry;
  }

  async #readSnapshotBatch(entries, accountId, reader, revision, summary) {
    const requests = new Map(entries.map(entry => [entry.key ?? entry, entry]));
    const work = [...requests.values()];
    const part = await reader.read({
      accountId,
      sources: work.map(entry => entry.source),
      key: JSON.stringify([accountId, revision, summary, work.map(entry => entry.key ?? entry.source)]),
      ...(summary ? { answerView: "summary" } : {}),
    });
    reader.assertOpen();
    const currentRevision = this.readStateStore.projectionRevision;
    const answers = new Map();
    for (const [index, entry] of work.entries()) {
      const answer = part.answers[index];
      answers.set(entry.key ?? entry, answer);
      if (revision === currentRevision) this.#cacheAnswers(entry.key, answer, currentRevision);
    }
    return { answers, currentRevision, workMs: part.workMs };
  }

  #readCompactAnswers(entries, accountId, reader, revision, compactRevision) {
    if (revision == null && compactRevision == null) {
      return this.#readCompactBatch(entries, accountId, reader, revision, compactRevision);
    }
    let inFlight = this.#compactReads.get(reader);
    if (!inFlight) {
      inFlight = new Map();
      this.#compactReads.set(reader, inFlight);
    }
    const key = JSON.stringify([accountId, compactRevision ?? revision, entries.map(entry => entry.key ?? entry.source)]);
    const shared = inFlight.get(key);
    if (shared) return shared.then(({ answers }) => ({ answers, batches: 0, shared: 1 }));

    const request = Promise.resolve().then(() => this.#readCompactBatch(entries, accountId, reader, revision, compactRevision))
      .finally(() => inFlight.delete(key));
    inFlight.set(key, request);
    return request;
  }

  async #readCompactBatch(entries, accountId, reader, revision, compactRevision) {
    const expected = compactRevision ?? revision;
    const currentRevision = () => compactRevision == null
      ? this.readStateStore.projectionRevision : this.readStateStore.compactProjectionRevision;
    const answers = [];
    let batches = 0;
    for (let offset = 0; offset < entries.length; offset += 16) {
      if (offset > 0) await setImmediate();
      reader.assertOpen();
      if (currentRevision() !== expected) return { answers: null, batches, shared: 0 };
      const batch = entries.slice(offset, offset + 16);
      batches += 1;
      const result = this.readStateStore.tryCompactRead(store => batch.map(({ source }) => {
        const projection = projectReadyAnswers(store, accountId, source, this.hasUnread,
          (provider, threadId, cursor) => store.compactReadyAnswers(provider, threadId, cursor, 32));
        return projection && summarizeReadyAnswers(projection);
      }));
      if (currentRevision() !== expected) return { answers: null, batches, shared: 0 };
      answers.push(...(result ?? batch.map(() => null)));
    }
    return { answers, batches, shared: 0 };
  }

  async #projectSnapshotTasks(tasks, accountId, reader, summary) {
    reader.assertOpen();
    const revision = this.readStateStore.projectionRevision;
    const compactRevision = summary ? this.readStateStore.compactProjectionRevision ?? null : null;
    const revisions = compactRevision && this.readStateStore.compactThreadRevisions?.(compactRevision);
    const entries = tasks.map(task => {
      if (task.backgroundThread) return { task };
      const source = this.#answerSource(task);
      const base = this.#answerKey(accountId, source, revision);
      const key = base && summary ? `summary:${base}` : base;
      const identity = String(source.provider ?? "").trim().toLowerCase() + "\0" + String(source.threadId ?? "").trim();
      const stamp = revisions
        ? `thread:${this.readStateStore.compactThreadEpoch}:${revisions.get(identity) ?? 0}` : compactRevision;
      return { task, source, key, stamp, cached: this.#cachedAnswers(key, revision, stamp) };
    });
    let missing = entries.filter(entry => entry.source && !entry.cached);
    let compactCount = 0;
    let compactBatches = 0;
    let sharedCompactRead = 0;
    if (summary && missing.length > 0 && this.readStateStore.tryCompactRead) {
      const compact = await this.#readCompactAnswers(missing, accountId, reader, revision, compactRevision);
      reader.assertOpen();
      compactBatches = compact.batches;
      sharedCompactRead = compact.shared;
      const currentRevision = this.readStateStore.projectionRevision;
      const currentCompactRevision = this.readStateStore.compactProjectionRevision ?? null;
      for (const entry of entries) {
        if (entry.cached && entry.cached.revision !== currentRevision
          && (compactRevision !== currentCompactRevision || entry.cached.revision !== entry.stamp)) entry.cached = null;
      }
      const version = compactRevision ?? revision;
      if (compact.answers && version === (compactRevision == null ? currentRevision : currentCompactRevision)) {
        missing.forEach((entry, index) => {
          const answers = compact.answers[index];
          if (!answers) return;
          entry.cached = this.#cacheAnswers(entry.key, answers, entry.stamp ?? version);
          compactCount += 1;
        });
      }
      missing = entries.filter(entry => entry.source && !entry.cached);
    }
    let answers;
    let workMs = 0;
    let workerCount = missing.length;
    if (missing.length) {
      const first = await this.#readSnapshotBatch(missing, accountId, reader, revision, summary);
      answers = first.answers;
      workMs = first.workMs;
      if (first.currentRevision !== revision && entries.some(entry => entry.cached)) {
        // A cursor or terminal write can land between the caller's cache read
        // and the worker's SQLite snapshot. Publish one coherent batch.
        const allSources = entries.filter(entry => entry.source);
        const coherent = await this.#readSnapshotBatch(allSources,
          accountId, reader, first.currentRevision, summary);
        answers = coherent.answers;
        workMs += coherent.workMs;
        workerCount += allSources.length;
      }
    }
    return {
      tasks: entries.map(entry => this.#applyAnswers(entry.task, answers?.get(entry.key ?? entry) ?? entry.cached?.answers)),
      workMs,
      ...(summary ? { compactCount, workerCount, compactBatches, sharedCompactRead } : {}),
    };
  }

  projectTask(task, accountId = this.accountId(), projectionRevision = null) {
    if (task?.backgroundThread) return this.#applyAnswers(task);
    const source = this.#answerSource(task);
    const key = this.#answerKey(accountId, source, projectionRevision);
    const cached = this.#cachedAnswers(key, projectionRevision);
    if (cached) return this.#applyAnswers(task, cached.answers);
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

  #compactReadProjection(accountId, source, requested) {
    return this.readStateStore.tryCompactRead?.(store => {
      if (typeof requested?.turnId === "string" && requested.turnId) {
        const addressed = projectReadyAnswers(store, accountId, source, this.hasUnread,
          (provider, threadId, cursor) => {
            const answer = store.compactReadyAnswer(provider, threadId, cursor, requested.turnId);
            return sameFinal(requested, answer) ? [answer] : null;
          });
        const cursor = addressed?.readCursor;
        const matchingCursor = cursor?.answerTurnId === requested.turnId && cursor.answerRevision === requested.revision;
        if (addressed && (addressed.readyAnswers.some(answer => sameFinal(requested, answer))
          || (matchingCursor && !addressed.readyAnswers.some(answer => answer.turnId === requested.turnId)))) {
          return { answers: addressed, mode: "indexed-exact" };
        }
      }
      const answers = projectReadyAnswers(store, accountId, source, this.hasUnread,
        (provider, threadId, cursor) => store.compactMarkerAnswers(provider, threadId, cursor, 32));
      return answers && { answers, mode: "indexed-window" };
    });
  }

  async #projectReadTask(task, accountId, commandId, reader, { requested, compactOnly = false } = {}) {
    if (!reader || task.backgroundThread) return { projection: this.projectTask(task, accountId) };
    const source = this.#answerSource(task);
    const startedAt = performance.now();
    const span = this.commandTrace?.startBestEffortSpan?.({
      commandId, stage: "read-final-project", transport: "server",
    });
    try {
      const compact = this.#compactReadProjection(accountId, source, requested);
      if (compact) {
        span?.finish({ outcome: "succeeded", metadata: { readMode: compact.mode, readMs: performance.now() - startedAt } });
        return { projection: this.#applyAnswers(task, compact.answers), compact: true };
      }
      if (compactOnly) {
        span?.finish({ outcome: "skipped", metadata: { reason: "compact-read-unavailable" } });
        return { projection: null };
      }
      const key = this.#answerKey(accountId, source, this.readStateStore.projectionRevision);
      const { answers, workMs } = await reader.read({ accountId, sources: [source], key });
      span?.finish({ outcome: "succeeded", metadata: {
        readMode: "worker", workerMs: workMs, waitAndTransferMs: Math.max(0, performance.now() - startedAt - workMs),
      } });
      return { projection: this.#applyAnswers(task, answers[0]) };
    } catch (error) {
      span?.finish({ outcome: "failed" });
      throw error;
    }
  }

  async markTaskRead(params, context = null) {
    const reader = this.readStateStore.addressedAnswerReader;
    const assertReader = () => {
      if (reader !== this.readStateStore.addressedAnswerReader) throw new Error("Ready answer reader is closed");
      reader?.assertOpen();
    };
    assertReader();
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
    assertReader();
    const { projection, compact } = task ? await this.#projectReadTask(task, accountId, commandId, reader,
      { requested: params?.scope === "queue" ? requested : null }) : { projection: null };
    assertReader();
    const cursorBefore = projection?.readCursor;
    if (cursorBefore && requested && cursorBefore.answerTurnId === requested.turnId && cursorBefore.answerRevision === requested.revision
      && requested.provider === projection.latestFinal?.provider && requested.threadId === projection.latestFinal.threadId
      && !this.readStateStore.supersedes?.(requested)
      && !projection.readyAnswers.some(answer => answer.turnId === requested.turnId && answer.revision !== requested.revision)) {
      const cursor = this.readStateStore.get?.({ accountId, provider: requested.provider, threadId: requested.threadId });
      if (cursor?.answerTurnId === cursorBefore.answerTurnId && cursor.answerRevision === cursorBefore.answerRevision) {
        return { marked: true, final: { provider: requested.provider, threadId: requested.threadId,
          turnId: cursor.answerTurnId, revision: cursor.answerRevision,
          completedAt: new Date(cursor.answerAtMs).toISOString() }, cursor };
      }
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
    const preserveUnreadFailures = params?.scope === "interstream";
    if (preserveUnreadFailures && (current.status === "failed"
      || projection.readyAnswers.some(answer => answer.status === "failed"))) {
      recordDecision("unread-failure");
      return { marked: false, reason: "unread-failure" };
    }
    recordDecision("exact");
    const cursor = await this.readStateStore.markRead({
      accountId,
      provider: current.provider,
      threadId: current.threadId,
      answerAt: current.completedAt,
      answerTurnId: current.turnId,
      answerRevision: current.revision,
    }, { commandId, commandTrace: this.commandTrace, assertReader, preserveUnreadFailures });
    if (cursor === null) {
      assertReader();
      const { projection: currentProjection } = await this.#projectReadTask(task, accountId, commandId, reader);
      assertReader();
      const latest = currentProjection.latestFinal;
      return { marked: false, reason: "stale-final", ...(latest ? { latestFinal: latest } : {}) };
    }
    this.commandTrace?.recordBestEffort?.({ commandId, stage: "read-cursor-confirmed", transport: "server",
      outcome: "succeeded", metadata: { provider: current.provider, threadId: current.threadId,
        turnId: current.turnId, terminalRevision: current.revision, streamId: task?.streamId ?? null } });
    if (commandId && this.commandTrace?.recordBestEffort) {
      // The confirmed cursor is already durable. A diagnostic read cannot
      // extend the acknowledgement or turn a committed marker into an error.
      const record = (projected) => this.commandTrace.recordBestEffort({
        commandId, stage: "read-cursor-projected", transport: "server",
        outcome: "succeeded", metadata: { provider: projected.latestFinal?.provider,
          threadId: projected.latestFinal?.threadId, turnId: projected.latestFinal?.turnId,
          terminalRevision: projected.latestFinal?.revision, unread: projected.unread },
      });
      if (reader) {
        void Promise.resolve().then(() => {
          assertReader();
          return this.#projectReadTask(task, accountId, commandId, reader, { compactOnly: compact });
        })
          .then(({ projection: projected }) => { if (projected) record(projected); }).catch(() => {});
      } else record(this.projectTask(task, accountId));
    }
    return { marked: true, final: current, cursor };
  }

  async readyAnswersPage(params, context = null) {
    const reader = this.readStateStore.snapshotAnswerReader;
    const accountId = this.accountId(context);
    const { provider, threadId, streamId, after: requested, since: requestedSince } = params ?? {};
    if (!provider || !threadId) return { answers: [], next: null };
    if (requested && (typeof requested.turnId !== "string" || !requested.turnId
      || requested.turnId.length > 200 || !Number.isSafeInteger(requested.revision) || requested.revision < 1
      || !Number.isFinite(Date.parse(requested.completedAt)))) throw new TypeError("Invalid ready answer continuation");
    const since = Number.isSafeInteger(requestedSince) && requestedSince > 0 ? requestedSince : 0;
    const after = requested ? { turnId: requested.turnId, revision: requested.revision, completedAt: requested.completedAt } : null;
    const task = await this.resolveReadTask({ provider, threadId, streamId });
    reader?.assertOpen();
    if (!task || task.backgroundThread) return { answers: [], next: null };
    const source = this.#answerSource(task);
    const page = { after, since, limit: 32 };
    if (!reader) return pageReadyAnswers(projectReadyAnswers(this.readStateStore, accountId, source, this.hasUnread), page);
    const result = await reader.read({ accountId, sources: [source], answerPage: page,
      key: JSON.stringify(["queue-page", accountId, source, page, this.readStateStore.projectionRevision]) });
    reader.assertOpen();
    return result.answers[0];
  }
}
