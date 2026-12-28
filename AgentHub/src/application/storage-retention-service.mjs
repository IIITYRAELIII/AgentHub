import { createHash, randomUUID } from "node:crypto";
import { MAINTENANCE_OPERATION_KINDS } from "../domain/maintenance-operation.mjs";

export const STORAGE_RETENTION_VERSION = 1;
export const STORAGE_RETENTION_POLICY_VERSION = 4;
const KIND = MAINTENANCE_OPERATION_KINDS.STORAGE_RETENTION;
export const STORAGE_RETENTION_OPERATION_ID = `storage-retention:v${STORAGE_RETENTION_VERSION}`;
const SCOPE = Object.freeze({ streamId: "agent-hub-runtime", threadId: "storage-retention" });
const TIMER = "storage-retention";
const PRODUCTIVE_CONTINUE_MS = 1_000;
const TERMINAL = new Set(["succeeded", "failed"]);
const OUTCOMES = new Set(["removed", "already-removed", "retained", "unknown", "partial"]);
const METADATA_BYTES = 64 * 1024;
const productiveRuntimeBatch = result => result?.status === "partial" && (result.files > 0 || result.logicalBytes > 0);
// Keep room for the next bounded candidate cursor and the capped outcome summary.
const PROGRESS_BYTES = 8 * 1024;

function bounded(value, bytes = METADATA_BYTES) {
  const encoded = JSON.stringify(value);
  if (!encoded || Buffer.byteLength(encoded) > bytes) throw new Error("retention-binding-budget");
  return JSON.parse(encoded);
}

function reason(value) {
  return /^[a-z0-9-]{1,64}$/u.test(String(value ?? "")) ? value : "owner-unavailable";
}

function running(operation) {
  return operation.status === "reconciling" ? "reconciling" : "running";
}

function summary() {
  return { removed: 0, alreadyRemoved: 0, logicalBytes: 0, retained: 0, reasons: {} };
}

// The scheduler owns only cadence/cursors/intent. Each artifact owner supplies
// eligibility, its leases, fresh effect guards and authoritative reconciliation.
// No filesystem sweep or deletion authority lives in this service.
export class StorageRetentionService {
  #flight = null;
  #activity = null;
  #passTiming = null;
  #stopped = true;
  #closed = false;
  #last = { state: "not-run" };

  constructor({ store, owners, readContext, withLease, timers = null,
    isStopping = () => false, now = () => new Date(), clock = () => performance.now(),
    intervalMs = 6 * 60 * 60_000, budgetMs = 20_000, maxUnits = 3, logger = console, trace = null } = {}) {
    for (const name of ["get", "create", "transition", "activeFor", "settle", "runMaintenanceMutation"]) {
      if (typeof store?.[name] !== "function") throw new TypeError(`Retention store requires ${name}`);
    }
    if (!Array.isArray(owners) || owners.length > 16 || new Set(owners.map(o => o.id)).size !== owners.length
        || typeof readContext !== "function" || typeof withLease !== "function") throw new TypeError("Invalid retention owners/context/lease");
    for (const owner of owners) {
      if (!/^[a-z0-9-]{1,48}$/u.test(owner.id)
          || ["list", "preview", "prune", "reconcile"].some(name => typeof owner[name] !== "function")) {
        throw new TypeError("Retention owner must implement bounded discovery, preview, effect and reconciliation");
      }
    }
    Object.assign(this, { store, owners, readContext, withLease, timers, isStopping, now, clock, logger, trace });
    this.intervalMs = Math.max(60_000, Number(intervalMs) || 6 * 60 * 60_000);
    this.budgetMs = Math.min(20_000, Math.max(1, Number(budgetMs) || 20_000));
    this.maxUnits = Math.min(3, Math.max(1, Math.trunc(Number(maxUnits) || 3)));
  }

  status() {
    return { ...structuredClone(this.#last), owners: Object.fromEntries(this.owners
      .filter(owner => typeof owner.status === "function").map(owner => [owner.id, owner.status()])) };
  }

  scheduleInitial() {
    this.#stopped = false;
    this.#closed = false;
    this.#schedule(5_000);
  }

