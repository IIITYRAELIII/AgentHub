import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { taskRepositoryKey } from "../../domain/task-git-reference.mjs";
import { MaintenanceOperationStore } from "../persistence/maintenance-operation-store.mjs";
import { withInterprocessLocks } from "../process/interprocess-lock.mjs";
import { taskArtifactCustodyEvidence } from "../persistence/task-artifact-custody-evidence.mjs";
import { inventoryNativeCapture, nativePhysicalIdentity } from "./native-capture-inventory.mjs";
import { measureNativeCaptureAllocation, retireSealedNativeCapture } from "./sealed-native-capture.mjs";
import { withSealedRuntimeExecutor } from "./sealed-runtime-executor.mjs";
import { measureTaskOperation, recordTaskOperationTiming, withTaskOperationTiming } from "../process/task-operation-timing.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const missing = error => { if (error.code === "ENOENT") return null; throw error; };
const retained = reason => ({ status: "retained", reason });
const samePath = (left, right) => path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
const within = (parent, child) => {
  const relative = path.relative(path.resolve(parent).toLowerCase(), path.resolve(child).toLowerCase());
  return relative === "" || relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
};
const kind = "task-git-artifact-retirement-v1";
const ownerId = "task-git-artifact";

async function directory(root) {
  const info = await lstat(root, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error("Task artifact directory redirected");
  return nativePhysicalIdentity(info);
}

// Explicit completed-Task private Git materialization only. This new typed
// maintenance disposition neither certifies a private head nor closes/replays a
// historical Task original. All Git/raw variants survive in the existing pool.
export class TaskGitArtifactRetention {
  id = ownerId;
  reconcileInBackground = false;

  constructor({ dataDir, taskBoard, withOwnedArtifact, assertSourceUnpinned,
    readClaimCustodyNamespace, readLifecycle = taskArtifactCustodyEvidence,
    recordTiming, store = new MaintenanceOperationStore({ dataDir }),
    retire = retireSealedNativeCapture, measure = measureNativeCaptureAllocation,
    isStopping = () => false }) {
    for (const port of [withOwnedArtifact, assertSourceUnpinned, readClaimCustodyNamespace, readLifecycle, recordTiming]) {
      if (typeof port !== "function") throw TypeError("Task artifact retention requires canonical owning ports");
    }
    if (typeof taskBoard?.task !== "function") throw TypeError("Task artifact requires canonical Task reader");
    Object.assign(this, { dataDir, taskBoard, withOwnedArtifact, assertSourceUnpinned,
      readClaimCustodyNamespace, readLifecycle, recordTiming, store, retire, measure, isStopping });
  }

  async list() { return { items: [], done: true }; }

  async withRetainedArchive({ operationId, candidate }, consume) {
    this.#target(candidate);
    const row = this.store.getReadonly(operationId);
    if (!row || row.kind !== "storage-retention" || row.metadata.owner !== this.id
      || !equal(row.metadata.candidate, candidate) || !row.metadata.admitted
      || !row.metadata.taskArtifactArchive || typeof consume !== "function") throw Error("Exact Task artifact archive original required");
    return this.withOwnedArtifact(candidate, ({ objects }) => objects.withArchiveLease(row.metadata.taskArtifactArchive, fresh => {
      const state = { kind: "completed-task-git-artifact-custody-v1", taskId: candidate.taskId,
        repositoryRoot: candidate.repositoryRoot, relativePath: candidate.relativePath,
        disposition: candidate.disposition, sourceReference: row.metadata.binding.authority.task.sourceReference };
      if (!equal(fresh.manifest.binding.retirement, row.metadata.binding)
        || !equal(fresh.manifest.binding.state, state)) throw Error("Task artifact historical binding changed");
      return consume(fresh);
    }));
  }

  #target(candidate) {
    if (candidate?.kind !== kind || !/^[a-f0-9-]{36}$/u.test(candidate.taskId ?? "")
      || !/^[a-f0-9]{12}$/u.test(candidate.repositoryKey ?? "")
      || taskRepositoryKey(candidate.repositoryRoot ?? "") !== candidate.repositoryKey
      || typeof candidate.relativePath !== "string" || candidate.relativePath.length > 1024
      || candidate.relativePath.includes("\\") || candidate.relativePath.split("/").some(x => !x || x === "." || x === "..")
      || !/^(AgentHub\/)?WIP\/.+/u.test(candidate.relativePath)
      || candidate.id !== `${candidate.taskId}:${candidate.repositoryKey}:${candidate.relativePath}`
      || candidate.disposition?.kind !== "finished-task-private-git-materialization-v1"
      || candidate.disposition.purpose !== "completed-technical-copy") throw Error("Exact Task Git artifact disposition required");
    return path.join(this.dataDir, "task-worktrees", candidate.taskId, candidate.repositoryKey, ...candidate.relativePath.split("/"));
  }

  async #owned(candidate, action) {
    const repository = this.#target(candidate);
    const managed = path.join(this.dataDir, "task-worktrees");
    const parent = path.dirname(repository);
    const ancestors = [];
    for (let root = parent; within(managed, root); root = path.dirname(root)) {
      ancestors.push(root); if (samePath(root, managed)) break;
    }
    if (!ancestors.length || !samePath(ancestors.at(-1), managed)) throw Error("Task artifact escaped managed root");
    return this.withOwnedArtifact(candidate, async scope => {
      const assertAuthority = async () => {
        await scope.lease.assertOwned();
        if (this.isStopping()) throw Error("Task artifact owner stopping");
        for (const root of ancestors) await directory(root);
        const task = this.taskBoard.task(candidate.taskId);
        if (task?.status !== "done" || task.workflowStatus !== "done" || !task.completedAt) throw Error("Task artifact source is not completed");
        if (await this.readClaimCustodyNamespace(candidate.taskId)) throw Error("Task has independent claim custody");
        const refs = task.gitReferences.filter(ref => samePath(ref.projectRoot, candidate.repositoryRoot));
        if (refs.length !== 1 || !/^HUB-[0-9]+$/u.test(refs[0].branch ?? "")
          || !/^[a-f0-9]{40}$/u.test(refs[0].resultCommit ?? "")) throw Error("Task source reference unavailable");
        if (await scope.readSourceReference(refs[0].branch) !== refs[0].resultCommit) throw Error("Task source branch changed");
        const lifecycle = this.readLifecycle(this.dataDir, candidate.taskId);
        await scope.assertArtifactQuiescent();
        const borrowers = await this.#borrowers(candidate, repository);
        await this.assertSourceUnpinned(repository);
        await scope.lease.assertOwned();
        return { task: { id: task.id, revision: task.revision, completedAt: task.completedAt,
          sourceReference: refs[0] }, lifecycle, borrowers };
      };
      const authority = await assertAuthority();
      const state = { kind: "completed-task-git-artifact-custody-v1", taskId: candidate.taskId,
        repositoryRoot: candidate.repositoryRoot, relativePath: candidate.relativePath,
        disposition: candidate.disposition, sourceReference: authority.task.sourceReference };
      const current = () => measureTaskOperation("native-retire:current", async () => {
        if (!equal(await assertAuthority(), authority)) throw Error("Task artifact mutable proof changed");
      });
      return action({ ...scope, repository, state, authority, current });
    });
  }

  async #borrowers(candidate, repository) {
    const declared = candidate.disposition.protectedObjectStores;
    if (!Array.isArray(declared) || !declared.length || declared.length > 512
        || declared.some(value => typeof value !== "string" || !path.isAbsolute(value))) {
      throw Error("Exact protected object-store census required");
    }
    // Registered managed layouts are discovered by metadata only. The explicit
    // disposition additionally binds external/private recovery and WIP stores.
    // An omitted managed root must not become a borrower-check waiver.
    const managed = await this.#managedObjectStores(candidate, repository);
    const declaredResolved = new Set(await Promise.all(declared.map(async root => (await realpath(root)).toLowerCase())));
    const pending = [...declared, ...managed].map(root => ({ root, ancestors: [] })), visited = new Set(), result = [];
    while (pending.length) {
      const { root: supplied, ancestors } = pending.shift();
      if (within(repository, supplied)) throw Error("Selected repository has a protected object borrower");
      const resolved = await realpath(supplied), key = resolved.toLowerCase();
      if (within(repository, resolved)) throw Error("Selected repository has a protected object borrower");
      if (ancestors.includes(key)) throw Error("Protected object-store cycle");
      if (visited.has(key)) continue;
      if (visited.size >= 1024) throw Error("Protected object-store census exceeds bound");
      visited.add(key);
      const identity = await directory(resolved);
      const file = path.join(resolved, "info", "alternates");
      const raw = await readFile(file).catch(missing);
      if (raw !== null) {
        const info = await lstat(file);
        if (!info.isFile() || info.isSymbolicLink()) throw Error("Protected alternates redirected");
        for (const item of raw.toString("utf8").split(/\r?\n/u).filter(Boolean)) {
          pending.push({ root: path.resolve(resolved, item), ancestors: [...ancestors, key] });
        }
      }
      // Unrelated managed-root creation does not fence a completed original.
      // Its entire fresh chain is still checked for a borrower before each call.
      if (declaredResolved.has(key)) result.push({ root: resolved, identity, alternatesSha256: raw === null ? null : hash(raw) });
    }
    return result;
  }

  async #managedObjectStores(candidate, retired) {
    let entries = 0;
    const stores = [];
    const children = async root => {
      const info = await lstat(root).catch(missing);
      if (!info) return [];
      await directory(root);
      const found = await readdir(root, { withFileTypes: true });
      entries += found.length;
      if (entries > 16384) throw Error("Managed borrower metadata census exceeds bound");
      return found.filter(item => item.isDirectory() || item.isSymbolicLink()).map(item => path.join(root, item.name));
    };
    const collect = async repository => {
      if (within(retired, repository)) return;
      const marker = path.join(repository, ".git"), info = await lstat(marker).catch(missing);
      if (!info) return;
      if (info.isSymbolicLink()) throw Error("Managed Git marker redirected");
      let git = marker;
      if (info.isFile()) {
        if (info.size > 8192) throw Error("Managed Git marker exceeds bound");
        const match = /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(await readFile(marker, "utf8"));
        if (!match) throw Error("Managed Git marker malformed");
        git = path.resolve(repository, match[1]);
      } else if (!info.isDirectory()) throw Error("Managed Git marker is not plain");
      await directory(git);
      const commonFile = path.join(git, "commondir"), common = await lstat(commonFile).catch(missing);
      if (common) {
        if (!common.isFile() || common.isSymbolicLink() || common.size > 8192) throw Error("Managed common Git marker unavailable");
        const raw = await readFile(commonFile, "utf8");
        if (!/^[^\r\n]+\r?\n?$/u.test(raw)) throw Error("Managed common Git marker malformed");
        git = path.resolve(git, raw.trim());
      }
      const objects = path.join(git, "objects");
      await directory(objects);
      stores.push(objects);
    };
    const releaseOwner = async root => {
      await directory(root);
      await collect(path.join(root, "repository"));
      for (const capture of await children(path.join(root, "native-merges"))) {
        await directory(capture); await collect(path.join(capture, "repository"));
      }
    };
    await collect(candidate.repositoryRoot);
    if (!stores.length) throw Error("Primary source Git custody unavailable");
    for (const task of await children(path.join(this.dataDir, "task-worktrees"))) {
      await directory(task);
      for (const repository of await children(task)) { await directory(repository); await collect(repository); }
    }
    for (const repository of await children(path.join(this.dataDir, "dev-worktrees"))) {
      await directory(repository); await collect(repository);
    }
    for (const capture of await children(path.join(this.dataDir, "task-native-merges"))) {
      await directory(capture); await collect(path.join(capture, "repository"));
    }
    for (const epoch of await children(path.join(this.dataDir, "task-custody"))) {
      await directory(epoch); await collect(path.join(epoch, "repository"));
    }
    for (const owner of await children(path.join(this.dataDir, "release-repositories"))) await releaseOwner(owner);
    for (const kind of ["release-gens", "release-prep"]) {
      for (const generation of await children(path.join(this.dataDir, kind))) {
        await directory(generation); await collect(path.join(generation, "repository"));
        for (const owner of await children(path.join(generation, "release-repositories"))) await releaseOwner(owner);
      }
    }
    return stores;
  }

  async #preview(owned) {
    const { repository, git } = owned;
    for (const relative of [".git", ".git/objects"]) await directory(path.join(repository, relative));
    for (const relative of [".git/objects/info/alternates", ".git/objects/info/http-alternates", ".git/shallow",
      ".git/info/grafts", ".git/commondir", ".git/worktrees"]) {
      if (await lstat(path.join(repository, relative)).catch(missing)) throw Error("Selected repository history or worktrees are borrowed");
    }
    if (await git(["rev-parse", "--is-shallow-repository"]) !== "false"
        || !samePath(await realpath(await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])), await realpath(path.join(repository, ".git")))
        || !samePath(await realpath(await git(["rev-parse", "--show-toplevel"])), await realpath(repository))
        || /^(extensions\.partialclone|remote\..*\.promisor)=/imu.test(await git(["config", "--local", "--list"]))
        || !/^[a-f0-9]{40}$/u.test(await git(["rev-parse", "HEAD^{commit}"]))) {
      throw Error("Selected repository is not its independent completed clean original");
    }
    // Git objects may have immutable aliases; native retirement releases only
    // these links and credits allocation only on the last physical unlink.
    const inventory = await inventoryNativeCapture(repository, { allowSharedObjects: true });
    const allocation = await this.measure([repository]);
    await owned.current();
    return { status: "eligible", inventory, binding: { kind, authority: owned.authority,
      root: inventory.root, inventorySha256: hash(JSON.stringify(inventory)), allocation } };
  }

  async preview({ candidate }) {
    if (candidate?.kind === "explicit-technical-artifact-disposal-v1") {
      if (!this.disposal) return retained("technical-disposal-owner-unavailable");
      return this.disposal.preview({ candidate });
    }
    try { return await this.#owned(candidate, async owned => {
      const preview = await this.#preview(owned);
      return { status: preview.status, binding: preview.binding };
    }); } catch (error) { return retained("task-git-artifact-proof-unavailable:" + error.message); }
  }

  async #patch(row, patch) {
    const changed = await this.store.runRestartMutation(() => this.store.transition(row.operationId, patch, { expectedRevision: row.revision }));
    if (!changed.applied) throw Error("Task artifact retirement original CAS changed");
    return changed.operation;
  }

  async #effect(input) {
    return this.#owned(input.candidate, async owned => {
      let row = this.store.getReadonly(input.operationId);
      if (!row || !["running", "reconciling"].includes(row.status) || row.metadata.owner !== this.id || !row.metadata.admitted
          || !equal(row.metadata.candidate, input.candidate) || !equal(row.metadata.binding, input.binding)
          || !equal(owned.authority, input.binding.authority)) throw Error("Task artifact retirement original binding changed");
      let archive = row.metadata.taskArtifactArchive;
      if (!archive) {
        const preview = await this.#preview(owned);
        if (!equal(preview.binding, input.binding)) throw Error("Task artifact retirement preview changed");
        const request = { sourceRoot: owned.repository, binding: { retirement: input.binding, state: owned.state },
          inventory: preview.inventory, assertCurrent: owned.current };
        const intent = owned.objects.archiveIntent(request);
        if (row.metadata.taskArtifactArchiveIntent && !equal(row.metadata.taskArtifactArchiveIntent, intent)) throw Error("Task artifact archive intent changed");
        if (!row.metadata.taskArtifactArchiveIntent) row = await this.#patch(row, { phase: "archive-intent", metadata: { taskArtifactArchiveIntent: intent } });
        const archived = await measureTaskOperation("native-retire:archive-intake", () => owned.objects.archive(request));
        archive = archived.archive;
        row = await this.#patch(row, { phase: "archive-confirmed", metadata: { taskArtifactArchive: archive } });
      }
      return owned.objects.withArchiveLease(archive, async fresh => {
        if (!equal(fresh.manifest.binding.retirement, input.binding) || !equal(fresh.manifest.binding.state, owned.state)) {
          throw Error("Task artifact full archive binding changed");
        }
        const plan = fresh.manifest.inventory, bytes = Buffer.from(JSON.stringify(plan)), digest = hash(bytes);
        if (digest !== input.binding.inventorySha256 || !equal(plan.root, input.binding.root)) throw Error("Task artifact full inventory changed");
        const parent = path.join(this.dataDir, "native-git-objects", "proofs");
        await mkdir(parent, { recursive: true }); await directory(parent);
        const file = path.join(parent, digest + ".json");
        const handle = await open(file, "wx").catch(async error => {
          if (error.code !== "EEXIST") throw error;
          if (!(await readFile(file)).equals(bytes)) throw Error("Task artifact deletion plan changed");
          return null;
        });
        if (handle) { try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); } }
        const planInfo = await lstat(file);
        if (!planInfo.isFile() || planInfo.isSymbolicLink() || planInfo.nlink !== 1) throw Error("Task artifact deletion plan redirected");
        let allowPartial = row.metadata.taskArtifactPruningIntent === digest;
        if (!allowPartial) row = await this.#patch(row, { phase: "task-artifact-pruning", metadata: { taskArtifactPruningIntent: digest } });
        return withSealedRuntimeExecutor(async () => {
          // Finite by the admitted file/directory inventory. Every positive
          // native reply commits on this SAME original before another call.
          const limit = plan.files.length + plan.directories.length + 1;
          for (let batch = 0; batch < limit; batch++) {
            await owned.current();
            const latest = this.store.getReadonly(row.operationId);
            if (!equal(latest, row)) throw Error("Task artifact retirement original fenced");
            const present = await lstat(owned.repository, { bigint: true }).catch(missing);
            if (!present) {
              if (!allowPartial) throw Error("Task artifact repository absent before original intent");
              return { status: "already-removed", files: 0, logicalBytes: 0 };
            }
            if (!equal(nativePhysicalIdentity(present), input.binding.root)) throw Error("Task artifact retirement root replaced");
            const result = await this.retire(owned.repository, file, digest, { allowPartial,
              onProducerClose: joined => recordTaskOperationTiming("native-retire:producer-close", joined) });
            if (!["complete", "partial"].includes(result.status) || !Number.isSafeInteger(result.files)
                || result.files < 0 || result.files > 64
                || !["logicalBytes", "allocatedBytesUnlinked", "sharedObjectsUnlinked"]
                  .every(key => Number.isSafeInteger(result[key]) && result[key] >= 0)) throw Error("Task artifact native outcome unknown");
            row = await this.#patch(row, { phase: "task-artifact-pruning", metadata: {
              taskArtifactBatchSequence: (row.metadata.taskArtifactBatchSequence ?? 0) + 1,
              taskArtifactLastResult: result,
              taskArtifactFilesRemoved: (row.metadata.taskArtifactFilesRemoved ?? 0) + result.files,
              taskArtifactLogicalBytesRemoved: (row.metadata.taskArtifactLogicalBytesRemoved ?? 0) + result.logicalBytes,
              taskArtifactAllocatedBytesUnlinked: (row.metadata.taskArtifactAllocatedBytesUnlinked ?? 0) + result.allocatedBytesUnlinked,
            } });
            recordTaskOperationTiming("native-retire:batch", { batchSequence: row.metadata.taskArtifactBatchSequence,
              candidateHash: hash(JSON.stringify(input.candidate)), outcome: result.status,
              files: result.files, allocatedBytesUnlinked: result.allocatedBytesUnlinked });
            if (result.status === "complete") {
              if (await lstat(owned.repository).catch(missing)) throw Error("Task artifact retirement completion remains present");
              return { ...result, status: "removed", totalFiles: row.metadata.taskArtifactFilesRemoved,
                logicalBytes: row.metadata.taskArtifactLogicalBytesRemoved,
                allocatedBytesUnlinked: row.metadata.taskArtifactAllocatedBytesUnlinked };
            }
            if (!result.files) throw Error("Task artifact retirement made no positive progress");
            allowPartial = true;
          }
          throw Error("Task artifact retirement exceeded its original inventory bound");
        }, { privateScope: true });
      });
    });
  }

  async prune(input) {
    if (input.candidate?.kind === "explicit-technical-artifact-disposal-v1") {
      if (!this.disposal) return { status: "unknown", reason: "technical-disposal-owner-unavailable" };
      return this.disposal.prune(input);
    }
    try {
      const result = await withTaskOperationTiming({ operationId: input.operationId,
        record: this.recordTiming }, () => this.#effect(input));
      return result.status === "retained" ? { status: "unknown", reason: result.reason } : result;
    }
    catch (error) { return { status: "unknown", reason: "task-git-artifact-original-unresolved:" + error.message }; }
  }

  async reconcile(input) { return this.prune(input); }
}
