import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, readdir, realpath, statfs } from "node:fs/promises";
import path from "node:path";
import { runtimeLayout, runtimeReleaseDirectory } from "./runtime-layout.mjs";
import { captureRuntimeReleaseBinding, readRuntimeManifest, readRuntimePointer, sameRuntimeBinding,
  withRuntimeInstallationLease, writeRuntimePointer } from "./runtime-installation-custody.mjs";
import { MAX_RETIRED_RUNTIMES, runtimeRetirementCandidates } from "./runtime-release-retention-policy.mjs";
import { retireSealedRuntimeRelease } from "./sealed-runtime-release.mjs";
import { verifyRuntimeGeneratedCache } from "./runtime-generated-cache.mjs";
import { MAINTENANCE_OPERATION_KINDS } from "../../domain/maintenance-operation.mjs";
import { withInterprocessLocks } from "../process/interprocess-lock.mjs";
import { contourOperationLockTarget, readContourRetirementCustody, runtimeRootIdentity } from "./test-contour-runtime-custody.mjs";

const key = binding => createHash("sha256").update(JSON.stringify({ releaseId: binding.releaseId,
  manifestSha256: binding.manifestSha256, root: binding.root })).digest("hex");
const absent = error => error?.code === "ENOENT";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const pointerHash = value => createHash("sha256").update(`${JSON.stringify(value, null, 2)}\n`).digest("hex");
const DISPOSITION = "test-contour-legacy-runtime-retirement-v1";
const inside = (root, child) => {
  const normalize = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  const relative = path.relative(normalize(root), normalize(child));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
};

// The installation pointer owns retirement custody; the maintenance store owns
// each original effect. Neither discovery nor directory age adopts old bodies.
export class RuntimeReleaseRetention {
  #foreground = new AsyncLocalStorage();
  id = "runtime-release";

  constructor({ runtimeRoot, pythonExe = "", store = null, testContour = false, isStopping = () => false, retire = retireSealedRuntimeRelease } = {}) {
    if (!runtimeRoot) throw new TypeError("Runtime root required");
    Object.assign(this, { runtimeRoot, pythonExe, store, testContour, isStopping, retire });
  }

