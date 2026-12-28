import { observeRuntimeWorkerMemory } from "../application/runtime-worker-memory.mjs";
import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";

const DEFAULT_MAX_PENDING_REQUESTS = 32;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
const SNAPSHOT_INPUT_MEASUREMENTS = ["selectedJournalRecords", "materializedRecordJsonBytes", "journalSelectionMode"];
const TRACE_MEASUREMENTS = [
  ...SNAPSHOT_INPUT_MEASUREMENTS,
  "workerProcessId", "sqlWriteAttempts", "sqlRowPreparationMs", "sqlBeginMs", "sqlTransactionMs", "sqlMaxTransactionMs", "sqlTransactionCount",
  "sqlFirstLockAtMs", "sqlFirstReleaseAtMs", "sqlLastLockAtMs", "sqlLastReleaseAtMs", "sqlUnreleasedTransactions",
  "sqlQueueWaitMs", "sqlExecutionMs", "sqlRetries", "sqlExhausted",
  "sqlBeginRefused", "sqlRolledBack", "sqlCommitted", "sqlRollbackRefused",
  "queueWaitMs", "durationMs", "recordCount", "invalidRecordCount", "eventCount", "factCount",
  "workerRequestTransitMs", "workerReplyTransitMs", "journalOpenMs", "duplicateRecordCount", "ledgerPayloadReads",
  "indexedHistory", "historyColumnRows", "historyMigrationBatches", "historyMigrationComplete",
  "historyMigrationReadMs", "historyMigrationConflicts", "historyFactCacheHit",
  "legacyAccountIndexMs", "legacyAccountUpdateMs", "legacyAccountRowsUpdated",
  "workerThreadId", "reusedTurnCount", "accountingRecordsRead", "changedDayCount", "inspected", "candidateCount", "updated", "revisionReadMs", "projectionReadMs", "ledgerReadMs", "normalizeMs",
  "metadataReadMs", "recordReadMs", "fullTurnReadMs", "fullTurnSqlMs", "fullTurnDecodeMs", "fullTurnRowsRead",
  "mutationOwnerWaitMs", "titleMetadataPointReads", "titleMetadataBatchReads", "titleMetadataDeltaReads", "titleMetadataRows",
  "workspaceResolveMs", "workspaceReadMs", "factsReadMs", "factsPrepareMs", "accountCatalogReadMs", "renderMs",
  "lazyBuildMs", "commitMs", "aggregateMs", "reuseCheckMs", "reuseWindowMs", "factsRevisionReadMs", "reuseReceiptFailed",
  "expectedRevision", "revision",
  "revisionCheckMs", "reuseRevisionCheckMs", "renderedDayCount", "workspaceBatchCount", "workspaceReferenceCount",
  "accountingPointReads", "accountingIdentityScans", "accountingDeltaReads", "accountingCompactRows",
  "sourceRecords", "eligibleRecords", "targetLookups", "recordBytes",
];

function workerError(value) {
  const error = new Error(String(value?.message ?? "usage sync worker failed"));
  error.code = value?.code;
  error.errcode = value?.errcode;
  if (value?.stack) error.stack = value.stack;
  if (value?.measurements) Object.defineProperty(error, "measurements", { value: value.measurements });
  return error;
}
export class WorkLogUsageSyncWorkerStore {
  #worker = null;
  #sequence = 0;
  #pending = new Map();
  #closing = false;
  #closed = false;
  #lastProjection = null;
  #lastSnapshot = null;
  #lastJournalProjection = null;
  #lastMetadataRead = null;
  #lastMetadataMutation = null;
  #lastUsageHistory = null;
  #historyWorkerOptions;
  #historyInitialization = null;
  #historyMigration = null;
  #historyStore = null;
  #historyPending = 0;
  #traceService = null;
  #traceIdentity = randomUUID();

