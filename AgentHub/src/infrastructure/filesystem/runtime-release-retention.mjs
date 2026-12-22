import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, open, readFile, readdir, realpath, statfs } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { runtimeLayout, runtimeReleaseDirectory } from "./runtime-layout.mjs";
import { captureRuntimeReleaseBinding, readRuntimeManifest, readRuntimePointer, sameRuntimeBinding,
  withRuntimeInstallationLease, writeRuntimePointer } from "./runtime-installation-custody.mjs";
import { MAX_RETIRED_RUNTIMES, runtimePreviousRelease, runtimeRetirementCandidates,
  validReleaseBinding } from "./runtime-release-retention-policy.mjs";
import { retireSealedRuntimeRelease } from "./sealed-runtime-release.mjs";
import { verifyRuntimeGeneratedCache } from "./runtime-generated-cache.mjs";
import { assertInterprocessLeasesOwned, withInterprocessLocks } from "../process/interprocess-lock.mjs";

const execute = promisify(execFile);

async function chromiumReleasePin(runtimeRoot, releaseId) {
  try {
    await lstat(path.join(runtimeRoot, "chromium-window"));
  } catch (error) {
    return error.code === "ENOENT" ? null : "runtime-chromium-window-pin-unavailable";
  }
  try {
    await execute(runtimeLayout(runtimeRoot).launcherFile, ["--chromium-window-release-status", releaseId],
      { windowsHide: true, timeout: 5000 });
    return "runtime-chromium-window-pinned";
  } catch (error) {
    return error.code === 3 ? null : "runtime-chromium-window-pin-unavailable";
  }
}

const key = binding => createHash("sha256").update(JSON.stringify({ releaseId: binding.releaseId,
  manifestSha256: binding.manifestSha256, root: binding.root })).digest("hex");
const absent = error => error?.code === "ENOENT";
const localBranchRelease = /^local-branch-([a-f0-9]{40}|[a-f0-9]{64})(?:-[a-f0-9]{16})?$/u;
const operationIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const settledLocalWindowPhases = new Set(["ready", "stopped", "failed", "superseded", "interrupted"]);
const inside = (root, child) => {
  const normalize = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  const relative = path.relative(normalize(root), normalize(child));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
};

// The installation pointer owns retirement custody; the maintenance store owns
// each admitted effect. A historical Local Window Ready receipt can restore
// custody lost at capacity. Age and a release directory alone cannot.
export class RuntimeReleaseRetention {
  id = "runtime-release";
  backgroundWhileBusy = true;

  constructor({ runtimeRoot, pythonExe = "", isStopping = () => false, retire = retireSealedRuntimeRelease, readOperation, trace = null } = {}) {
    if (!runtimeRoot) throw new TypeError("Runtime root required");
    Object.assign(this, { runtimeRoot, pythonExe, isStopping, retire, readOperation, trace });
  }