  #schedule(delay) {
    if (this.#stopped || (this.#closed || this.isStopping())) return;
    const scheduledAt = this.clock();
    this.timers?.schedule(TIMER, () => {
      const wake = { timerDelayMs: delay, timerWaitMs: Math.max(0, this.clock() - scheduledAt) };
      void (this.#flight ?? this.#startPass(null, wake)).catch(() => {
        this.#last = { state: "deferred", reason: "owner-unavailable", retry: true };
        this.logger.warn?.("Storage retention deferred; original owner intents are retained.");
      }).finally(() => {
        const pending = (this.#last.pending ?? 0) - (this.#last.retainedPending ?? 0) - (this.#last.sleepingBackups ?? 0);
        const idleDelay = this.#last.nextBackupAt
          ? Math.min(this.intervalMs, Math.max(0, this.#last.nextBackupAt - this.now().getTime())) : this.intervalMs;
        const runnable = this.#last.more && this.#last.reason !== "active-turns";
        this.#schedule(this.#last.backupProgress || this.#last.runtimeReleaseProgress ? PRODUCTIVE_CONTINUE_MS
          : runnable ? 10_000 : pending || this.#last.retry ? 60_000 : idleDelay);
      });
    }, delay);
  }

  stop() { this.#closed = true; this.#stopped = true; this.timers?.clear?.(TIMER); }
  async close() { this.stop(); await this.#flight; }

  restartActivity() {
    if (!this.#flight) return null;
    const { startedAt, ...activity } = this.#activity;
    return { ...activity, elapsedMs: Math.max(0, this.clock() - startedAt) };
  }

  async #during(phase, action, identity = {}) {
    const previous = this.#activity;
    this.#activity = { phase, ...identity, startedAt: this.clock() };
    try { return await action(); }
    finally {
      if (this.#passTiming && Object.hasOwn(this.#passTiming, phase)) {
        this.#passTiming[phase] += Math.max(0, this.clock() - this.#activity.startedAt);
      }
      this.#activity = previous;
    }
  }

  #startPass(approved = null, wake = {}) {
    if (this.#closed || this.isStopping()) {
      return Promise.resolve({ state: "deferred", reason: "runtime-not-ready-or-isolated", retry: true });
    }
    const startedAt = this.clock();
    this.#activity = { phase: "lease", startedAt };
    const phases = this.trace ? { list: 0, preview: 0, prune: 0, reconcile: 0, checkpoint: 0,
      sqliteQueueMs: 0, sqliteBusyMs: 0 } : null;
    this.#passTiming = phases;
    let leaseEnteredAt, leaseLeavingAt, outcome = "error";
    this.#flight = Promise.resolve().then(() => this.withLease(async lease => {
      leaseEnteredAt = this.clock();
      try { return await this.#during("pass", () => this.#run(lease, approved)); }
      finally {
        leaseLeavingAt = this.clock();
        this.#activity = { phase: "lease-release", startedAt: leaseLeavingAt };
      }
    })).then(result => {
      outcome = result.state;
      return result;
    }).finally(() => {
      this.#flight = null;
      this.#activity = null;
      this.#passTiming = null;
      if (!phases) return;
      const end = this.clock();
      try {
        this.trace.recordBestEffort({ commandId: STORAGE_RETENTION_OPERATION_ID, stage: "storage-retention-pass", transport: "server-runtime",
          outcome: outcome === "error" ? "failed" : "succeeded", observedAtMs: Date.now(),
          monotonicDurationMs: Math.max(0, end - startedAt), sqliteBusyWaitMs: phases.sqliteBusyMs,
          metadata: { ...wake, approved: Boolean(approved), state: outcome,
            activeTurnsDeferred: outcome === "deferred" && this.#last.reason === "active-turns",
            backupProgress: outcome !== "error" && this.#last.backupProgress === true,
            runtimeReleaseProgress: outcome !== "error" && this.#last.runtimeReleaseProgress === true,
            ...(leaseEnteredAt === undefined ? { leaseAdmissionFailed: true } : {
              leaseAdmissionMs: Math.max(0, leaseEnteredAt - startedAt),
              leaseReleaseMs: Math.max(0, end - leaseLeavingAt),
            }), listMs: phases.list, previewMs: phases.preview, pruneMs: phases.prune,
            reconcileMs: phases.reconcile, checkpointMs: phases.checkpoint, sqliteQueueMs: phases.sqliteQueueMs } })?.catch?.(() => {});
      } catch { /* Diagnostics do not own the original pass. */ }
    });
    return this.#flight;
  }

  runOnce() {
    return this.#flight ?? this.#startPass();
  }

  // An explicit operational consumer may confirm only exact owner previews.
  // This shares the scheduler's original intents/lease; it neither discovers
  // additional artifacts nor advances the background discovery cursor.
  runApproved(previews) {
    if (!Array.isArray(previews) || !previews.length || previews.length > this.maxUnits) {
      throw new TypeError("Approved retention requires a bounded nonempty preview list");
    }
    const approved = previews.map(value => bounded(value));
    const identities = new Set();
    for (const item of approved) {
      const key = `${item.ownerId}:${item.candidate?.id}`;
      if (!this.owners.some(owner => owner.id === item.ownerId)
          || typeof item.candidate?.id !== "string" || !item.candidate.id
          || typeof item.candidate.cursor !== "string" || !item.binding
          || identities.has(key)) throw new TypeError("Invalid approved retention binding");
      identities.add(key);
    }
    if (this.#flight) throw new Error("Retention owner is already running");
    return this.#startPass(approved);
  }

  // Retry only canonical SQL bookkeeping, never owner preview/effect/reconcile.
  // A contended create keeps its original identity throughout the bounded wait.
  #write(lease, operation, requestId) {
    return this.#during("checkpoint", () => this.store.runMaintenanceMutation(operation, {
      requestId, prepare: () => lease.assertOwned(), onTiming: this.#passTiming && (({ queueWaitMs, contentionWaitMs }) => {
      this.#passTiming.sqliteQueueMs += queueWaitMs;
      this.#passTiming.sqliteBusyMs += contentionWaitMs;
    }) }), { retentionOperationId: requestId });
  }

  #create(lease, input) {
    const original = { ...input, operationId: input.operationId ?? randomUUID() };
    return this.#write(lease, () => this.store.create(original), original.operationId);
  }

  async #update(operation, patch, lease) {
    const result = await this.#write(lease, () => this.store.transition(operation.operationId, patch,
      { expectedRevision: operation.revision }), operation.operationId);
    if (!result.applied) throw new Error("retention-owner-fenced");
    return result.operation;
  }

  async #unit(owner, candidate, context, lease, record = null, approvedBinding = null) {
    const scope = `${owner.id}:${createHash("sha256").update(candidate.id).digest("hex")}`;
    let child = record ? this.store.get(record.operationId) : this.store.activeFor({ kind: KIND, ...SCOPE, threadId: scope });
    if (record && !child) return { result: { status: "unknown", reason: "original-intent-unavailable" } };
    if (child) {
      if (child.metadata?.owner !== owner.id || child.metadata?.candidate?.id !== candidate.id
          || child.metadata?.version !== STORAGE_RETENTION_VERSION) throw new Error("retention-owner-binding");
      if (TERMINAL.has(child.status)) return { child, result: child.metadata.result ?? { status: "unknown" } };
      if (child.metadata.admitted) {
        if (approvedBinding && JSON.stringify(approvedBinding) !== JSON.stringify(child.metadata.binding)) {
          return { child, result: { status: "unknown", reason: "approved-original-binding-changed" } };
        }
        await lease.assertOwned();
        let result;
        try {
          result = await this.#during("reconcile", () => owner.reconcile({
            candidate: child.metadata.candidate, binding: child.metadata.binding, operationId: child.operationId, context, approved: Boolean(approvedBinding),
          }), { owner: owner.id, retentionOperationId: child.operationId });
        } catch { result = { status: "unknown", reason: "owner-outcome-unknown" }; }
        return { child, result: bounded(result) };
      }
      // This is an intake checkpoint, not deletion authority. Every owner's
      // prune still revalidates its exact binding under its own resource lease.
      if (child.metadata.previewCompleted === true && child.metadata.previewReleaseId === context.releaseId
          && JSON.stringify(candidate) === JSON.stringify(child.metadata.candidate)) {
        if (approvedBinding && JSON.stringify(approvedBinding) !== JSON.stringify(child.metadata.binding)) {
          return { child, result: { status: "unknown", reason: "approved-original-binding-changed" } };
        }
        return { child, prepared: { candidate: child.metadata.candidate, binding: child.metadata.binding, scope } };
      }
    }
    const preview = await this.#during("preview", () => owner.preview({ candidate, context, approved: Boolean(approvedBinding) }), { owner: owner.id });
    if (preview?.status !== "eligible") return { child, result: { status: "retained", reason: reason(preview?.reason) } };
    const binding = bounded(preview.binding);
    if (approvedBinding && JSON.stringify(approvedBinding) !== JSON.stringify(binding)) {
      return { child, result: { status: "retained", reason: "approved-preview-changed" } };
    }
    if (child && JSON.stringify(binding) !== JSON.stringify(child.metadata.binding)) {
      return { child, result: { status: "retained", reason: "preview-changed" } };
    }
    return { child, prepared: { candidate: bounded(candidate, 4096), binding, scope } };
  }

  async #run(lease, approved = null) {
    const started = this.clock();
    let used = 0;
    const productiveBackups = new Set();
    let runtimeReleaseProgress = false;
    const context = structuredClone(await this.#during("context", () => this.readContext()));
    const allowsActiveTurns = owner => !approved && owner.backgroundWhileBusy === true;
    const runtimeAvailable = current => current?.ready && !current.isolated && !current.cutoverBlocked
      && current.releaseId === context.releaseId
      && !(this.#closed || this.isStopping());
    const available = (current, owner) => runtimeAvailable(current) && (!current.busy || allowsActiveTurns(owner));
    if (!context?.ready || !context?.releaseId || context.isolated || (this.#closed || this.isStopping())) {
      return this.#last = { state: "deferred", reason: "runtime-not-ready-or-isolated", retry: Boolean(context?.releaseId && !context?.isolated) };
    }
    if (context.cutoverBlocked) {
      return this.#last = { state: "deferred", reason: "installer-cutover", retry: true };
    }
    if (context.busy && !this.owners.some(allowsActiveTurns)) {
      return this.#last = { state: "deferred", reason: "active-turns", retry: true };
    }
    await lease.assertOwned();
    let parent = this.store.get(STORAGE_RETENTION_OPERATION_ID) ?? await this.#create(lease, { operationId: STORAGE_RETENTION_OPERATION_ID, kind: KIND, ...SCOPE,
      metadata: { version: STORAGE_RETENTION_VERSION, ownerIds: this.owners.map(o => o.id),
        pending: [], retainedHistoricalPending: [], summary: summary() } });
    const ownerIds = this.owners.map(o => o.id);
    const approvedSubset = approved && Array.isArray(parent.metadata.ownerIds) && ownerIds.every(id => parent.metadata.ownerIds.includes(id));
    const ownerListChanged = !approvedSubset && JSON.stringify(parent.metadata.ownerIds) !== JSON.stringify(ownerIds);
    if (approvedSubset && JSON.stringify(parent.metadata.ownerIds.filter(id => ownerIds.includes(id))) !== JSON.stringify(ownerIds)) {
      return this.#last = { state: "deferred", reason: "retention-policy-incompatible" };
    }
    const oldOwners = ["native-merge-transport", "runtime-release", "release-generation-transport"];
    const installedOwners = ["runtime-update-backup", ...oldOwners.slice(0, 2)];
    const generationOwners = ["runtime-update-backup", ...oldOwners];
    const selectedOwners = [...generationOwners, "release-selected-repository"];
    const artifactOwners = [...selectedOwners, "task-git-artifact"];
    const prior = parent.metadata.ownerIds;
    const historicalUpgrade = JSON.stringify(prior) === JSON.stringify(["runtime-update-backup"])
      && JSON.stringify(ownerIds) === JSON.stringify(["runtime-update-backup", "native-merge-transport", "runtime-release"])
      || Array.isArray(prior) && prior.length >= 1 && prior.length <= 3
      && JSON.stringify(prior) === JSON.stringify(oldOwners.slice(0, prior.length))
      && (JSON.stringify(ownerIds) === JSON.stringify(oldOwners)
        || JSON.stringify(ownerIds) === JSON.stringify(generationOwners)
        || JSON.stringify(ownerIds) === JSON.stringify(selectedOwners)
        || JSON.stringify(ownerIds) === JSON.stringify(artifactOwners));
    const selectedAppend = JSON.stringify(prior) === JSON.stringify(["runtime-update-backup", "native-merge-transport", "runtime-release"])
      && JSON.stringify(ownerIds) === JSON.stringify(artifactOwners)
      || JSON.stringify(prior) === JSON.stringify(generationOwners)
      && (JSON.stringify(ownerIds) === JSON.stringify(selectedOwners)
        || JSON.stringify(ownerIds) === JSON.stringify(artifactOwners))
      || JSON.stringify(prior) === JSON.stringify(selectedOwners)
        && JSON.stringify(ownerIds) === JSON.stringify(artifactOwners);
    const knownUpgrade = historicalUpgrade || selectedAppend;
    // Retain historical v4 pending originals. A reduced installed owner set
    // can work against that canonical registry without rewriting its owners.
    // The full composition keeps its established migration paths.
    const historicalRegistry = parent.metadata.policyVersion === STORAGE_RETENTION_POLICY_VERSION
      && [generationOwners, selectedOwners, artifactOwners].some(ids => JSON.stringify(prior) === JSON.stringify(ids));
    const installedSubset = historicalRegistry && JSON.stringify(ownerIds) === JSON.stringify(installedOwners);
    if (TERMINAL.has(parent.status) || parent.metadata.version !== STORAGE_RETENTION_VERSION
        || ![undefined, 1, 2, 3, STORAGE_RETENTION_POLICY_VERSION].includes(parent.metadata.policyVersion)
        || (ownerListChanged && !knownUpgrade && !installedSubset)) {
      return this.#last = { state: "deferred", reason: "retention-policy-incompatible" };
    }
    let state = bounded(parent.metadata);
    if (knownUpgrade) {
      Object.assign(state, { ownerIds, ownerIndex: 0, cursor: null });
      delete state.discoveryAhead;
    }
    if (selectedAppend && !historicalUpgrade) {
      Object.assign(state, { ownerIndex: parent.metadata.ownerIndex, cursor: parent.metadata.cursor });
    }
    // Both entry points must classify the old IDs before admitting any fresh intent.
    if (historicalRegistry && state.retainedHistoricalPending === undefined) {
      state.retainedHistoricalPending = state.pending.map(record => record.operationId);
    }
    const retained = new Set(state.retainedHistoricalPending ?? []);
    const passTime = this.now().getTime();
    const sleeping = record => record.owner === "runtime-update-backup" && record.retryAfter > passTime;
    const canContinue = record => !sleeping(record) && !retained.has(record.operationId) && (!installedSubset || ownerIds.includes(record.owner));
    state.policyVersion = STORAGE_RETENTION_POLICY_VERSION;
    const cycle = `${context.releaseId}:${Math.floor(this.now().getTime() / this.intervalMs)}`;
    if (!approved && state.cycle !== cycle) {
      Object.assign(state, { cycle, ownerIndex: 0, cursor: null, summary: summary() });
      delete state.discoveryAhead;
    }
    const save = async () => {
      await lease.assertOwned();
      parent = await this.#update(parent, { status: running(parent), phase: "background", metadata: bounded(state) }, lease);
    };
    const account = result => {
      if (result.status === "removed") {
        state.summary.removed += 1;
        state.summary.logicalBytes += Math.max(0, Number(result.logicalBytes) || 0);
      } else if (result.status === "partial") {
        state.summary.partialBatches = (state.summary.partialBatches ?? 0) + 1;
        state.summary.logicalBytes += Math.max(0, Number(result.logicalBytes) || 0);
      } else if (result.status === "already-removed") {
        state.summary.alreadyRemoved += 1;
      } else if (result.status === "retained") {
        state.summary.retained += 1;
        const proposed = reason(result.reason);
        const key = Object.hasOwn(state.summary.reasons, proposed) || Object.keys(state.summary.reasons).length < 32
          ? proposed : "other-owner-reasons";
        state.summary.reasons[key] = (state.summary.reasons[key] ?? 0) + 1;
      }
    };
    const attemptedBatches = new Set();
    const settle = async (owner, candidate, record = null, approvedBinding = null) => {
      const key = owner.limitToOneBatchPerPass?.(candidate) ? JSON.stringify([owner.id, candidate.id]) : null;
      if (key !== null && attemptedBatches.has(key)) return true;
      used += 1;
      const fresh = await this.#during("context", () => this.readContext(), { owner: owner.id });
      if (!available(fresh, owner)) return false;
      if (!approved && state.pending.some(p => (retained.has(p.operationId) || sleeping(p)) && p.owner === owner.id && p.candidate.id === candidate.id)) {
        return true;
      }
      if (key !== null) attemptedBatches.add(key);
      let step = await this.#unit(owner, candidate, fresh, lease, record, approvedBinding);
      if (step.prepared) {
        const admission = await this.#during("context", () => this.readContext(), { owner: owner.id });
        if (!available(admission, owner)) return false;
        const operationId = step.child?.operationId ?? randomUUID();
        const linked = state.pending.some(p => p.operationId === operationId);
        const pending = { operationId, owner: owner.id, candidate: step.prepared.candidate };
        if (!linked) {
          // Unresolved effects still rotate under their original IDs. They use
          // journal space, while this pass's effect count is bounded separately.
          const next = { ...state, cursor: null, summary: null, pending: [...state.pending, pending] };
          if (Buffer.byteLength(JSON.stringify(next)) > METADATA_BYTES - PROGRESS_BYTES) {
            account({ status: "retained", reason: "pending-owner-budget" });
            await save();
            return false; // Retry this candidate after reconciliation frees space.
          }
        }
        let child = step.child ?? await this.#create(lease, { kind: KIND, ...SCOPE, operationId, threadId: step.prepared.scope,
          metadata: { version: STORAGE_RETENTION_VERSION, owner: owner.id, ...step.prepared, admitted: false,
            previewCompleted: true, previewReleaseId: context.releaseId } });
        if (!child.metadata.previewCompleted || child.metadata.previewReleaseId !== context.releaseId) {
          child = await this.#update(child, { status: running(child), phase: "previewed",
            metadata: { previewCompleted: true, previewReleaseId: context.releaseId } }, lease);
        }
        if (!linked) {
          state.pending.push(pending);
          await save(); // The discoverable original intent precedes every effect.
        }
        // Persist completed work even when preview consumed this pass. No new
        // artifact effect is admitted after the existing cooperative budget.
        if (this.clock() - started >= this.budgetMs) return false;
        await lease.assertOwned();
        child = await this.#update(child, { status: running(child), phase: "pruning", metadata: { admitted: true } }, lease);
        const effectContext = await this.#during("context", () => this.readContext(),
          { owner: owner.id, retentionOperationId: child.operationId });
        if (!available(effectContext, owner)) return false;
        await lease.assertOwned();
        try {
          const result = await this.#during("prune", () => owner.prune({
            candidate: child.metadata.candidate, binding: child.metadata.binding,
            operationId: child.operationId, context: admission, approved: Boolean(approved),
          }), { owner: owner.id, retentionOperationId: child.operationId });
          step = { child, result: bounded(result) };
        } catch {
          step = { child, result: { status: "unknown", reason: "owner-outcome-unknown" } };
        }
      }
      const result = OUTCOMES.has(step.result?.status) ? step.result : { status: "unknown", reason: "owner-outcome-unknown" };
      if (step.child) {
        await lease.assertOwned();
        // An owner persists per-entry progress on this SAME child before effects.
        // Refresh its CAS only after checking the immutable admission binding.
        const latest = this.store.get(step.child.operationId);
        if (!latest || TERMINAL.has(latest.status) || latest.metadata.owner !== step.child.metadata.owner
          || latest.metadata.version !== step.child.metadata.version
          || latest.metadata.admitted !== step.child.metadata.admitted
          || JSON.stringify(latest.metadata.candidate) !== JSON.stringify(step.child.metadata.candidate)
          || JSON.stringify(latest.metadata.binding) !== JSON.stringify(step.child.metadata.binding)) {
          throw new Error("retention-owner-fenced");
        }
        step.child = latest;
        if (result.status === "unknown" || result.status === "partial") {
          if (!TERMINAL.has(step.child.status)) await this.#update(step.child, { status: "reconciling",
            phase: result.status === "partial" ? "partial" : "reconciling", outcome: "unknown", metadata: { lastObservation: bounded(result) } }, lease);
        } else {
          await this.#write(lease, () => this.store.settle(step.child.operationId,
            { succeeded: true, phase: result.status, metadata: { result } }), step.child.operationId);
          state.pending = state.pending.filter(p => p.operationId !== step.child.operationId);
          if (retained.delete(step.child.operationId)) state.retainedHistoricalPending = [...retained];
        }
      }
      account(result);
      if (step.child && owner.id === "runtime-update-backup") {
        const original = state.pending.find(p => p.operationId === step.child.operationId);
        if (original) {
          // A failed observation or checkpoint can still confirm absence on the next pass.
          const entryRemains = result.reason === "backup-delete-unconfirmed"
            && (result.observation === "entry-present" || result.observation === "entry-changed");
          if (result.status === "unknown" && (result.reason === "backup-retirement-no-longer-eligible" || entryRemains)) {
            original.retryAfter = this.now().getTime() + this.intervalMs;
          } else delete original.retryAfter;
        }
      }
      if (step.child && !approved && owner.id === "runtime-update-backup") {
        const { operationId } = step.child;
        if (result.status === "partial" && result.logicalBytes > 0) productiveBackups.add(operationId);
        else productiveBackups.delete(operationId);
      }
      if (step.child && !approved && owner.id === "runtime-release") {
        const partial = productiveRuntimeBatch(result);
        runtimeReleaseProgress = partial || (result.status === "removed" && state.runtimeReleaseContinuation === step.child.operationId);
        if (partial) state.runtimeReleaseContinuation = step.child.operationId;
        // The metadata CAS merges keys. Persist a cleared priority explicitly.
        else if (state.runtimeReleaseContinuation === step.child.operationId) state.runtimeReleaseContinuation = null;
      }
      return true;
    };
    const deferForActiveTurns = () => this.#last = {
      state: "deferred", reason: "active-turns", retry: true, more: true, backupProgress: productiveBackups.size > 0, runtimeReleaseProgress,
      pending: state.pending.length, retainedPending: retained.size, ...state.summary,
    };
    const runnable = approved ? [] : state.pending.filter(record => canContinue(record)
      && this.owners.some(owner => owner.id === record.owner && (!context.busy || allowsActiveTurns(owner))));
    const runtimePending = runnable.filter(record => record.owner === "runtime-release");
    const hasProductiveBatch = record => {
      const child = this.store.get(record.operationId);
      return child?.phase === "partial" && productiveRuntimeBatch(child.metadata.lastObservation);
    };
    const focused = runtimePending.find(record => record.operationId === state.runtimeReleaseContinuation && hasProductiveBatch(record))
      ?? runtimePending.find(hasProductiveBatch);
    if (focused) state.runtimeReleaseContinuation = focused.operationId;
    else if (!approved && state.runtimeReleaseContinuation != null) state.runtimeReleaseContinuation = null;
    const otherPending = focused && runnable.find(record => record.owner !== "runtime-release");
    const nextPending = focused
      ? [focused, otherPending].filter(Boolean).sort((a, b) => runnable.indexOf(a) - runnable.indexOf(b))
      : runnable.slice(0, 1);
    const discoveryOwner = this.owners[state.ownerIndex];
    if (!approved && context.busy && !nextPending.length && discoveryOwner
        && !this.owners.slice(state.ownerIndex).some(owner =>
          allowsActiveTurns(owner) && !state.discoveryAhead?.[owner.id]?.done)) {
      return deferForActiveTurns();
    }
    await save();
    if (approved) {
      for (const item of approved) {
        if (this.clock() - started >= this.budgetMs || (this.#closed || this.isStopping())) break;
        const owner = this.owners.find(candidate => candidate.id === item.ownerId);
        if (!await settle(owner, item.candidate, null, item.binding)) break;
        await save();
      }
      return this.#last = { state: "idle", approved: true, processed: used,
        pending: state.pending.length, ...state.summary };
    }
    // Keep a productive runtime package on its original until it completes or
    // stalls. Another owner still gets its ordinary pending slot in queue order.
    for (const record of nextPending) {
      if (used >= this.maxUnits || this.clock() - started >= this.budgetMs || this.#closed || this.isStopping()) break;
      state.pending.splice(state.pending.indexOf(record), 1);
      state.pending.push(record);
      const owner = this.owners.find(o => o.id === record.owner);
      if (!owner) throw new Error("retention-owner-missing");
      if (owner.reconcileInBackground !== false
          && !await settle(owner, record.candidate, record)) return this.#last = { state: "deferred", more: true };
      await save();
    }
    let deferred = false, retry = false, blockedByActiveTurns = false;
    let index = state.ownerIndex;
    while (index < this.owners.length && used < this.maxUnits
        && this.clock() - started < this.budgetMs && !(this.#closed || this.isStopping())) {
      const owner = this.owners[index];
      if (owner.id === "runtime-release" && (focused || runtimeReleaseProgress)) {
        index += 1;
        continue;
      }
      const atFront = index === state.ownerIndex;
      const ahead = state.discoveryAhead?.[owner.id];
      if (ahead?.done) {
        if (atFront) {
          state.ownerIndex += 1;
          state.cursor = null;
          delete state.discoveryAhead[owner.id];
          retry ||= ahead.retry === true;
          await save();
        }
        index += 1;
        continue;
      }
      const discovery = await this.#during("context", () => this.readContext(), { owner: owner.id });
      if (!runtimeAvailable(discovery)) break;
      if (discovery.busy && !allowsActiveTurns(owner)) {
        blockedByActiveTurns = true;
        index += 1;
        continue;
      }
      // Checkpoint work ahead of a busy owner without moving the durable
      // front cursor. Its owner's scan can resume after the turn or a restart.
      let cursor = ahead?.cursor ?? (atFront ? state.cursor : null);
      if (atFront && ahead) {
        state.cursor = cursor;
        delete state.discoveryAhead[owner.id];
        retry ||= ahead.retry === true;
      }
      const checkpoint = async (done, retryPage) => {
        if (atFront) {
          state.cursor = done ? null : cursor;
          if (done) state.ownerIndex += 1;
        } else {
          state.discoveryAhead ??= {};
          const wasRetrying = state.discoveryAhead[owner.id]?.retry === true;
          state.discoveryAhead[owner.id] = { cursor, done, retry: wasRetrying || retryPage === true };
        }
        await save();
      };
      const page = await this.#during("list", () => owner.list({
        after: cursor, limit: this.maxUnits - used, context: discovery,
      }),
        { owner: owner.id });
      if (atFront) retry ||= page.retry === true;
      if (!Array.isArray(page?.items) || page.items.length > this.maxUnits - used || typeof page.done !== "boolean") throw new Error("retention-discovery-budget");
      if (!page.items.length && !page.done) throw new Error("retention-discovery-no-progress");
      for (const candidate of page.items) {
        if (typeof candidate?.id !== "string" || !candidate.id || typeof candidate.cursor !== "string"
            || candidate.cursor === cursor) throw new Error("retention-candidate-identity");
        if (!await settle(owner, bounded(candidate, 4096))) { deferred = true; break; }
        cursor = candidate.cursor;
        await checkpoint(false, page.retry);
        if (owner.id === "runtime-release" && runtimeReleaseProgress
            || used >= this.maxUnits || this.clock() - started >= this.budgetMs || (this.#closed || this.isStopping())) break;
      }
      if (page.done && (!page.items.length || cursor === page.items.at(-1).cursor)) {
        await checkpoint(true, page.retry);
        index += 1;
      } else if ((this.#closed || this.isStopping()) || deferred) break;
      else if (owner.id === "runtime-release" && runtimeReleaseProgress) index += 1;
    }
    if (blockedByActiveTurns && index >= this.owners.length) return deferForActiveTurns();
    const more = state.ownerIndex < this.owners.length;
    if (retry && !more) { state.ownerIndex = 0; state.cursor = null; await save(); }
    const sleepingBackups = state.pending.filter(p => !retained.has(p.operationId) && sleeping(p));
    this.#last = { state: "idle", policyVersion: STORAGE_RETENTION_POLICY_VERSION, cycle,
      ...(sleepingBackups.length ? { sleepingBackups: sleepingBackups.length,
        nextBackupAt: Math.min(...sleepingBackups.map(p => p.retryAfter)) } : {}),
      more, retry, backupProgress: productiveBackups.size > 0, runtimeReleaseProgress,
      pending: state.pending.length, retainedPending: retained.size, ...state.summary };
    return this.status();
  }
}
