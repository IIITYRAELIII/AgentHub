import { randomUUID } from "node:crypto";

const TIMER_NAME = "work-log-usage-sync";
const USG001_HISTORY_RESEND_VERSION = 1;
const USAGE_FACT_SCHEMA_VERSION = 2;
const DEFAULT_ANTI_ENTROPY_INTERVAL_MS = 60 * 60_000;

function numberField(value) {
  return Math.max(0, Number(value) || 0);
}

function syncHasChanges({ push = {}, pull = {}, exportedEvents = 0, remoteEvents = 0 } = {}) {
  return Boolean(
    numberField(push.added)
    || numberField(push.updated)
    || numberField(push.rejected)
    || numberField(pull.added)
    || numberField(pull.updated)
    || numberField(pull.pruned)
    || numberField(pull.projected)
    || numberField(exportedEvents)
    || numberField(remoteEvents),
  );
}

function isUsageTurnEvent(event) {
  const type = String(event?.type ?? "").trim();
  const eventId = String(event?.eventId ?? event?.id ?? "").trim();
  return type === "turn" || (!type && !eventId.startsWith("auth:") && !eventId.startsWith("limit:"));
}

function latestTurnObservedAt(events = []) {
  let latest = "";
  let latestMs = 0;
  for (const event of Array.isArray(events) ? events : []) {
    if (!isUsageTurnEvent(event)) continue;
    const observedAt = String(event?.observedAt ?? "").trim();
    const observedMs = Date.parse(observedAt) || 0;
    if (observedMs > latestMs) {
      latestMs = observedMs;
      latest = observedAt;
    }
  }
  return latest;
}

function usageFactSchemaVersion(value) {
  return Math.max(0, Math.trunc(Number(value?.usageFactSchemaVersion) || 0));
}

function text(value) {
  return String(value ?? "").trim();
}

function digest(value) {
  return text(value?.digest);
}

function sameFactSummary(left, right) {
  return Boolean(
    left
    && right
    && Number(left.count) === Number(right.count)
    && digest(left) !== ""
    && digest(left) === digest(right)
  );
}

function shouldRunAntiEntropy(remoteConfig, now, intervalMs) {
  const last = Date.parse(remoteConfig?.lastUsageAntiEntropyAt) || 0;
  return !last || (now.getTime() - last) >= intervalMs;
}

export class UsageSyncAutoService {
  #missingHistoryPushUrl = "";
  #backgroundAbort = null;

  constructor({
    timers,
    backgroundSyncEnabled = false,
    remoteConfigStore,
    identityStore,
    workLogUsageStore,
    clientFactory,
    projectRoot,
    projectionProjectRoots = [],
    workLogFile = null,
    initialDelayMs = 30_000,
    intervalMs = 5 * 60_000,
    antiEntropyIntervalMs = DEFAULT_ANTI_ENTROPY_INTERVAL_MS,
    trace = null,
    suggestedDeviceLabel = null,
    isStopping = () => false,
    now = () => new Date(),
    logger = console,
  } = {}) {
    if (!timers || typeof timers.schedule !== "function") {
      throw new TypeError("UsageSyncAutoService requires timers");
    }
    if (!remoteConfigStore || typeof remoteConfigStore.load !== "function") {
      throw new TypeError("UsageSyncAutoService requires a remoteConfigStore");
    }
    if (!identityStore?.deviceId) {
      throw new TypeError("UsageSyncAutoService requires an identityStore");
    }
    if (!workLogUsageStore || typeof workLogUsageStore.usageSyncSnapshot !== "function") {
      throw new TypeError("UsageSyncAutoService requires a workLogUsageStore");
    }
    if (typeof clientFactory !== "function") {
      throw new TypeError("UsageSyncAutoService requires a clientFactory");
    }
    this.timers = timers;
    this.backgroundSyncEnabled = backgroundSyncEnabled;
    this.remoteConfigStore = remoteConfigStore;
    this.identityStore = identityStore;
    this.workLogUsageStore = workLogUsageStore;
    this.clientFactory = clientFactory;
    this.projectRoot = projectRoot;
    this.projectionProjectRoots = projectionProjectRoots;
    this.workLogFile = workLogFile;
    this.initialDelayMs = initialDelayMs;
    this.intervalMs = intervalMs;
    this.antiEntropyIntervalMs = antiEntropyIntervalMs;
    this.trace = trace;
    this.suggestedDeviceLabel = typeof suggestedDeviceLabel === "function" ? suggestedDeviceLabel : null;
    this.isStopping = isStopping;
    this.now = typeof now === "function" ? now : () => new Date();
    this.logger = logger;
    this.syncInFlight = null;
  }