  #withLease(callback) {
    return withRuntimeInstallationLease(this.runtimeRoot, callback);
  }

  #localWindowDirectory() {
    return path.join(runtimeLayout(this.runtimeRoot).dataDir, "local-window");
  }

  #withEffectLease(callback) {
    // Local Window's existing order is dispatch, then installation. It can reuse
    // a historical body while preparing a branch, before the pointer selects it.
    return withInterprocessLocks([path.join(this.#localWindowDirectory(), "dispatch")], dispatch =>
      this.#withLease(installation => callback({ assertOwned: () => assertInterprocessLeasesOwned(dispatch, installation) })),
    { timeoutMs: 250, localWaitTimeoutMs: 250 });
  }

  async list({ after, limit, context }) {
    let pointer = await readRuntimePointer(this.runtimeRoot);
    if (!after && process.platform === "win32" && !this.isStopping()
        && pointer.runtimeRetention?.retired?.length < MAX_RETIRED_RUNTIMES) {
      pointer = await this.#refill(context.releaseId);
    }
    const selected = runtimeRetirementCandidates({ pointer, runningReleaseId: context.releaseId });
    const items = selected.candidates.map(binding => ({ id: key(binding), cursor: key(binding), releaseId: binding.releaseId }))
      .sort((a, b) => a.cursor.localeCompare(b.cursor)).filter(item => !after || item.cursor > after);
    return { items: items.slice(0, limit), done: items.length <= limit };
  }

  async #refill(runningReleaseId) {
    const directory = this.#localWindowDirectory();
    const receipts = await readdir(directory, { withFileTypes: true }).catch(error => {
      if (absent(error)) return [];
      throw error;
    });
    if (!receipts.length) return readRuntimePointer(this.runtimeRoot);
    return this.#withLease(async lease => {
      const pointer = await readRuntimePointer(this.runtimeRoot);
      const { kept, reason } = runtimeRetirementCandidates({ pointer, runningReleaseId });
      if (reason || this.isStopping()) return pointer;
      const retired = pointer.runtimeRetention.retired;
      if (retired.length >= MAX_RETIRED_RUNTIMES) return pointer;
      const releases = new Set((await readdir(runtimeLayout(this.runtimeRoot).releasesDir, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && localBranchRelease.test(entry.name)).map(entry => entry.name));
      for (const id of [...kept, ...retired.map(record => record.releaseId)]) releases.delete(id);
      if (!releases.size) return pointer;
      const originalLength = retired.length;
      for (const entry of receipts) {
        if (this.isStopping()) return readRuntimePointer(this.runtimeRoot);
        if (!entry.isFile() || !entry.name.endsWith(".json") || !operationIdPattern.test(entry.name.slice(0, -5))) continue;
        const recovered = await this.#readyBinding(path.join(directory, entry.name), releases);
        if (!recovered) continue;
        retired.push({ ...recovered, retiredAt: new Date().toISOString() });
        releases.delete(recovered.releaseId);
        if (retired.length >= MAX_RETIRED_RUNTIMES || !releases.size) break;
      }
      if (this.isStopping()) return readRuntimePointer(this.runtimeRoot);
      if (retired.length > originalLength) {
        await lease.assertOwned();
        if (this.isStopping()) return readRuntimePointer(this.runtimeRoot);
        await writeRuntimePointer(this.runtimeRoot, pointer);
      }
      return pointer;
    });
  }

  async #readyBinding(file, releases) {
    try {
      const handle = await open(file, "r");
      let receipt;
      try {
        const info = await handle.stat({ bigint: true });
        const bytes = Buffer.alloc(4096);
        if (!info.isFile() || info.size >= BigInt(bytes.length)) return null;
        const { bytesRead } = await handle.read(bytes);
        if (BigInt(bytesRead) !== info.size) return null;
        receipt = JSON.parse(bytes.toString("utf8", 0, bytesRead));
      } finally { await handle.close(); }
      if (path.basename(file) !== receipt.id + ".json" || receipt.phase !== "ready" || receipt.error !== null
          || !["launch-branch", "launch-branch-after-turns"].includes(receipt.action) || !releases.has(receipt.release)
          || localBranchRelease.exec(receipt.release)?.[1] !== receipt.commit) return null;
      const original = receipt.installedBinding;
      if (!validReleaseBinding(original) || original.releaseId !== receipt.release) return null;
      const root = runtimeReleaseDirectory(this.runtimeRoot, receipt.release);
      const { manifest, sha256 } = await readRuntimeManifest(root);
      if (manifest.releaseId !== receipt.release || manifest.publicationRevision !== receipt.commit
          || sha256 !== original.manifestSha256) return null;
      const binding = await captureRuntimeReleaseBinding(root, receipt.release);
      return sameRuntimeBinding(binding, original) ? { ...binding, localWindowOperationId: receipt.id } : null;
    } catch { return null; }
  }

  async #pins(root, pointer, runningReleaseId) {
    const entries = await readdir(runtimeLayout(this.runtimeRoot).releasesDir, { withFileTypes: true });
    if (entries.length > 256) return "runtime-pin-inventory-budget";
    const retired = new Set(pointer.runtimeRetention?.retired?.map(r => r.releaseId) ?? []);
    const keep = new Set([pointer.current, runtimePreviousRelease(pointer), pointer.localWindowRelease, runningReleaseId].filter(Boolean));
    for (const entry of entries) {
      // Every unretired/prepared manifest remains a conservative source pin.
      if (retired.has(entry.name) && !keep.has(entry.name)) continue;
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.includes(".staging-")) return "runtime-preparation-unresolved";
      let manifest, manifestSha256;
      try { ({ manifest, sha256: manifestSha256 } = await readRuntimeManifest(path.join(runtimeLayout(this.runtimeRoot).releasesDir, entry.name))); }
      catch { return "runtime-pin-manifest-unavailable"; }
      if (manifest.releaseId !== entry.name) return "runtime-pin-manifest-unknown";
      if (!Object.hasOwn(manifest, "sourceRoot")) {
        // An unbound manifest that declares no source supplies no dependency
        // on this candidate. Installed bindings must still agree with the
        // exact source-free observation before it can stand for their manifest.
        const installed = [pointer.runtimeRetention?.current, pointer.runtimeRetention?.previous]
          .find(binding => binding?.releaseId === entry.name);
        if (!installed) continue;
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
    if (record.dispositionOperationId) return { reason: "runtime-disposition-not-confirmed" };
    let orphanedOperationId = null;
    if (record.operationId && record.operationId !== operationId) {
      if (record.phase !== "pruning" || !operationIdPattern.test(record.operationId)
          || (binding && binding.orphanedOperationId !== record.operationId)
          || this.readOperation?.(record.operationId) !== null) return { reason: "runtime-original-operation-required" };
      orphanedOperationId = record.operationId;
    } else if (binding?.orphanedOperationId && !record.operationId) {
      return { reason: "runtime-original-operation-required" };
    }
    const pending = await readFile(path.join(this.#localWindowDirectory(), "current.json"), "utf8").then(JSON.parse, error => {
      if (absent(error)) return null;
      throw error;
    });
    if (pending?.release === record.releaseId && !settledLocalWindowPhases.has(pending.phase)) {
      return { reason: "runtime-local-window-pinned" };
    }
    const named = runtimeReleaseDirectory(this.runtimeRoot, record.releaseId);
    const namedInfo = await lstat(named).catch(error => {
      if (absent(error)) return null;
      throw error;
    });
    if (!namedInfo) return { pointer, record, root: null, orphanedOperationId };
    // A broken link is still a present name, not proof of completed removal.
    if (namedInfo.isSymbolicLink()) return { reason: "runtime-release-root-refused" };
    const root = await realpath(named);
    const info = await lstat(root, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink() || String(info.dev) !== record.root.dev || String(info.ino) !== record.root.ino
        || String(info.birthtimeNs / 100n + 116444736000000000n) !== record.root.birthFileTime) {
      return { reason: "runtime-original-root-changed" };
    }
    // A release leaf cannot itself become a junction even if its final target
    // happens to carry the expected object. The native owner checks ancestors.
    if ((await lstat(named)).isSymbolicLink()) return { reason: "runtime-release-root-refused" };
    const pinned = await this.#pins(root, pointer, context.releaseId)
      ?? await chromiumReleasePin(this.runtimeRoot, record.releaseId);
    if (pinned) return { reason: pinned };
    if (!record.operationId) {
      const current = await captureRuntimeReleaseBinding(root, record.releaseId);
      if (!sameRuntimeBinding(current, record)) return { reason: "runtime-original-binding-changed" };
    }
    return { pointer, record, root, orphanedOperationId };
  }

  preview({ candidate, context }) {
    if (process.platform !== "win32") return Promise.resolve({ status: "retained", reason: "runtime-platform-unavailable" });
    return this.#withLease(async lease => {
      const selected = await this.#select(candidate, context);
      await lease.assertOwned();
      if (selected.reason || (!selected.root && !selected.orphanedOperationId)) {
        return { status: "retained", reason: selected.reason ?? "runtime-root-absent" };
      }
      return { status: "eligible", binding: { releaseId: selected.record.releaseId,
        manifestSha256: selected.record.manifestSha256, root: selected.record.root,
        ...(selected.orphanedOperationId ? { orphanedOperationId: selected.orphanedOperationId } : {}) } };
    });
  }

  async #effect(input, reconcile) {
    return this.#withEffectLease(lease => this.#effectOwned(input, reconcile, lease));
  }

  async #effectOwned({ candidate, binding, context, operationId, approved }, reconcile, lease) {
    const selectionStarted = performance.now();
    const selected = await this.#select(candidate, context, binding, operationId);
    const selectionMs = performance.now() - selectionStarted;
    if (selected.reason) return { status: reconcile || selected.reason === "runtime-owner-stopping" ? "unknown" : "retained",
      reason: selected.reason };
    const { pointer, record, root, orphanedOperationId } = selected;
    if (!root) {
      if (!orphanedOperationId && (!reconcile || record.operationId !== operationId || record.phase !== "pruning")) {
        return { status: "unknown", reason: "runtime-absence-without-original-effect" };
      }
    } else {
      const wasPruning = record.operationId === operationId && record.phase === "pruning";
      if (!record.operationId || orphanedOperationId) {
        record.operationId = operationId;
        record.phase = "pruning";
        await lease.assertOwned();
        if (this.isStopping()) return { status: "unknown", reason: "runtime-owner-stopping" };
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
      if (this.isStopping()) return { status: "unknown", reason: "runtime-owner-stopping" };
      let nativeTiming, result;
      const batchStarted = performance.now();
      try {
        result = await this.retire(root, binding, { allowPartial: Boolean(orphanedOperationId) || (reconcile && wasPruning),
          verifiedCache, background: approved === false, onTiming: timing => { nativeTiming = timing; },
          dispatch: { assertOwned: () => lease.assertOwned(), isStopping: () => this.isStopping() } });
      } finally {
        if (this.trace) {
          const batchMs = performance.now() - batchStarted;
          const preparationMs = batchStarted - selectionStarted - selectionMs;
          try {
            this.trace.recordBestEffort({ commandId: operationId, transport: "server-runtime", stage: "storage-runtime-package-batch",
              outcome: result ? "succeeded" : "failed", monotonicDurationMs: selectionMs + preparationMs + batchMs,
              metadata: { reconcile, batchStatus: result?.status ?? "unknown", files: result?.files ?? 0,
                logicalBytes: result?.logicalBytes ?? 0, selectionMs, preparationMs, batchMs, ...nativeTiming } })?.catch?.(() => {});
          } catch { /* Diagnostics do not own native deletion. */ }
        }
      }
      if (result?.status === "deferred") return { status: "unknown", reason: "runtime-owner-stopping" };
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
    if (!root && this.isStopping()) return { status: "unknown", reason: "runtime-owner-stopping" };
    pointer.runtimeRetention.retired = pointer.runtimeRetention.retired.filter(item => key(item) !== candidate.id);
    await writeRuntimePointer(this.runtimeRoot, pointer);
    return { status: root ? "removed" : "already-removed", ...selected.observation };
  }

  prune(input) { return this.#effect(input, false); }

  reconcile(input) { return this.#withEffectLease(lease => this.#reconcileOwned(input, lease)); }

  async #reconcileOwned(input, lease) {
    // A crash AFTER pointer completion may leave only the original maintenance
    // binding. Exact absence is a reconciliation observation, never a new effect.
    const pointer = await readRuntimePointer(this.runtimeRoot);
    const record = pointer.runtimeRetention?.retired?.find(item => key(item) === input.candidate.id);
    if (!record) {
      const root = runtimeReleaseDirectory(this.runtimeRoot, input.binding.releaseId);
      try { await lstat(root); } catch (error) {
        if (absent(error) && pointer.current !== input.binding.releaseId && runtimePreviousRelease(pointer) !== input.binding.releaseId
            && input.context.releaseId !== input.binding.releaseId) return { status: "already-removed", logicalBytes: 0 };
        throw error;
      }
      return { status: "unknown", reason: "runtime-original-custody-unavailable" };
    }
    return this.#effectOwned(input, true, lease);
  }
}
