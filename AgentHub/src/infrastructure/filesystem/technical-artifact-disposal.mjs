import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { inventoryNativeCapture, nativePhysicalIdentity } from "./native-capture-inventory.mjs";
import { measureNativeCaptureAllocation, retireSealedNativeCapture } from "./sealed-native-capture.mjs";
import { withNativeObjectPoolMembership } from "./owned-native-object-store.mjs";
import { withSealedRuntimeExecutor } from "./sealed-runtime-executor.mjs";
import { assertDisposalUnreachable, disposalContains, readDisposalLiveSet } from "./technical-disposal-live-set.mjs";
import { measureTaskOperation, withTaskOperationTiming, recordTaskOperationTiming } from "../process/task-operation-timing.mjs";
import { taskRepositoryKey } from "../../domain/task-git-reference.mjs";
import { AUTOMATIC_NATIVE_DISPOSAL, readAutomaticNativeCapture } from "./native-automatic-disposal.mjs";

export const TECHNICAL_DISPOSAL_KIND = "explicit-technical-artifact-disposal-v1";
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const missing = error => { if (error.code === "ENOENT") return null; throw error; };
const categories = new Set(["selected-merge-copy", "native-merge-copy", "task-ignored-wip", "obsolete-audit", "synthetic-private-fixture"]);
const signedAuthority = ({ dependenciesSha256, liveRoots, ...authority }) => authority;