  schedule(delayMs = this.intervalMs) {
    if (!this.backgroundSyncEnabled || this.isStopping()) return;
    this.timers.schedule(TIMER_NAME, () => {
      if (!this.backgroundSyncEnabled || this.isStopping()) return;
      void this.sync({ background: true }).catch((error) => {
        if (error?.name !== "AbortError") this.logger.warn?.(`Usage sync failed: ${error.message}`);
      });
    }, Math.max(0, Number(delayMs) || 0), { unref: true });
  }

  scheduleInitial() {
    this.schedule(this.initialDelayMs);
  }

  setBackgroundSyncEnabled(enabled) {
    if (this.backgroundSyncEnabled === enabled) return;
    this.backgroundSyncEnabled = enabled;
    if (enabled) this.schedule(0);
    else this.stop();
  }

  stop() {
    this.timers.clear?.(TIMER_NAME);
    this.#backgroundAbort?.abort();
  }

  sync({ background = false } = {}) {
    if (background && (!this.backgroundSyncEnabled || this.isStopping())) return Promise.resolve({ skipped: true, reason: "disabled" });
    if (this.#backgroundAbort?.signal.aborted && !background) {
      return this.syncInFlight.catch(() => {}).then(() => this.sync());
    }
    if (this.syncInFlight) return this.syncInFlight;
    const operationId = `usage-sync:${randomUUID()}`;
    const controller = background ? new AbortController() : null;
    this.#backgroundAbort = controller;
    this.syncInFlight = this.#measure(operationId, "total", () => this.#syncOnce(operationId, controller?.signal)).finally(() => {
      this.#backgroundAbort = null;
      this.syncInFlight = null;
      this.schedule(controller?.signal.aborted ? 0 : this.intervalMs);
    });
    return this.syncInFlight;
  }

  async createEnrollmentCode({ ttlSeconds = 10_800 } = {}) {
    const remoteConfig = await this.remoteConfigStore.load();
    const serverUrl = String(remoteConfig?.serverUrl ?? "").trim();
    if (!serverUrl || !remoteConfig?.enrolledAt) {
      throw new Error("usage-sync is not enrolled");
    }
    const client = this.clientFactory({ serverUrl, identityStore: this.identityStore });
    return client.createEnrollmentCode({ ttlSeconds });
  }

  async enroll({ serverUrl = "", code = "" } = {}) {
    const normalizedServerUrl = String(serverUrl ?? "").trim()
      || String((await this.remoteConfigStore.load())?.serverUrl ?? "").trim();
    if (!normalizedServerUrl) throw new Error("Usage sync server URL is required");
    const client = this.clientFactory({
      serverUrl: normalizedServerUrl,
      identityStore: this.identityStore,
    });
    const result = await client.enroll(code);
    await this.remoteConfigStore.rememberEnrollment({
      serverUrl: normalizedServerUrl,
      deviceId: this.identityStore.deviceId,
      result,
    });
    const sync = await this.sync();
    return { enrolled: true, result, sync };
  }

  async deviceLabelStatus() {
    const label = String(this.identityStore.label ?? "").trim();
    const suggested = String(await this.#suggestDeviceLabel() || label).trim();
    const confirmedAt = String(this.identityStore.labelConfirmedAt ?? "").trim();
    return {
      deviceId: this.identityStore.deviceId,
      deviceLabel: label,
      suggestedDeviceLabel: suggested,
      deviceLabelConfirmed: Boolean(confirmedAt),
      deviceLabelConfirmedAt: confirmedAt,
      deviceLabelPromptRequired: !confirmedAt,
    };
  }

  async setDeviceLabel(value) {
    const label = String(value ?? "").trim();
    if (!label) throw new Error("Никнейм устройства пустой");
    await this.identityStore.setLabel(label, { confirmed: true });
    this.workLogUsageStore.setUsageSyncDeviceLabel?.(this.identityStore.label);
    let sync = { skipped: true, reason: "not-run" };
    try {
      sync = await this.sync();
    } catch (error) {
      sync = { skipped: true, failed: true, reason: error.message };
    }
    return {
      updated: true,
      deviceId: this.identityStore.deviceId,
      deviceLabel: this.identityStore.label,
      deviceLabelConfirmedAt: this.identityStore.labelConfirmedAt,
      sync,
    };
  }

  async #syncOnce(operationId, signal) {
    const measure = (stage, action) => this.#measure(operationId, stage, () => {
      signal?.throwIfAborted();
      return action();
    });
    const remoteConfig = await measure("config", () => this.remoteConfigStore.load());
    const serverUrl = String(remoteConfig?.serverUrl ?? "").trim();
    if (!serverUrl) return { skipped: true, reason: "not-configured" };
    if (!remoteConfig?.enrolledAt) return { skipped: true, reason: "not-enrolled", serverUrl };
    const client = this.clientFactory({ serverUrl, identityStore: this.identityStore, signal });
    const historyResendDoneVersion = Math.max(
      0,
      Math.trunc(Number(remoteConfig.lastUsageHistoryResendVersion) || 0),
    );
    const forceHistoryResend = historyResendDoneVersion < USG001_HISTORY_RESEND_VERSION;
    if (forceHistoryResend && this.#missingHistoryPushUrl === serverUrl) {
      await measure("push-route", async () => {
        // A signed empty push checks the same route without exporting any facts.
        // Only the full push below can acknowledge the pending history resend.
        const probe = await client.push({ version: 1, deviceId: this.identityStore.deviceId, events: [] });
        if (probe?.ok !== true || numberField(probe.rejected)) {
          throw new Error("Usage sync push route did not acknowledge the empty request");
        }
      });
      this.#missingHistoryPushUrl = "";
    }
    const localStateBefore = typeof this.workLogUsageStore.usageSyncState === "function"
      ? await measure("state-before", () => this.workLogUsageStore.usageSyncState())
      : { localStoreGeneration: "", factSummary: null };
    const cursorServerGeneration = text(remoteConfig.lastUsagePullServerGeneration);
    const cursorLocalGeneration = text(remoteConfig.lastUsagePullLocalGeneration);
    const currentLocalGeneration = text(localStateBefore.localStoreGeneration);
    const cursorLocalGenerationChanged = Boolean(
      cursorLocalGeneration
      && currentLocalGeneration
      && cursorLocalGeneration !== currentLocalGeneration
    );
    const snapshot = await measure("snapshot", () => this.workLogUsageStore.usageSyncSnapshot({
      deviceId: this.identityStore.deviceId,
      deviceLabel: this.identityStore.label,
      afterObservedAt: forceHistoryResend ? "" : remoteConfig.lastUsagePushWatermark,
      afterJournalRevision: forceHistoryResend ? 0 : remoteConfig.lastUsagePushJournalRevision,
      ownFactsOnly: true,
    }, { signal, traceCommandId: operationId }));
    let push;
    try {
      push = await measure("push", () => client.push(snapshot));
    } catch (error) {
      if (forceHistoryResend && error?.status === 404) this.#missingHistoryPushUrl = serverUrl;
      throw error;
    }
    const pushAccepted = push?.ok !== false && !numberField(push.rejected);
    const serverAcceptsUsageFacts = usageFactSchemaVersion(push) >= USAGE_FACT_SCHEMA_VERSION;
    const canAdvanceUsageCursor = pushAccepted && (!forceHistoryResend || serverAcceptsUsageFacts);
    const usageWatermark = canAdvanceUsageCursor ? latestTurnObservedAt(snapshot.events) : "";
    const usageJournalRevision = canAdvanceUsageCursor
      ? Math.max(0, Math.trunc(Number(snapshot.journalRevision) || 0))
      : null;
    const usageHistoryResendVersion = forceHistoryResend && canAdvanceUsageCursor
      ? USG001_HISTORY_RESEND_VERSION
      : null;
    const rememberPushOptions = {
      usageWatermark,
      usageJournalRevision,
    };
    if (usageHistoryResendVersion != null) {
      rememberPushOptions.usageHistoryResendVersion = usageHistoryResendVersion;
    }
    await measure("push-cursor", () => this.remoteConfigStore.rememberPush(push, rememberPushOptions));
    const serverGenerationAfterPush = text(push.datasetGeneration);
    const serverRevisionAfterPush = Number(push.serverRevision ?? 0) || 0;
    const cursorRevision = Math.max(0, Math.trunc(Number(remoteConfig.lastUsagePullRevision) || 0));
    const cursorInvalidReasons = [];
    if (cursorLocalGenerationChanged && cursorRevision) cursorInvalidReasons.push("cursor-generation-mismatch");
    if (
      cursorRevision
      && serverGenerationAfterPush
      && (!cursorServerGeneration || !cursorLocalGeneration || !currentLocalGeneration)
    ) {
      cursorInvalidReasons.push("cursor-generation-mismatch");
    }
    if (cursorServerGeneration && serverGenerationAfterPush && cursorServerGeneration !== serverGenerationAfterPush) {
      cursorInvalidReasons.push("server-generation-changed");
    }
    if (cursorRevision && serverRevisionAfterPush && serverRevisionAfterPush < cursorRevision) {
      cursorInvalidReasons.push("server-revision-regressed");
    }
    const runAntiEntropy = shouldRunAntiEntropy(remoteConfig, this.#now(), this.antiEntropyIntervalMs);
    let remoteSnapshot = null;
    let remoteEvents = 0;
    let pull = { imported: true, before: null, after: null, added: 0, updated: 0, projected: false };
    let localStateAfterPull = localStateBefore;
    let repair = null;
    let antiEntropyMismatch = false;

    const runFullReconcile = async (reasons) => {
      const fullSnapshot = await measure("full-pull", () => client.pull());
      const fullRemoteEvents = Array.isArray(fullSnapshot.events) ? fullSnapshot.events.length : 0;
      const reconcile = await measure("reconcile", () => this.workLogUsageStore.importUsageSyncSnapshotAndProject({
        snapshot: fullSnapshot,
        projectRoot: this.projectRoot,
        projectionProjectRoots: this.projectionProjectRoots,
        workLogFile: this.workLogFile,
        reconcile: true,
      }));
      localStateAfterPull = typeof this.workLogUsageStore.usageSyncState === "function"
        ? await measure("state-reconcile", () => this.workLogUsageStore.usageSyncState())
        : localStateAfterPull;
      const fullSummary = fullSnapshot.factSummary || null;
      const summaryRequired = Boolean(digest(fullSummary) || text(fullSnapshot.datasetGeneration));
      const converged = summaryRequired
        ? sameFactSummary(localStateAfterPull.factSummary, fullSummary)
        : true;
      repair = {
        attempted: true,
        reasons,
        remoteEvents: fullRemoteEvents,
        pull: reconcile,
        converged,
      };
      if (!converged) {
        repair.failed = true;
        repair.reason = "fact-summary-mismatch-after-reconcile";
      } else {
        repair.projection = await measure("repair-projection", () => this.#ensureRepairProjection());
      }
      remoteSnapshot = fullSnapshot;
      remoteEvents = fullRemoteEvents;
      pull = reconcile;
    };

    if (cursorInvalidReasons.length) {
      await runFullReconcile([...new Set(cursorInvalidReasons)]);
    } else {
      remoteSnapshot = await measure("pull", () => client.pull({ sinceRevision: cursorRevision }));
      remoteEvents = Array.isArray(remoteSnapshot.events) ? remoteSnapshot.events.length : 0;
      pull = remoteEvents
        ? await measure("import", () => this.workLogUsageStore.importUsageSyncSnapshotAndProject({
          snapshot: remoteSnapshot,
          projectRoot: this.projectRoot,
          projectionProjectRoots: this.projectionProjectRoots,
          workLogFile: this.workLogFile,
        }))
        : { imported: true, before: null, after: null, added: 0, updated: 0, projected: false };
      localStateAfterPull = typeof this.workLogUsageStore.usageSyncState === "function"
        ? await measure("state-after", () => this.workLogUsageStore.usageSyncState())
        : { localStoreGeneration: "", factSummary: null };
      const antiEntropySnapshot = runAntiEntropy
        ? await measure("summary", () => this.#usageSummary(client))
        : null;
      const postPullInvalidReasons = [];
      const remoteGeneration = text(
        antiEntropySnapshot?.datasetGeneration || remoteSnapshot.datasetGeneration || serverGenerationAfterPush,
      );
      if (
        cursorRevision
        && remoteGeneration
        && (!cursorServerGeneration || !cursorLocalGeneration || !currentLocalGeneration)
      ) {
        postPullInvalidReasons.push("cursor-generation-mismatch");
      }
      if (cursorServerGeneration && remoteGeneration && cursorServerGeneration !== remoteGeneration) {
        postPullInvalidReasons.push("server-generation-changed");
      }
      if (cursorRevision && Number(remoteSnapshot.serverRevision ?? 0) < cursorRevision) {
        postPullInvalidReasons.push("server-revision-regressed");
      }
      const remoteSummary = antiEntropySnapshot?.factSummary || null;
      const summaryMismatch = Boolean(remoteSummary && !sameFactSummary(localStateAfterPull.factSummary, remoteSummary));
      antiEntropyMismatch = runAntiEntropy && summaryMismatch;
      if (postPullInvalidReasons.length || antiEntropyMismatch) {
        cursorInvalidReasons.push(...postPullInvalidReasons);
        await runFullReconcile(postPullInvalidReasons.length
          ? [...new Set(postPullInvalidReasons)]
          : ["fact-summary-mismatch"]);
      }
    }
    const serverRevision = Number(remoteSnapshot.serverRevision ?? push.serverRevision ?? 0) || null;
    const serverGeneration = text(remoteSnapshot.datasetGeneration || push.datasetGeneration);
    const canAdvancePullCursor = !repair?.attempted || repair.converged === true;
    const antiEntropyAt = runAntiEntropy && canAdvancePullCursor ? this.#now().toISOString() : "";
    const rememberPullOptions = { serverRevision: canAdvancePullCursor ? serverRevision : null };
    if (canAdvancePullCursor && serverGeneration) rememberPullOptions.serverGeneration = serverGeneration;
    if (canAdvancePullCursor && text(localStateAfterPull.localStoreGeneration)) {
      rememberPullOptions.localGeneration = text(localStateAfterPull.localStoreGeneration);
    }
    if (canAdvancePullCursor && localStateAfterPull.factSummary) {
      rememberPullOptions.factSummary = localStateAfterPull.factSummary;
    }
    if (antiEntropyAt) rememberPullOptions.antiEntropyAt = antiEntropyAt;
    if (repair?.converged) rememberPullOptions.replaceCursor = true;
    await measure("pull-cursor", () => this.remoteConfigStore.rememberPull(pull, rememberPullOptions));
    const result = {
      synced: true,
      exportedEvents: Array.isArray(snapshot.events) ? snapshot.events.length : 0,
      remoteEvents,
      serverRevision,
      serverGeneration,
      factSummary: localStateAfterPull.factSummary,
      antiEntropy: { checked: runAntiEntropy, mismatch: antiEntropyMismatch },
      repair,
      usageWatermark,
      usageJournalRevision,
      usageHistoryResendVersion,
      usageHistoryResendPending: forceHistoryResend && !usageHistoryResendVersion,
      push,
      pull,
      serverUrl,
    };
    if (syncHasChanges(result)) {
      this.logger.info?.(
        `Usage sync completed: pushed +${numberField(push.added)}/${numberField(push.updated)}, `
        + `pulled +${numberField(pull.added)}/${numberField(pull.updated)}, `
        + `remote events ${result.remoteEvents}`,
      );
    }
    return result;
  }

  async #measure(operationId, stage, action) {
    let span;
    try {
      span = this.trace?.startBestEffortSpan?.({
        commandId: operationId, stage: `usage-sync-${stage}`, transport: "local", recordStarted: true,
      });
    } catch { /* Instrumentation never admits or rejects a sync. */ }
    let outcome = "failed";
    let result;
    let httpStatus;
    try {
      result = await action();
      outcome = "succeeded";
      return result;
    } catch (error) {
      if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599) httpStatus = error.status;
      throw error;
    } finally {
      // Timing observes the existing operation. It cannot own its outcome,
      // serialize another sync, or expose account/record/network payloads.
      const metadata = {};
      if (httpStatus !== undefined) metadata.httpStatus = httpStatus;
      for (const key of ["added", "updated", "rejected", "pruned", "exportedEvents", "remoteEvents"]) {
        if (Number.isSafeInteger(result?.[key]) && result[key] >= 0) metadata[key] = result[key];
      }
      if (Array.isArray(result?.events)) metadata.events = result.events.length;
      try {
        const recorded = span?.finish?.({ outcome, metadata });
        Promise.resolve(recorded).catch(() => {});
      } catch { /* Telemetry failure does not change sync or cursor ownership. */ }
    }
  }

  async #suggestDeviceLabel() {
    if (!this.suggestedDeviceLabel) return "";
    try {
      return String(await this.suggestedDeviceLabel() ?? "").trim();
    } catch (error) {
      this.logger.warn?.(`Usage sync device label suggestion failed: ${error.message}`);
      return "";
    }
  }

  #now() {
    return this.now();
  }

  async #usageSummary(client) {
    if (typeof client.summary === "function") return client.summary();
    return client.pull({ summaryOnly: true });
  }

  async #ensureRepairProjection() {
    if (typeof this.workLogUsageStore.ensureAccountUsageProjectionCurrent !== "function") {
      return {
        projected: false,
        projectionRequired: true,
        failed: true,
        reason: "projection-hook-unavailable",
      };
    }
    try {
      return await this.workLogUsageStore.ensureAccountUsageProjectionCurrent({
        required: true,
        reason: "sync-repair",
        projectRoot: this.projectRoot,
        projectionProjectRoots: this.projectionProjectRoots,
      });
    } catch (error) {
      return {
        projected: false,
        projectionRequired: true,
        failed: true,
        reason: String(error?.message ?? error),
      };
    }
  }
}

export { TIMER_NAME as USAGE_SYNC_AUTO_TIMER_NAME };