  #withLease(callback) {
    const held = this.#foreground.getStore();
    if (held) {
      if (!held.accepting || held.root !== path.resolve(this.runtimeRoot)) return Promise.reject(new Error("runtime-retirement-series-closed-or-changed"));
      const work = held.tail.then(async () => {
        if (!held.accepting || held.failure) throw held.failure ?? new Error("runtime-retirement-series-closed-before-admission");
        await held.lease.assertOwned();
        return callback(held.lease);
      });
      held.pending.add(work);
      held.tail = work.then(() => {}, error => { held.failure ??= error; });
      work.then(() => held.pending.delete(work), () => held.pending.delete(work));
      return work;
    }
    if (!this.testContour) return withRuntimeInstallationLease(this.runtimeRoot, callback);
    return runtimeRootIdentity(this.runtimeRoot).then(() => withInterprocessLocks([contourOperationLockTarget(this.runtimeRoot)], contourLease =>
      withRuntimeInstallationLease(this.runtimeRoot, installLease => callback({ assertOwned: async () => {
        await contourLease.assertOwned(); await installLease.assertOwned();
      } }))));
  }

  withLegacyRetirementSeries(operation) {
    if (!this.testContour || !this.store || typeof operation !== "function" || this.#foreground.getStore()) {
      return Promise.reject(new Error("One owned contour retirement series required"));
    }
    return this.#withLease(async lease => {
      const state = { root: path.resolve(this.runtimeRoot), lease, accepting: true, pending: new Set(), tail: Promise.resolve(), failure: null };
      let result, error;
      try { result = await this.#foreground.run(state, operation); }
      catch (failure) { error = failure; }
      finally { state.accepting = false; await Promise.allSettled([...state.pending]); }
      if (error || state.failure) throw error ?? state.failure;
      return result;
    });
  }

  async #legacyPlan({ operationId, releaseIds, context, retiredAt = new Date().toISOString(), expectedBindings = null }) {
    if (!this.testContour || !this.store || this.isStopping() || typeof operationId !== "string" || !operationId.trim() || operationId.trim() !== operationId
        || !context?.ready
        || !Array.isArray(releaseIds) || !releaseIds.length || releaseIds.length > MAX_RETIRED_RUNTIMES
        || releaseIds.some(id => typeof id !== "string" || !/^[A-Za-z0-9._-]{1,160}$/u.test(id) || [".", ".."].includes(id))
        || new Set(releaseIds.map(id => process.platform === "win32" ? id.toLowerCase() : id)).size !== releaseIds.length
        || !Number.isFinite(Date.parse(retiredAt))) throw new Error("Exact contour maintenance disposition required");
    const custody = await readContourRetirementCustody(this.runtimeRoot);
    const pointer = custody.pointer;
    if (context.releaseId && context.releaseId !== pointer.current) throw new Error("contour-context-changed");
    if (pointer.runtimeRetention !== undefined && runtimeRetirementCandidates({ pointer }).reason) throw new Error("Unknown runtime custody retained");
    const retired = pointer.runtimeRetention?.retired ?? [];
    if (retired.length + releaseIds.length > MAX_RETIRED_RUNTIMES) throw new Error("runtime-retirement-queue-full");
    const bindings = [];
    for (const id of releaseIds) {
      if (custody.pinned.includes(id) || retired.some(item => item.releaseId === id)) throw new Error("runtime-legacy-release-pinned");
      // runtimeReleaseDirectory validates the literal ID before filesystem I/O.
      const root = runtimeReleaseDirectory(this.runtimeRoot, id);
      const binding = await captureRuntimeReleaseBinding(root, id);
      if (expectedBindings && !sameRuntimeBinding(binding, expectedBindings[bindings.length])) throw new Error("runtime-original-root-changed");
      bindings.push(binding);
    }
    const pin = await this.#pins(releaseIds.map(id => runtimeReleaseDirectory(this.runtimeRoot, id)), pointer, context.releaseId);
    if (pin) throw new Error(pin);
    const protectedBindings = [];
    for (const id of [pointer.current, pointer.previous].filter(Boolean)) {
      const binding = await captureRuntimeReleaseBinding(runtimeReleaseDirectory(this.runtimeRoot, id), id);
      const known = [pointer.runtimeRetention?.current, pointer.runtimeRetention?.previous].find(item => item?.releaseId === id);
      if (known && !sameRuntimeBinding(known, binding)) throw new Error("runtime-protected-binding-changed");
      protectedBindings.push(binding);
    }
    return { version: 1, kind: DISPOSITION, operationId, runtimeRoot: path.resolve(this.runtimeRoot),
      root: custody.identity, metadataPins: custody.metadataPins, canonicalContourOriginal: custody.original,
      pointer, protectedBindings, bindings, retiredAt };
  }

  previewLegacyRetirement(input) {
    return this.#withLease(async lease => {
      const plan = await this.#legacyPlan(input);
      await lease.assertOwned();
      return { plan, planHash: digest(plan) };
    });
  }

  #disposition(original, planHash) {
    if (!original || original.kind !== MAINTENANCE_OPERATION_KINDS.STORAGE_RETENTION
        || original.metadata?.action !== DISPOSITION || original.metadata?.planHash !== planHash
        || digest(original.metadata.plan) !== planHash || original.operationId !== original.metadata.plan.operationId
        || original.metadata.plan.version !== 1 || original.metadata.plan.kind !== DISPOSITION
        || original.metadata.plan.runtimeRoot !== path.resolve(this.runtimeRoot)
        || original.streamId !== "agent-hub-runtime"
        || original.threadId !== `runtime-legacy:${digest({ root: original.metadata.plan.root, runtimeRoot: path.resolve(this.runtimeRoot) })}`) {
      throw new Error("runtime-disposition-original-changed");
    }
    return original;
  }

  admitLegacyRetirement({ plan, planHash, context }) {
    return this.#withLease(async lease => {
      if (!this.testContour || !this.store) throw new Error("Exact contour maintenance disposition required");
      if (digest(plan) !== planHash) throw new Error("runtime-disposition-plan-changed");
      const existing = this.store?.get(plan.operationId);
      if (existing) {
        this.#disposition(existing, planHash);
        if (existing.status === "succeeded") return existing;
        throw new Error("runtime-disposition-UNKNOWN-use-same-original-readback");
      }
      const fresh = await this.#legacyPlan({ operationId: plan.operationId,
        releaseIds: plan.bindings.map(binding => binding.releaseId), retiredAt: plan.retiredAt, expectedBindings: plan.bindings, context });
      if (digest(fresh) !== planHash) throw new Error("runtime-disposition-context-changed");
      const scope = { kind: MAINTENANCE_OPERATION_KINDS.STORAGE_RETENTION, streamId: "agent-hub-runtime",
        threadId: `runtime-legacy:${digest({ root: fresh.root, runtimeRoot: fresh.runtimeRoot })}` };
      if (this.store.activeFor(scope)) throw new Error("runtime-disposition-original-pending");
      const pointer = structuredClone(fresh.pointer);
      pointer.runtimeRetention = { ...(pointer.runtimeRetention ?? {}), version: 1,
        current: pointer.runtimeRetention?.current ?? fresh.protectedBindings.find(item => item.releaseId === pointer.current) ?? null,
        previous: pointer.runtimeRetention?.previous ?? fresh.protectedBindings.find(item => item.releaseId === pointer.previous) ?? null,
        retired: [...(pointer.runtimeRetention?.retired ?? []), ...fresh.bindings.map(binding => ({ ...binding,
          retiredAt: fresh.retiredAt, dispositionOperationId: fresh.operationId }))] };
      await lease.assertOwned();
      let original = this.store.create({ ...scope, operationId: plan.operationId, status: "running", phase: "runtime-custody-intent",
        metadata: { action: DISPOSITION, planHash, plan: fresh, afterPointerSha256: pointerHash(pointer) } });
      this.#disposition(original, planHash);
      if (original.metadata.afterPointerSha256 !== pointerHash(pointer)) throw new Error("runtime-disposition-original-changed");
      try {
        await lease.assertOwned();
        await writeRuntimePointer(this.runtimeRoot, pointer); // Durable new original BEFORE custody mutation, no native deletion.
        original = this.store.transition(original.operationId, { status: "succeeded", phase: "runtime-custody-recorded", outcome: "succeeded" },
          { expectedRevision: original.revision });
        if (!original.applied) throw new Error("runtime-disposition-terminal-fenced");
        return original.operation;
      } catch (error) {
        try {
          const current = this.store.get(plan.operationId);
          if (current?.operationId === plan.operationId && !["succeeded", "failed"].includes(current.status)) {
            this.store.transition(plan.operationId, { status: "reconciling", phase: "runtime-custody-unknown", outcome: "unknown" },
              { expectedRevision: current.revision });
          }
        } catch { /* Preserve the original effect error and its durable intent. */ }
        throw error;
      }
    });
  }

  reconcileLegacyRetirement({ operationId, planHash }) {
    return this.#withLease(async lease => {
      if (!this.testContour || !this.store) throw new Error("Exact contour maintenance disposition required");
      const original = this.#disposition(this.store?.get(operationId), planHash);
      if (["succeeded", "failed"].includes(original.status)) return original;
      const custody = await readContourRetirementCustody(this.runtimeRoot);
      if (digest(custody.identity) !== digest(original.metadata.plan.root)
          || custody.metadataPins["current.json"] !== original.metadata.afterPointerSha256
          || Object.entries(custody.metadataPins).some(([name, hash]) => name !== "current.json"
            && hash !== original.metadata.plan.metadataPins[name])) return original;
      // Positive exact after-write readback only. A before pointer, another
      // activation or absence cannot authorize replay of an uncertain write.
      for (const binding of [...original.metadata.plan.bindings, ...original.metadata.plan.protectedBindings]) {
        if (!sameRuntimeBinding(binding, await captureRuntimeReleaseBinding(runtimeReleaseDirectory(this.runtimeRoot, binding.releaseId), binding.releaseId))) {
          throw new Error("runtime-disposition-binding-changed");
        }
      }
      await lease.assertOwned();
      const result = this.store.transition(operationId, { status: "succeeded", phase: "runtime-custody-recorded", outcome: "succeeded" },
        { expectedRevision: original.revision });
      if (!result.applied) throw new Error("runtime-disposition-terminal-fenced");
      return result.operation;
    });
  }

  async #legacyRecoveryPlan({ dispositionOperationId, operationId, context }) {
    if (!this.testContour || !this.store || this.isStopping()) throw new Error("Exact contour recovery required");
    const disposition = this.store.get(dispositionOperationId);
    this.#disposition(disposition, disposition?.metadata?.planHash);
    if (disposition.status !== "succeeded" || disposition.phase !== "runtime-custody-recorded"
        || disposition.outcome !== "succeeded") throw new Error("runtime-disposition-not-confirmed");
    const original = this.store.get(operationId), metadata = original?.metadata;
    const binding = disposition.metadata.plan.bindings.find(item => sameRuntimeBinding(item, metadata?.binding));
    const candidate = binding && { id: key(binding), cursor: key(binding), releaseId: binding.releaseId };
    if (!binding || original.operationId !== operationId || original.kind !== MAINTENANCE_OPERATION_KINDS.STORAGE_RETENTION
        || original.streamId !== "agent-hub-runtime"
        || original.threadId !== `contour-runtime-package:${digest({ root: disposition.metadata.plan.root, candidate })}`
        || metadata.action !== "contour-runtime-package-v1" || metadata.owner !== this.id || metadata.version !== 1
        || metadata.admitted !== true || metadata.dispositionOperationId !== dispositionOperationId
        || digest(metadata.candidate) !== digest(candidate) || original.status !== "reconciling" || original.outcome !== "unknown"
        || original.phase !== "partial" || metadata.lastObservation?.status !== "partial"
        || !Number.isSafeInteger(metadata.lastObservation.files) || metadata.lastObservation.files <= 0
        || metadata.custodyRecovery) throw new Error("runtime-partial-original-unproven");
    const custody = await this.#legacyPlan({ operationId, releaseIds: [binding.releaseId], context,
      retiredAt: disposition.metadata.plan.retiredAt, expectedBindings: [binding] });
    if (digest(custody.root) !== digest(disposition.metadata.plan.root)) throw new Error("runtime-recovery-root-changed");
    return { version: 1, kind: "test-contour-partial-custody-recovery-v1", operationId, dispositionOperationId,
      originalRevision: original.revision, originalSha256: digest(original),
      dispositionSha256: digest(disposition), custody };
  }

  previewLegacyPackageRecovery(input) {
    return this.#withLease(async lease => {
      const plan = await this.#legacyRecoveryPlan(input);
      await lease.assertOwned();
      return { plan, planHash: digest(plan) };
    });
  }

  // A later legacy activation may drop the pointer's pruning entry. Preserve
  // its SAME positively partial child, and journal the exact custody repair on
  // that child before writing a fresh pointer. This method deletes no package.
  recoverLegacyPackageCustody({ plan, planHash, context }) {
    return this.#withLease(async lease => {
      if (!this.testContour || !this.store || this.isStopping() || plan?.version !== 1
          || plan.kind !== "test-contour-partial-custody-recovery-v1" || digest(plan) !== planHash
          || plan.custody?.runtimeRoot !== path.resolve(this.runtimeRoot)
          || plan.custody.operationId !== plan.operationId || plan.custody.bindings?.length !== 1) {
        throw new Error("Exact contour recovery required");
      }
      let original = this.store.get(plan.operationId), recovery = original?.metadata?.custodyRecovery;
      if (!recovery) {
        const fresh = await this.#legacyRecoveryPlan({ dispositionOperationId: plan.dispositionOperationId,
          operationId: plan.operationId, context });
        if (digest(fresh) !== planHash) throw new Error("runtime-recovery-context-changed");
        const pointer = structuredClone(fresh.custody.pointer), binding = fresh.custody.bindings[0];
        pointer.runtimeRetention = { ...(pointer.runtimeRetention ?? {}), version: 1,
          current: pointer.runtimeRetention?.current ?? fresh.custody.protectedBindings.find(item => item.releaseId === pointer.current) ?? null,
          previous: pointer.runtimeRetention?.previous ?? fresh.custody.protectedBindings.find(item => item.releaseId === pointer.previous) ?? null,
          retired: [...(pointer.runtimeRetention?.retired ?? []), { ...binding, retiredAt: fresh.custody.retiredAt,
            dispositionOperationId: plan.dispositionOperationId, operationId: plan.operationId, phase: "pruning" }] };
        recovery = { plan, planHash, afterPointerSha256: pointerHash(pointer), observed: false };
        await lease.assertOwned();
        const intent = this.store.transition(plan.operationId, { status: "reconciling", phase: "custody-recovery-intent",
          outcome: "unknown", metadata: { custodyRecovery: recovery } }, { expectedRevision: original.revision });
        if (!intent.applied) throw new Error("runtime-recovery-intent-fenced");
        original = intent.operation;
        await lease.assertOwned();
        await writeRuntimePointer(this.runtimeRoot, pointer);
      } else {
        const binding = plan.custody.bindings[0], metadata = original.metadata;
        const candidate = { id: key(binding), cursor: key(binding), releaseId: binding.releaseId };
        const disposition = this.store.get(plan.dispositionOperationId);
        this.#disposition(disposition, disposition?.metadata?.planHash);
        if (original.operationId !== plan.operationId || original.kind !== MAINTENANCE_OPERATION_KINDS.STORAGE_RETENTION
            || original.streamId !== "agent-hub-runtime"
            || original.threadId !== `contour-runtime-package:${digest({ root: plan.custody.root, candidate })}`
            || metadata.action !== "contour-runtime-package-v1" || metadata.owner !== this.id || metadata.version !== 1
            || metadata.admitted !== true || metadata.dispositionOperationId !== plan.dispositionOperationId
            || digest(metadata.candidate) !== digest(candidate) || !sameRuntimeBinding(metadata.binding, binding)
            || digest(disposition) !== plan.dispositionSha256
            || recovery.planHash !== planHash || digest(recovery.plan) !== planHash) {
          throw new Error("runtime-recovery-original-changed");
        }
        if (recovery.observed) return original;
      }
      // Lost intake/write/settlement replies authorize only positive readback.
      // A different or before pointer stays UNKNOWN without another write.
      const custody = await readContourRetirementCustody(this.runtimeRoot);
      if (custody.metadataPins["current.json"] !== recovery.afterPointerSha256
          || digest(custody.identity) !== digest(plan.custody.root)
          || Object.entries(plan.custody.metadataPins).some(([name, value]) => name !== "current.json"
            && custody.metadataPins[name] !== value)) throw new Error("runtime-recovery-write-UNKNOWN");
      for (const binding of [...plan.custody.bindings, ...plan.custody.protectedBindings]) {
        const current = await captureRuntimeReleaseBinding(runtimeReleaseDirectory(this.runtimeRoot, binding.releaseId), binding.releaseId);
        if (!sameRuntimeBinding(binding, current)) throw new Error("runtime-recovery-binding-changed");
      }
      await lease.assertOwned();
      const settled = this.store.transition(plan.operationId, { status: "reconciling", phase: "partial", outcome: "unknown",
        metadata: { custodyRecovery: { ...recovery, observed: true } } }, { expectedRevision: original.revision });
      if (!settled.applied) throw new Error("runtime-recovery-observation-fenced");
      return settled.operation;
    });
  }

  // Explicit maintenance uses this owner's existing native effect. It never
  // schedules an isolated contour through the production background registry.
  retireLegacyPackage({ dispositionOperationId, releaseId, operationId, context, reconcile = false }) {
    return this.#withLease(async lease => {
      if (!this.testContour || !this.store || !context?.ready || typeof operationId !== "string" || !operationId.trim()
          || operationId.trim() !== operationId || operationId === dispositionOperationId) throw new Error("Exact contour artifact original required");
      const disposition = this.store.get(dispositionOperationId);
      this.#disposition(disposition, disposition?.metadata?.planHash);
      if (disposition.operationId !== dispositionOperationId || disposition.status !== "succeeded"
          || disposition.phase !== "runtime-custody-recorded") throw new Error("runtime-disposition-not-confirmed");
      const custody = await readContourRetirementCustody(this.runtimeRoot);
      if (digest(custody.identity) !== digest(disposition.metadata.plan.root)
          || context.releaseId !== custody.pointer.current) throw new Error("runtime-disposition-context-changed");
      const binding = disposition.metadata.plan.bindings.find(item => item.releaseId === releaseId);
      if (!binding) throw new Error("runtime-package-outside-disposition");
      const candidate = { id: key(binding), cursor: key(binding), releaseId };
      const scope = { kind: MAINTENANCE_OPERATION_KINDS.STORAGE_RETENTION, streamId: "agent-hub-runtime",
        threadId: `contour-runtime-package:${digest({ root: disposition.metadata.plan.root, candidate })}` };
      const metadata = { action: "contour-runtime-package-v1", owner: this.id, version: 1, admitted: true,
        dispositionOperationId, candidate, binding };
      const assertOriginal = original => {
        if (original.operationId !== operationId || original.kind !== scope.kind || original.streamId !== scope.streamId
            || original.threadId !== scope.threadId || Object.entries(metadata).some(([name, value]) => !Object.hasOwn(original.metadata ?? {}, name)
              || digest(original.metadata[name]) !== digest(value))) {
          throw new Error("runtime-package-original-changed");
        }
      };
      let original = this.store.get(operationId);
      if (original) {
        assertOriginal(original);
        if (["succeeded", "failed"].includes(original.status)) return { operation: original, observation: original.metadata.result };
        if (!reconcile) throw new Error("runtime-package-UNKNOWN-use-same-original");
      } else {
        if (reconcile) throw new Error("runtime-package-original-unavailable");
        if (this.store.activeFor(scope)) throw new Error("runtime-package-original-pending");
        const selected = await this.#select(candidate, context, binding);
        if (selected.reason || !selected.root) throw new Error(selected.reason ?? "runtime-root-absent");
        await lease.assertOwned();
        original = this.store.create({ ...scope, operationId, status: "running", phase: "pruning", metadata });
        assertOriginal(original);
      }
      try {
        const input = { candidate, binding, context, operationId };
        const observation = reconcile ? await this.#reconcileOwned(input, lease) : await this.#effectOwned(input, false, lease);
        const positive = ["removed", "already-removed"].includes(observation.status);
        await lease.assertOwned();
        const update = this.store.transition(operationId, { status: positive ? "succeeded" : "reconciling",
          phase: positive ? observation.status : observation.status === "partial" ? "partial" : "reconciling",
          outcome: positive ? "succeeded" : "unknown", metadata: positive ? { result: observation } : { lastObservation: observation } },
        { expectedRevision: original.revision });
        if (!update.applied) throw new Error("runtime-package-terminal-fenced");
        if (!positive && observation.status !== "partial") throw new Error(`runtime-package-original-unknown:${observation.reason ?? "owner-outcome"}`);
        return { operation: update.operation, observation };
      } catch (error) {
        try {
          const current = this.store.get(operationId);
          if (current?.operationId === operationId && !["succeeded", "failed"].includes(current.status)) {
            this.store.transition(operationId, { status: "reconciling", phase: "reconciling", outcome: "unknown" },
              { expectedRevision: current.revision });
          }
        } catch { /* Keep the original effect error and durable intent. */ }
        throw error;
      }
    });
  }

  async list({ after, limit, context }) {
    const pointer = await readRuntimePointer(this.runtimeRoot);
    const selected = runtimeRetirementCandidates({ pointer, runningReleaseId: context.releaseId });
    const items = selected.candidates.map(binding => ({ id: key(binding), cursor: key(binding), releaseId: binding.releaseId }))
      .sort((a, b) => a.cursor.localeCompare(b.cursor)).filter(item => !after || item.cursor > after);
    return { items: items.slice(0, limit), done: items.length <= limit };
  }

  async #pins(root, pointer, runningReleaseId) {
    const entries = await readdir(runtimeLayout(this.runtimeRoot).releasesDir, { withFileTypes: true });
    if (entries.length > 256) return "runtime-pin-inventory-budget";
    const retired = new Set(pointer.runtimeRetention?.retired?.map(r => r.releaseId) ?? []);
    const keep = new Set([pointer.current, pointer.previous, runningReleaseId].filter(Boolean));
    for (const entry of entries) {
      // Every unretired/prepared manifest remains a conservative source pin.
      if (retired.has(entry.name) && !keep.has(entry.name)) continue;
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.includes(".staging-")) return "runtime-preparation-unresolved";
      let manifest, manifestSha256;
      try { ({ manifest, sha256: manifestSha256 } = await readRuntimeManifest(path.join(runtimeLayout(this.runtimeRoot).releasesDir, entry.name))); }
      catch { return "runtime-pin-manifest-unavailable"; }
      if (manifest.releaseId !== entry.name) return "runtime-pin-manifest-unknown";
      if (!Object.hasOwn(manifest, "sourceRoot")) {
        // The public installer verifies the source-free payload before recording
        // this exact manifest/root binding. Only its current/rollback custody
        // proves that omission is intentional; a prepared or legacy body does
        // not acquire that proof merely by omitting the private source path.
        const installed = [pointer.runtimeRetention?.current, pointer.runtimeRetention?.previous]
          .find(binding => binding?.releaseId === entry.name);
        let actual;
        try { actual = await captureRuntimeReleaseBinding(path.join(runtimeLayout(this.runtimeRoot).releasesDir, entry.name), entry.name); }
        catch { return "runtime-pin-manifest-unknown"; }
        // Classify the SAME raw manifest that matched installed custody, never
        // an earlier source-free observation followed by a restored source pin.
        if (manifestSha256 !== actual.manifestSha256 || !sameRuntimeBinding(actual, installed)) return "runtime-pin-manifest-unknown";
        continue;
      }
      if (!path.isAbsolute(manifest.sourceRoot ?? "")) return "runtime-pin-manifest-unknown";
      let source;
      try { source = await realpath(manifest.sourceRoot); }
      catch (error) { if (absent(error)) continue; return "runtime-source-pin-unavailable"; }
      if ((Array.isArray(root) ? root : [root]).some(selected => inside(selected, source))) return "runtime-source-pinned";
    }
    return null;
  }

  async #select(candidate, context, binding = null, operationId = null) {
    if (this.isStopping()) return { reason: "runtime-owner-stopping" };
    const pointer = await readRuntimePointer(this.runtimeRoot);
    const selected = runtimeRetirementCandidates({ pointer, runningReleaseId: context.releaseId });
    const record = pointer.runtimeRetention?.retired?.find(item => key(item) === candidate.id && item.releaseId === candidate.releaseId);
    if (!record || !selected.candidates.some(item => key(item) === candidate.id)) return { reason: "runtime-retirement-pinned-or-unproven" };
    if (binding && !sameRuntimeBinding(record, binding)) return { reason: "runtime-original-binding-changed" };
    if (record.operationId && record.operationId !== operationId) return { reason: "runtime-original-operation-required" };
    if (record.dispositionOperationId) {
      const original = this.store?.get(record.dispositionOperationId);
      if (!this.testContour || original?.operationId !== record.dispositionOperationId
          || original.status !== "succeeded" || original.phase !== "runtime-custody-recorded" || original.outcome !== "succeeded"
          || original.metadata?.action !== DISPOSITION
          || digest(original.metadata.plan) !== original.metadata.planHash
          || !original.metadata.plan.bindings.some(item => sameRuntimeBinding(item, record))) return { reason: "runtime-disposition-not-confirmed" };
      this.#disposition(original, original.metadata.planHash);
      const custody = await readContourRetirementCustody(this.runtimeRoot);
      if (digest(custody.identity) !== digest(original.metadata.plan.root) || custody.pinned.includes(record.releaseId)) {
        return { reason: "runtime-legacy-release-pinned" };
      }
    }
    const root = await realpath(runtimeReleaseDirectory(this.runtimeRoot, record.releaseId)).catch(error => {
      if (absent(error)) return null;
      throw error;
    });
    if (!root) return { pointer, record, root: null };
    const info = await lstat(root, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink() || String(info.dev) !== record.root.dev || String(info.ino) !== record.root.ino
        || String(info.birthtimeNs / 100n + 116444736000000000n) !== record.root.birthFileTime) {
      return { reason: "runtime-original-root-changed" };
    }
    // A release leaf cannot itself become a junction even if its final target
    // happens to carry the expected object. The native owner checks ancestors.
    if ((await lstat(runtimeReleaseDirectory(this.runtimeRoot, record.releaseId))).isSymbolicLink()) return { reason: "runtime-release-root-refused" };
    const pinned = await this.#pins(root, pointer, context.releaseId);
    if (pinned) return { reason: pinned };
    if (!record.operationId) {
      const current = await captureRuntimeReleaseBinding(root, record.releaseId);
      if (!sameRuntimeBinding(current, record)) return { reason: "runtime-original-binding-changed" };
    }
    return { pointer, record, root };
  }

  preview({ candidate, context }) {
    if (process.platform !== "win32") return Promise.resolve({ status: "retained", reason: "runtime-platform-unavailable" });
    return this.#withLease(async lease => {
      const selected = await this.#select(candidate, context);
      await lease.assertOwned();
      if (selected.reason || !selected.root) return { status: "retained", reason: selected.reason ?? "runtime-root-absent" };
      return { status: "eligible", binding: { releaseId: selected.record.releaseId,
        manifestSha256: selected.record.manifestSha256, root: selected.record.root } };
    });
  }

  async #effect({ candidate, binding, context, operationId }, reconcile) {
    return this.#withLease(lease => this.#effectOwned({ candidate, binding, context, operationId }, reconcile, lease));
  }

  async #effectOwned({ candidate, binding, context, operationId }, reconcile, lease) {
    const selected = await this.#select(candidate, context, binding, operationId);
    if (selected.reason) return { status: reconcile ? "unknown" : "retained", reason: selected.reason };
    const { pointer, record, root } = selected;
    if (!root) {
      if (!reconcile || record.operationId !== operationId || record.phase !== "pruning") {
        return { status: "unknown", reason: "runtime-absence-without-original-effect" };
      }
    } else {
      const wasPruning = record.operationId === operationId && record.phase === "pruning";
      if (!record.operationId) {
        record.operationId = operationId;
        record.phase = "pruning";
        await lease.assertOwned();
        await writeRuntimePointer(this.runtimeRoot, pointer); // Original intent BEFORE first native effect.
      }
      if (record.phase !== "pruning") return { status: "unknown", reason: "runtime-original-phase-unknown" };
      await lease.assertOwned();
      const free = async () => { const info = await statfs(root, { bigint: true }); return info.bavail * info.bsize; };
      const before = await free();
      const verifiedCache = await verifyRuntimeGeneratedCache(root, binding, this.pythonExe, record.generatedCache ?? null);
      if (verifiedCache && !record.generatedCache) {
        record.generatedCache = { ...verifiedCache };
        await lease.assertOwned();
        await writeRuntimePointer(this.runtimeRoot, pointer); // Exact directory custody BEFORE cache unlink.
      }
      await lease.assertOwned();
      const result = await this.retire(root, binding, { allowPartial: reconcile && wasPruning, verifiedCache });
      const info = await statfs(this.runtimeRoot, { bigint: true });
      const after = info.bavail * info.bsize;
      if (!["complete", "partial"].includes(result?.status) || !Number.isSafeInteger(result.files) || result.files < 0
          || !Number.isSafeInteger(result.logicalBytes) || result.logicalBytes < 0) throw new Error("runtime-outcome-unknown");
      if (result.status === "partial") return { status: "partial", logicalBytes: result.logicalBytes,
        files: result.files, observedFreeBefore: String(before), observedFreeAfter: String(after), observedFreeDelta: String(after - before) };
      if (await lstat(runtimeReleaseDirectory(this.runtimeRoot, record.releaseId)).then(() => true, error => {
        if (absent(error)) return false;
        throw error;
      })) throw new Error("runtime-completion-not-absent");
      selected.observation = { logicalBytes: result.logicalBytes, files: result.files,
        observedFreeBefore: String(before), observedFreeAfter: String(after), observedFreeDelta: String(after - before) };
    }
    await lease.assertOwned();
    pointer.runtimeRetention.retired = pointer.runtimeRetention.retired.filter(item => key(item) !== candidate.id);
    await writeRuntimePointer(this.runtimeRoot, pointer);
    return { status: root ? "removed" : "already-removed", ...selected.observation };
  }

  prune(input) { return this.#effect(input, false); }

  reconcile(input) { return this.#withLease(lease => this.#reconcileOwned(input, lease)); }

  async #reconcileOwned(input, lease) {
    // A crash AFTER pointer completion may leave only the original maintenance
    // binding. Exact absence is a reconciliation observation, never a new effect.
    const pointer = await readRuntimePointer(this.runtimeRoot);
    const record = pointer.runtimeRetention?.retired?.find(item => key(item) === input.candidate.id);
    if (!record) {
      const root = runtimeReleaseDirectory(this.runtimeRoot, input.binding.releaseId);
      try { await lstat(root); } catch (error) {
        if (absent(error) && pointer.current !== input.binding.releaseId && pointer.previous !== input.binding.releaseId
            && input.context.releaseId !== input.binding.releaseId) return { status: "already-removed", logicalBytes: 0 };
        throw error;
      }
      return { status: "unknown", reason: "runtime-original-custody-unavailable" };
    }
    return this.#effectOwned(input, true, lease);
  }
}