// Explicit consumable disposition in the canonical Task artifact owner. It
// does NOT adopt/settle an old native capture or certify its generated code.
// No object archive is created: the user authorized loss of obsolete results.
export class TechnicalArtifactDisposal {
  id = "task-git-artifact";
  constructor({ dataDir, taskBoard, store, withOwnedGroup, assertSourceUnpinned,
    readClaimCustodyNamespace, recordTiming, isStopping = () => false,
    retire = retireSealedNativeCapture, measure = measureNativeCaptureAllocation, automaticOwner = null,
    localUserRoot = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "AgentHub") : null }) {
    if (!path.isAbsolute(dataDir) || !store || typeof taskBoard?.list !== "function"
      || typeof (automaticOwner ?? withOwnedGroup) !== "function"
      || [assertSourceUnpinned, readClaimCustodyNamespace, recordTiming].some(x => typeof x !== "function")) {
      throw TypeError("Canonical technical disposal ports required");
    }
    Object.assign(this, { dataDir, runtimeRoot: path.dirname(dataDir), taskBoard, store, withOwnedGroup,
      assertSourceUnpinned, readClaimCustodyNamespace, recordTiming, isStopping, retire, measure, localUserRoot, automaticOwner });
    if (automaticOwner) this.id = "native-merge-transport";
  }

  async target(candidate, { absent = false } = {}) {
    if (candidate?.kind !== TECHNICAL_DISPOSAL_KIND || !categories.has(candidate.category)
      || candidate.disposition !== "user-authorized-consumable-no-archive-v1"
      || typeof candidate.id !== "string" || candidate.id !== hash(JSON.stringify([candidate.category, candidate.root]))
      || !path.isAbsolute(candidate.root ?? "") || !path.isAbsolute(candidate.repositoryRoot ?? "")
      || typeof candidate.cursor !== "string") throw Error("Exact technical disposal disposition required");
    const target = path.resolve(candidate.root), relative = path.relative(this.dataDir, target).split(path.sep).join("/");
    const matches = {
      "selected-merge-copy": /^release-repositories\/[a-f0-9]{12}\/(?:native-merges\/[a-f0-9]{24}\/)?repository$/u.test(relative),
      "native-merge-copy": /^task-native-merges\/[a-f0-9]{24}\/repository$/u.test(relative),
      "task-ignored-wip": /^task-worktrees\/[a-f0-9-]{36}\/[a-f0-9]{12}\/(?:AgentHub\/)?WIP(?:\/[^/]+)*$/u.test(relative),
      "obsolete-audit": disposalContains(path.join(this.runtimeRoot, "audits"), target)
        && path.resolve(target).toLowerCase() !== path.join(this.runtimeRoot, "audits").toLowerCase(),
      "synthetic-private-fixture": false,
    };
    if (candidate.category === "synthetic-private-fixture") {
      const input = await readDisposalLiveSet(candidate.liveSet);
      matches[candidate.category] = path.dirname(target).toLowerCase() === path.dirname(this.runtimeRoot).toLowerCase()
        && /^AH[0-9]+-(?:installer|recovery|poststop)-[a-zA-Z0-9-]+$/u.test(path.basename(target))
        && input.disposableSyntheticFixtures?.some(item => path.resolve(item.root).toLowerCase() === target.toLowerCase()
        && item.disposition === "completed-synthetic-fixture-user-disposal-v1") === true;
    }
    if (!matches[candidate.category]) throw Error("Group is outside typed technical disposal namespace");
    // No lexical traversal, reparse ancestor or nested primary alias can enter
    // this namespace through a spelling variant of the signed literal root.
    if (!absent && (await realpath(target)).toLowerCase() !== target.toLowerCase()) throw Error("Disposal group redirected");
    let cursor = absent ? path.dirname(target) : target;
    for (;;) {
      const info = await lstat(cursor);
      if (!info.isDirectory() || info.isSymbolicLink()) throw Error("Disposal ancestor redirected");
      const parent = path.dirname(cursor); if (parent === cursor) break; cursor = parent;
    }
    if (disposalContains(target, candidate.liveSet?.path ?? target)) throw Error("Live-set input is inside disposable group");
    return target;
  }

  async #owned(candidate, action, { partial = false } = {}) {
    if (candidate?.kind === AUTOMATIC_NATIVE_DISPOSAL) {
      if (!this.automaticOwner || candidate.resource !== "repository") throw Error("Automatic repository owner required");
      const capture = await readAutomaticNativeCapture(this.dataDir, candidate);
      if (!capture.info && !partial) throw Error("Disposal group absent before original intent");
      return this.automaticOwner(candidate, capture, async scope => action({ ...scope, target: capture.target,
        authority: await scope.current() }));
    }
    // A partial original may have removed its literal root; namespace syntax
    // and all surviving ancestors remain checked by target at initial intake.
    const present = await lstat(candidate.root, { bigint: true }).catch(missing);
    const target = await this.target(candidate, { absent: !present });
    if (!present && !partial) throw Error("Disposal group absent before original intent");
    return this.withOwnedGroup(candidate, target, async scope => {
      const capture = async () => {
        if (!["native-merge-copy", "selected-merge-copy"].includes(candidate.category)) return null;
        const file = path.join(path.dirname(target), "merge.json"), before = await lstat(file);
        if (!before.isFile() || before.isSymbolicLink() || before.size > 4 * 1024 * 1024) throw Error("Capture identity unavailable");
        const raw = await readFile(file), after = await lstat(file);
        if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw Error("Capture identity changed");
        const journal = JSON.parse(raw), identity = journal.identity;
        const ids = identity?.taskId ? [identity.taskId] : identity?.tasks?.map(item => item.taskId);
        if (journal.version !== 1 || !Array.isArray(ids) || !ids.length) throw Error("Capture canonical Task identity unavailable");
        const tasks = this.taskBoard.list({ includeDone: true });
        const open = ids.some(id => {
          const task = tasks.find(item => item.id === id);
          if (!task) throw Error("Capture canonical Task unavailable");
          return task.status !== "done" || task.workflowStatus !== "done" || !task.completedAt;
        });
        if (open && (journal.merging || journal.conflict || journal.next !== ids.length || !/^[a-f0-9]{40}$/u.test(journal.head ?? ""))) {
          throw Error("Open Task has unfinished native work");
        }
        const deadDependencyTarget = process.platform === "win32" && candidate.category === "native-merge-copy"
          && !open && !journal.merging && !journal.conflict && journal.next === 1
          && /^[a-f0-9]{40}$/u.test(journal.head ?? "") && /^[a-f0-9-]{36}$/u.test(identity.taskId ?? "")
          ? path.join(this.dataDir, "task-worktrees", identity.taskId, taskRepositoryKey(candidate.repositoryRoot), "AgentHub", "node_modules")
          : null;
        return { evidence: { sha256: hash(raw), open }, deadDependencyTarget };
      };
      const initialCapture = await capture();
      if (initialCapture?.evidence.open && !partial) {
        if (typeof scope.assertOpenCaptureClean !== "function") throw Error("Open native work reader unavailable");
        await scope.assertOpenCaptureClean();
      }
      const current = async () => {
        await scope.lease.assertOwned();
        if (this.isStopping()) throw Error("Disposal owner stopping");
        await scope.assertQuiescent();
        let taskDisposition = null;
        if (candidate.category === "task-ignored-wip") {
          const [, taskId, repositoryKey] = path.relative(this.dataDir, target).split(path.sep);
          const task = this.taskBoard.list({ includeDone: true }).find(item => item.id === taskId);
          if (!task || task.status !== "done" || task.workflowStatus !== "done" || !task.completedAt) throw Error("WIP disposal requires its completed canonical Task");
          const refs = (task.gitReferences ?? []).filter(ref => taskRepositoryKey(ref.projectRoot) === repositoryKey
            && path.resolve(ref.projectRoot).toLowerCase() === path.resolve(candidate.repositoryRoot).toLowerCase());
          if (refs.length !== 1 || !/^HUB-[0-9]+$/u.test(refs[0].branch ?? "") || !/^[a-f0-9]{40}$/u.test(refs[0].resultCommit ?? "")) {
            throw Error("WIP disposal source namespace differs from canonical Task");
          }
          taskDisposition = { taskId, repositoryKey, completedAt: task.completedAt, sourceReference: refs[0] };
        }
        const authority = await assertDisposalUnreachable({ target, dataDir: this.dataDir,
          runtimeRoot: this.runtimeRoot, taskBoard: this.taskBoard, liveSet: candidate.liveSet,
          readClaimCustodyNamespace: this.readClaimCustodyNamespace, localUserRoot: this.localUserRoot });
        await this.assertSourceUnpinned(target, authority.preparedRuntimeSources);
        await scope.lease.assertOwned();
        return { ...authority, capture: (await capture())?.evidence ?? null, ...(taskDisposition ? { taskDisposition } : {}) };
      };
      return action({ target, current, authority: await current(), withSharedGitLease: scope.withSharedGitLease,
        deadDependencyTarget: initialCapture?.deadDependencyTarget });
    });
  }

  async preview({ candidate }) {
    try {
      return await this.#owned(candidate, async owned => {
        const plan = await inventoryNativeCapture(owned.target, { explicitDisposal: true, deadDependencyTarget: owned.deadDependencyTarget });
        const allocation = await this.measure([owned.target], plan.deadDependencyJunction);
        const after = await owned.current();
        if (!equal(after, owned.authority)) throw Error("Live dependency graph changed during preview");
        return { status: "eligible", binding: { kind: candidate.kind, category: candidate.category,
          root: plan.root, inventorySha256: hash(JSON.stringify(plan)), files: plan.files.length,
          directories: plan.directories.length, authority: after, allocation } };
      });
    } catch (error) { return { status: "retained", reason: "technical-disposal-proof-unavailable:" + error.message }; }
  }

  async #patch(row, patch) {
    const result = await this.store.runRestartMutation(() => this.store.transition(row.operationId, patch, { expectedRevision: row.revision }));
    if (!result.applied) throw Error("Technical disposal original CAS changed");
    return result.operation;
  }

  async #effect(input) {
    let row = this.store.getReadonly(input.operationId);
    if (!row || !["running", "reconciling"].includes(row.status) || row.metadata.owner !== this.id
      || !row.metadata.admitted || !equal(row.metadata.candidate, input.candidate)
      || !equal(row.metadata.binding, input.binding) || input.binding.kind !== input.candidate.kind) throw Error("Exact technical disposal original required");
    const wasIntent = Boolean(row.metadata.technicalDisposalIntent);
    return this.#owned(input.candidate, async owned => {
      const originalAuthority = input.binding.authority;
      const authority = owned.authority;
      const graphChanged = !equal(authority, originalAuthority);
      const { technicalDisposalBatchSequence: cursor, technicalDisposalLogicalBytes: removedBytes,
        technicalDisposalLastResult: lastBatch, technicalDisposalRemovedPrefix: savedPrefix,
        technicalDisposalRemainderRequired: remainderRequired } = row.metadata;
      const automatic = Boolean(this.automaticOwner);
      const authorityUnchanged = equal(signedAuthority(authority), signedAuthority(originalAuthority));
      const unconfirmedFirstBatch = automatic && wasIntent && cursor === undefined;
      const proveRemainder = (graphChanged && !(automatic && cursor === undefined && authorityUnchanged))
        || savedPrefix !== undefined || remainderRequired === true && !unconfirmedFirstBatch;
      const completedRemainder = savedPrefix !== undefined && lastBatch?.status === "complete";
      // Revalidate the live graph for this attempt. Keep the original signed
      // inputs, plan and checkpoint as the durable admission.
      if (proveRemainder && (!wasIntent || input.candidate.category !== "native-merge-copy" && !automatic
        || originalAuthority?.capture?.open !== false || !authorityUnchanged
        || !Number.isSafeInteger(cursor) || cursor <= 0 || (lastBatch?.status !== "partial" && !completedRemainder)
        || !Number.isSafeInteger(removedBytes) || removedBytes < 0)) throw Error("Technical disposal live proof changed");
      const directory = path.join(this.dataDir, "native-git-objects", "proofs");
      // Do not even create a derivative proof through an existing redirected
      // ancestor. This is an owned metadata write, not an arbitrary file sink.
      for (let cursor = directory;;) {
        const info = await lstat(cursor).catch(missing);
        if (info && (!info.isDirectory() || info.isSymbolicLink()
          || (await realpath(cursor)).toLowerCase() !== path.resolve(cursor).toLowerCase())) throw Error("Disposal proof directory redirected");
        const parent = path.dirname(cursor); if (parent === cursor) break; cursor = parent;
      }
      await mkdir(directory, { recursive: true });
      if ((await realpath(directory)).toLowerCase() !== path.resolve(directory).toLowerCase()) throw Error("Disposal proof directory changed");
      const file = path.join(directory, input.binding.inventorySha256 + ".disposal.json");
      let plan, bytes;
      if (row.metadata.technicalDisposalIntent) {
        if (row.metadata.technicalDisposalIntent !== input.binding.inventorySha256) throw Error("Disposal intent changed");
        bytes = await readFile(file); plan = JSON.parse(bytes);
      } else {
        plan = await inventoryNativeCapture(owned.target, { explicitDisposal: true, deadDependencyTarget: owned.deadDependencyTarget });
        bytes = Buffer.from(JSON.stringify(plan));
        if (hash(bytes) !== input.binding.inventorySha256 || !equal(plan.root, input.binding.root)) throw Error("Disposal inventory changed");
        const handle = await open(file, "wx").catch(async error => {
          if (error.code !== "EEXIST") throw error;
          if (!(await readFile(file)).equals(bytes)) throw Error("Disposal plan collision"); return null;
        });
        if (handle) { try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); } }
        row = await this.#patch(row, { phase: "explicit-disposal-intent", metadata: {
          technicalDisposalIntent: input.binding.inventorySha256,
          ...(automatic ? { technicalDisposalRemainderRequired: true } : {}),
        } });
      }
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || hash(bytes) !== input.binding.inventorySha256
        || !equal(plan.root, input.binding.root) || plan.kind !== "explicit-consumable-disposal-plan-v1") throw Error("Disposal plan unavailable");
      if (plan.deadDependencyJunction && plan.deadDependencyJunction.target !== owned.deadDependencyTarget) {
        throw Error("Disposal dependency junction authority changed");
      }
      if (unconfirmedFirstBatch && hash(JSON.stringify(await inventoryNativeCapture(owned.target, {
        explicitDisposal: true, deadDependencyTarget: owned.deadDependencyTarget,
      }))) !== input.binding.inventorySha256) throw Error("First automatic native checkpoint is unconfirmed");
      if (proveRemainder && !completedRemainder && (!automatic || graphChanged || savedPrefix === undefined)) {
        await measureTaskOperation("native-retire:resume-remainder-proof", () =>
          inventoryNativeCapture(owned.target, { explicitDisposal: true, deadDependencyTarget: owned.deadDependencyTarget, remainingOf: plan }));
        // A lost batch checkpoint must still require the exact remainder after
        // the live graph returns to its original digest.
        if (savedPrefix === undefined && remainderRequired !== true) {
          row = await this.#patch(row, { metadata: { technicalDisposalRemainderRequired: true } });
        }
      }
      return withSealedRuntimeExecutor(async () => {
        let partial = wasIntent && !unconfirmedFirstBatch, batchKind = automatic ? lastBatch?.nextBatch ?? "ordinary" : "ordinary";
        for (let batch = 0; batch <= plan.files.length + plan.directories.length; batch++) {
          if (!equal(this.store.getReadonly(row.operationId), row)) throw Error("Technical disposal original fenced");
          const present = await lstat(owned.target, { bigint: true }).catch(missing);
          if (!present) {
            if ((proveRemainder && (!completedRemainder || savedPrefix !== plan.files.length))
              || !equal(await owned.current(), authority)) throw Error("Technical disposal live proof changed");
            if (!partial) throw Error("Disposal target absent without positive original progress");
            return { status: "already-removed", files: 0, logicalBytes: row.metadata.technicalDisposalLogicalBytes ?? 0,
              allocatedBytesUnlinked: row.metadata.technicalDisposalAllocatedBytes ?? 0 };
          }
          if (completedRemainder) throw Error("Disposal completion still present");
          if (!equal(nativePhysicalIdentity(present), input.binding.root)) throw Error("Disposal root replaced");
          const dispatch = async kind => {
            const effect = async membership => {
              if (!equal(await owned.current(), authority)) throw Error("Technical disposal live proof changed");
              await membership?.assertOwned();
              if (!equal(this.store.getReadonly(row.operationId), row)) throw Error("Technical disposal original fenced");
              const { technicalDisposalBatchSequence: batches, technicalDisposalLogicalBytes: logicalBytes,
                technicalDisposalLastResult: last, technicalDisposalRemovedPrefix: removedPrefix } = row.metadata;
              return this.retire(owned.target, file, input.binding.inventorySha256, { allowPartial: partial,
                explicitDisposal: true, batchKind: kind, dataDir: this.dataDir,
                remainder: proveRemainder ? { batches, logicalBytes, lastFiles: last.files, lastBytes: last.logicalBytes, removedPrefix } : undefined,
                onProducerClose: value => recordTaskOperationTiming("native-retire:producer-close", value) });
            };
            if (kind !== "shared-git") return withNativeObjectPoolMembership(this.dataDir, effect);
            if (typeof owned.withSharedGitLease !== "function") throw Error("Shared Git disposal lease unavailable");
            return owned.withSharedGitLease(() => effect());
          };
          let result = await dispatch(batchKind);
          if (result.status === "partial" && !result.files && result.nextBatch && result.nextBatch !== batchKind) {
            batchKind = result.nextBatch;
            result = await dispatch(batchKind);
          }
          if (!["complete", "partial"].includes(result.status) || !Number.isSafeInteger(result.files) || result.files < 0 || result.files > 64
            || !["logicalBytes", "allocatedBytesUnlinked", "sharedObjectsUnlinked"].every(key => Number.isSafeInteger(result[key]) && result[key] >= 0)) throw Error("Technical disposal native outcome unknown");
          if (result.status === "partial" && !result.files) throw Error("Disposal made no positive progress");
          row = await this.#patch(row, { phase: "explicit-disposal-pruning", metadata: {
            technicalDisposalBatchSequence: (row.metadata.technicalDisposalBatchSequence ?? 0) + 1,
            technicalDisposalLastResult: result,
            technicalDisposalLogicalBytes: (row.metadata.technicalDisposalLogicalBytes ?? 0) + result.logicalBytes,
            technicalDisposalAllocatedBytes: (row.metadata.technicalDisposalAllocatedBytes ?? 0) + result.allocatedBytesUnlinked,
            ...(proveRemainder || automatic ? {
              technicalDisposalRemovedPrefix: result.removedPrefix ?? result.files - Number(Boolean(plan.deadDependencyJunction)),
            } : {}),
          } });
          if (result.status === "complete") {
            if (await lstat(owned.target).catch(missing)) throw Error("Disposal completion still present");
            return { status: "removed", files: result.files,
              logicalBytes: automatic ? result.logicalBytes : row.metadata.technicalDisposalLogicalBytes,
              ...(automatic ? { totalLogicalBytes: row.metadata.technicalDisposalLogicalBytes } : {}),
              allocatedBytesUnlinked: row.metadata.technicalDisposalAllocatedBytes };
          }
          if (automatic) return { status: "partial", logicalBytes: result.logicalBytes };
          batchKind = result.nextBatch ?? "ordinary";
          partial = true;
        }
        throw Error("Disposal exceeded original finite inventory");
      }, { privateScope: true });
    }, { partial: Boolean(row.metadata.technicalDisposalIntent) });
  }

  async prune(input) {
    try { return await withTaskOperationTiming({ operationId: input.operationId, record: this.recordTiming }, () => this.#effect(input)); }
    catch (error) { return { status: "unknown", reason: "technical-disposal-original-unresolved:" + error.message }; }
  }
  async reconcile(input) { return this.prune(input); }
}