  constructor({
    databaseFile,
    legacyFile = "",
    deviceId = "",
    defaultRuntimeHomeIds = {},
    maxPendingRequests = DEFAULT_MAX_PENDING_REQUESTS,
    closeTimeoutMs = DEFAULT_CLOSE_TIMEOUT_MS,
    workerUrl = new URL("./work-log-usage-sync-worker.mjs", import.meta.url),
    WorkerImpl = Worker,
    historyReadOnly = false,
  } = {}) {
    if (!databaseFile) throw new TypeError("WorkLogUsageSyncWorkerStore requires a databaseFile");
    this.databaseFile = databaseFile;
    this.file = databaseFile;
    this.maxPendingRequests = maxPendingRequests;
    this.closeTimeoutMs = closeTimeoutMs;
    if (!historyReadOnly) this.#historyWorkerOptions = {
      databaseFile, deviceId, maxPendingRequests, closeTimeoutMs, workerUrl, WorkerImpl, historyReadOnly: true,
    };
    this.#worker = new WorkerImpl(workerUrl, {
      workerData: { databaseFile, legacyFile, deviceId, defaultRuntimeHomeIds, historyReadOnly },
    });
    observeRuntimeWorkerMemory("usageSync", this.#worker);
    this.#worker.unref?.();
    this.#worker.on("message", (message) => this.#settle(message));
    this.#worker.on("error", (error) => {
      this.#closed = true;
      this.#fail(error);
    });
    this.#worker.once("exit", (code) => {
      if (!this.#closed && !this.#closing) {
        this.#closed = true;
        this.#fail(new Error(`usage sync worker exited with code ${code}`));
      }
    });
  }

  events() {
    return this.#request("events");
  }

  facts() {
    return this.#request("facts");
  }

  setTraceService(service) {
    this.#traceService = service;
    this.#historyStore?.setTraceService(service);
  }

  prepareUsageHistoryColumns({ traceCommandId = "" } = {}) {
    this.#historyMigration ??= this.#request("migrate-usage-history", {}, { traceCommandId })
      .finally(() => { this.#historyMigration = null; });
    return this.#historyMigration;
  }

  #startTrace(type, id, traceCommandId = "") {
    try {
      return this.#traceService?.startBestEffortSpan?.({
        commandId: traceCommandId || `usage-worker:${this.#traceIdentity}:${id}`, stage: "usage-worker-request",
        transport: "server-runtime", recordStarted: true, metadata: { action: type },
      });
    } catch { return null; }
  }

  #finishTrace(request, outcome, value = {}) {
    const source = value?.measurements ?? value;
    try {
      request.trace?.finish({
        outcome, queueDepth: request.queueDepth,
        metadata: {
          ...(["ERR_SQLITE_ERROR", "SQLITE_BUSY", "SQLITE_LOCKED"].includes(value?.code)
            ? { sqliteErrorCode: value.code } : {}),
          ...(Number.isSafeInteger(value?.errcode) && value.errcode >= 0 ? { sqliteNativeCode: value.errcode } : {}),
          ...(source?.fullRenderReason ? { fullRenderReason: source.fullRenderReason } : {}),
          ...(value?.reason === "stale-journal-revision" ? { reason: value.reason } : {}),
          ...Object.fromEntries(TRACE_MEASUREMENTS
            .filter((key) => Number.isFinite(source?.[key]) && source[key] >= 0)
            .map((key) => [key, source[key]])),
          ...Object.fromEntries(["conflict", "projectionDeferred", "projectionReused", "renderSkipped", "accountingBulkRead", "factsSourceRead"]
            .filter((key) => typeof value?.[key] === "boolean")
            .map((key) => [key, value[key]])),
          ...(source?.scopeChanges ? { scopeChanges: source.scopeChanges } : {}),
        },
      })?.catch?.(() => {});
    } catch { /* Diagnostics never change a worker operation's result. */ }
  }

  usageHistory(payload = {}, { workspaceResolver = null, traceCommandId = "" } = {}) {
    const startedAt = performance.now();
    if (this.#historyWorkerOptions) {
      if (this.#closing || this.#closed) return Promise.reject(new Error("usage sync worker is unavailable"));
      if (this.#historyPending >= this.maxPendingRequests) {
        return Promise.reject(new Error("usage sync worker request queue is full"));
      }
      if (this.#historyStore?.#closed) {
        this.#historyStore = null;
        this.#historyInitialization = null;
      }
      this.#historyPending += 1;
      // The writer initializes and migrates both tables once. Large history
      // reads then use one read-only WAL snapshot on a separate event loop.
      this.#historyInitialization ??= this.#request("prepare-usage-history", {}, { traceCommandId }).then(() => {
        if (this.#closing || this.#closed) throw new Error("usage sync worker is unavailable");
        this.#historyStore = new WorkLogUsageSyncWorkerStore(this.#historyWorkerOptions);
        this.#historyStore.setTraceService(this.#traceService);
        return this.#historyStore;
      }).catch(error => {
        this.#historyInitialization = null;
        throw error;
      });
      return this.#historyInitialization.then(async store => {
        const history = await store.usageHistory(payload, { workspaceResolver, traceCommandId });
        this.#lastUsageHistory = { ...store.#lastUsageHistory, totalMs: performance.now() - startedAt };
        if (this.#lastUsageHistory.indexedHistory === 0) {
          void this.prepareUsageHistoryColumns({ traceCommandId }).catch(() => {});
        }
        return history;
      }).finally(() => { this.#historyPending -= 1; });
    }
    return this.#request("usage-history", {
      ...payload,
      resolveWorkspaces: Boolean(payload.workspaceId || payload.streamId)
        && typeof workspaceResolver === "function",
    }, { workspaceResolver, traceCommandId }).then(({ history, measurements }) => {
      this.#lastUsageHistory = {
        ...measurements, totalMs: performance.now() - startedAt, completedAtMs: Date.now(),
      };
      return history;
    });
  }

  importSnapshot(snapshot) {
    return this.#request("import-snapshot", { snapshot });
  }

  ensureTurnFact(fact, { traceCommandId = "" } = {}) {
    return this.#request("ensure-turn-fact", { fact }, { traceCommandId });
  }

  reconcileSnapshot(snapshot) {
    return this.#request("reconcile-snapshot", { snapshot });
  }

  replaceEvents(events) {
    return this.#request("replace-events", { events });
  }

  adoptDeviceIds(deviceIds) {
    return this.#request("adopt-device-ids", { deviceIds });
  }

  projectAccountUsage(payload) {
    return this.#request("project-account-usage", payload).then((result) => {
      this.#lastProjection = {
        durationMs: result.durationMs,
        eventCount: result.eventCount,
        completedAtMs: Date.now(),
      };
      return result;
    });
  }

  projectJournal(payload = {}, { workspaceResolver = null, traceCommandId = "" } = {}) {
    return this.#request("project-journal", {
      ...payload,
      resolveWorkspaces: typeof workspaceResolver === "function",
    }, { workspaceResolver, traceCommandId }).then((result) => {
      this.#lastJournalProjection = result;
      return result;
    });
  }

  readTurnMetadataCandidates(payload) {
    const startedAt = performance.now();
    return this.#request("read-turn-metadata-candidates", payload).then((result) => {
      this.#lastMetadataRead = {
        kind: payload.kind, inspected: result.inspected, candidates: result.candidates.length,
        durationMs: result.durationMs, totalMs: performance.now() - startedAt, completedAtMs: Date.now(),
      };
      return result.candidates;
    });
  }

  synchronizeTurnMetadata(payload, { mutationLock = null } = {}) {
    return this.#request("synchronize-turn-metadata", {
      ...payload, serializeMutation: typeof mutationLock === "function",
    }, { mutationLock }).then((result) => {
      this.#lastMetadataMutation = {
        kind: payload.kind, updated: result.updated, durationMs: result.durationMs, completedAtMs: Date.now(),
      };
      return result;
    });
  }

  async synchronizeTaskTitles(payload, { mutationLock = null, traceCommandId = "" } = {}) {
    const request = { ...payload, serializeMutation: typeof mutationLock === "function" };
    const options = { mutationLock, traceCommandId };
    try {
      return await this.#request("synchronize-task-titles", request, options);
    } catch (error) {
      if (error.code !== "JOURNAL_REVISION_CONFLICT") throw error;
      // The response settles after the first owner releases its grant. An
      // earlier batch may already have committed before the stale CAS.
      const result = await this.#request("synchronize-task-titles", request, options);
      const committed = error.measurements?.updated ?? 0;
      return committed ? { ...result, updated: result.updated + committed, projectionRequired: true } : result;
    }
  }

  usageSyncSnapshot(payload, { traceCommandId = "" } = {}) {
    return this.#request("usage-sync-snapshot", payload, { traceCommandId }).then((result) => {
      this.#lastSnapshot = {
        durationMs: result.durationMs,
        eventCount: result.events?.length ?? 0,
        ...Object.fromEntries(SNAPSHOT_INPUT_MEASUREMENTS
          .filter(key => Number.isFinite(result[key]) && result[key] >= 0)
          .map(key => [key, result[key]])),
        completedAtMs: Date.now(),
      };
      return result;
    });
  }

  usageSyncState() {
    return this.#request("usage-sync-state");
  }

  diagnostics() {
    return {
      pendingRequests: this.#pending.size + this.#historyPending,
      closed: this.#closed,
      lastProjection: this.#lastProjection,
      lastSnapshot: this.#lastSnapshot,
      lastJournalProjection: this.#lastJournalProjection,
      lastMetadataRead: this.#lastMetadataRead,
      lastMetadataMutation: this.#lastMetadataMutation,
      lastUsageHistory: this.#lastUsageHistory,
    };
  }

  async close() {
    const history = this.#historyStore?.close();
    const [mainResult, historyResult] = await Promise.allSettled([this.#closeWorker(), history]);
    if (mainResult.status === "rejected") throw mainResult.reason;
    if (historyResult.status === "rejected") throw historyResult.reason;
  }

  async #closeWorker() {
    if (this.#closed || this.#closing) return;
    this.#closing = true;
    const worker = this.#worker;
    if (!worker) {
      this.#closed = true;
      return;
    }
    let timer = null;
    try {
      await Promise.race([
        this.#request("close", {}, { allowClosing: true }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("usage sync worker close timed out")),
            this.closeTimeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      this.#closed = true;
      this.#worker = null;
      this.#fail(new Error("usage sync worker is closed"));
      await worker.terminate().catch(() => {});
    }
  }

  #request(type, payload = {}, { allowClosing = false, workspaceResolver = null, mutationLock = null, traceCommandId = "" } = {}) {
    if (this.#closed || (this.#closing && !allowClosing) || !this.#worker) {
      return Promise.reject(new Error("usage sync worker is unavailable"));
    }
    if (this.#pending.size >= this.maxPendingRequests) {
      return Promise.reject(new Error("usage sync worker request queue is full"));
    }
    const id = ++this.#sequence;
    this.#worker.ref?.();
    return new Promise((resolve, reject) => {
      const request = {
        resolve, reject, workspaceResolver, mutationLock,
        trace: this.#startTrace(type, id, traceCommandId), queueDepth: this.#pending.size,
      };
      this.#pending.set(id, request);
      try {
        this.#worker.postMessage({ id, type, payload, postedAt: performance.now() });
      } catch (error) {
        this.#pending.delete(id);
        this.#finishTrace(request, "failed");
        reject(error);
      }
    });
  }

  #settle(message) {
    const request = this.#pending.get(message?.id);
    if (!request) return;
    if (message.type === "journal-mutation") {
      let granted = false;
      void Promise.resolve().then(() => request.mutationLock(() => new Promise((resolve, reject) => {
        request.mutationResult = { resolve, reject };
        granted = true;
        this.#worker.postMessage({ id: message.id, type: "journal-mutation-granted" });
      }))).then((value) => this.#settle({ id: message.id, value }), (error) => {
        if (!granted) this.#worker?.postMessage({
          id: message.id, type: "journal-mutation-granted", error: { message: String(error?.message ?? error) },
        });
        this.#settle({ id: message.id, error });
      });
      return;
    }
    if (message.type === "journal-workspaces") {
      void Promise.resolve().then(() => typeof request.workspaceResolver?.batch === "function"
        ? request.workspaceResolver.batch(message.references)
        : Promise.all(message.references.map((reference) => request.workspaceResolver(reference))))
        .then(bindings => {
          if (!Array.isArray(bindings) || bindings.length !== message.references.length) {
            throw new Error("Workspace batch lookup returned an incomplete result");
          }
          return bindings;
        })
        .then((bindings) => this.#worker?.postMessage({
          id: message.id, type: "journal-workspaces-result", bindings,
        }))
        .catch((error) => this.#worker?.postMessage({
          id: message.id, type: "journal-workspaces-result",
          error: { message: String(error?.message ?? error) },
        }));
      return;
    }
    if (request.mutationResult) {
      const result = request.mutationResult;
      request.mutationResult = null;
      if (message.error) result.reject(workerError(message.error));
      else result.resolve(message.value);
      return;
    }
    this.#pending.delete(message.id);
    const measurements = message.value?.measurements ?? message.error?.measurements ?? message.measurements;
    if (measurements && Number.isFinite(message.replyPostedAt)) {
      measurements.workerReplyTransitMs = Math.max(0, performance.now() - message.replyPostedAt);
    }
    const failed = message.error || message.value?.conflict === true
      || message.value?.projectionDeferred === true;
    this.#finishTrace(request, failed ? "failed" : "succeeded",
      message.error ?? (message.measurements ? { ...message.value, ...message.measurements } : message.value));
    if (message.error) request.reject(workerError(message.error));
    else request.resolve(message.value);
    if (!this.#pending.size) this.#worker?.unref?.();
  }

  #fail(error) {
    for (const request of this.#pending.values()) {
      this.#finishTrace(request, "failed");
      request.mutationResult?.reject(error);
      request.reject(error);
    }
    this.#pending.clear();
  }
}
