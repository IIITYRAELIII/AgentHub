import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { taskRepositoryKey, taskGitIdentityHash } from "../../domain/task-git-reference.mjs";
import { MaintenanceOperationStore } from "../persistence/maintenance-operation-store.mjs";
import { withInterprocessLocks } from "../process/interprocess-lock.mjs";
import { nativeCaptureRetirementEvidence } from "../persistence/native-capture-retirement-evidence.mjs";
import { inventoryNativeCapture, nativePhysicalIdentity } from "./native-capture-inventory.mjs";
import { measureNativeCaptureAllocation, retireSealedNativeCapture } from "./sealed-native-capture.mjs";
import { withSealedRuntimeExecutor } from "./sealed-runtime-executor.mjs";
import { assertPlainIsolationPath } from "./preparation-git-isolation.mjs";
import { assertOwnedLinkedCheckout, RELEASE_WORKTREE_KIND, sameReleasePath } from "./release-worktree.mjs";
import { assertTechnicalGroupProcessQuiescent } from "../process/technical-disposal-processes.mjs";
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
const kind = "release-selected-repository-retirement-v1";
const ownerId = "release-selected-repository";

async function directory(root) {
  const info = await lstat(root, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error("Selected repository directory redirected");
  return nativePhysicalIdentity(info);
}

async function metadata(file) {
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 8n * 1024n ** 2n) {
    throw Error("Selected repository metadata custody unavailable");
  }
  const bytes = await readFile(file), after = await lstat(file, { bigint: true });
  if (BigInt(bytes.length) !== before.size
      || ["dev", "ino", "size", "mtimeNs", "ctimeNs", "birthtimeNs", "nlink"].some(key => before[key] !== after[key])) {
    throw Error("Selected repository metadata changed");
  }
  return { value: JSON.parse(bytes), sha256: hash(bytes) };
}


function sharedClosePaths(layout, captureId) {
  if (!/^[a-f0-9]{24}$/u.test(captureId)) throw Error("Invalid shared Accept capture ID");
  const capture = path.join(layout.root, "native-merges", captureId);
  return { capture, repository: path.join(capture, "repository"), journal: path.join(capture, "merge.json") };
}

async function sharedCloseJournal(layout, task, captureId) {
  const paths = sharedClosePaths(layout, captureId);
  await assertPlainIsolationPath(paths.capture);
  const journal = await metadata(paths.journal);
  const { identity, objectStorage, merges, head } = journal.value;
  const [selected] = identity?.tasks ?? [];
  if (journal.value.version !== 1 || identity?.policy !== "main-selected-git-merge-v1"
      || identity.workspaceId !== task.workspaceId || identity.commonGitAppend?.taskId !== task.id
      || identity.tasks.length !== 1 || selected?.taskId !== task.id
      || hash(JSON.stringify(identity, null, 2) + "\n").slice(0, 24) !== captureId
      || objectStorage?.kind !== RELEASE_WORKTREE_KIND || !path.isAbsolute(objectStorage.gitDir ?? "")
      || !sameReleasePath(path.dirname(objectStorage.gitDir), path.join(layout.receipt.plan.primaryGitCommonDir, "worktrees"))
      || journal.value.next !== 1 || journal.value.conflict || journal.value.merging || journal.value.provisioningObjects
      || journal.value.reuseIntent || journal.value.reuseTransportIntent
      || merges?.length !== 1 || merges[0].resolved !== true || merges[0].taskId !== task.id
      || merges[0].resultCommit !== selected.resultCommit || merges[0].commit !== head || !/^[a-f0-9]{40}$/u.test(head)) return null;
  return { ...paths, head, gitDir: objectStorage.gitDir, journalSha256: journal.sha256,
    reason: "Agent Hub PreRelease conflict " + taskGitIdentityHash(identity) };
}

// Physical target pins are written to the original Close intent by its caller.
// The legacy standalone owner and its explicit archive disposition stay separate.
export async function planSharedReleaseCopiesForClose({ layout, task, repositoryRoot }) {
  const nativeRoot = path.join(layout.root, "native-merges");
  await assertPlainIsolationPath(nativeRoot);
  const entries = await readdir(nativeRoot, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const copies = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{24}$/u.test(entry.name)) continue;
    try {
      const paths = sharedClosePaths(layout, entry.name);
      const root = await directory(paths.repository).catch(missing);
      if (!root) continue; // Direct object-only Accept has no checkout.
      const candidate = await sharedCloseJournal(layout, task, entry.name);
      if (!candidate) continue;
      await assertPlainIsolationPath(candidate.repository);
      await assertPlainIsolationPath(candidate.gitDir);
      const lock = await lstat(path.join(candidate.gitDir, "locked"));
      if (!lock.isFile() || lock.isSymbolicLink()
          || (await readFile(path.join(candidate.gitDir, "locked"), "utf8")).trim() !== candidate.reason) continue;
      copies.push({ repositoryRoot, captureId: entry.name, journalSha256: candidate.journalSha256,
        migrationDigest: layout.receipt.digest, root, gitDir: candidate.gitDir, registration: await directory(candidate.gitDir) });
    } catch {
      // A foreign, changing or incomplete capture has no automatic disposition.
    }
  }
  return copies;
}

async function worktreeCommits(gitDir, head) {
  const object = /^[a-f0-9]{40}$/u;
  const commits = new Set([head]);
  const originalFile = path.join(gitDir, "ORIG_HEAD");
  const originalInfo = await lstat(originalFile).catch(missing);
  if (originalInfo && (!originalInfo.isFile() || originalInfo.isSymbolicLink() || originalInfo.size > 64)) {
    throw Error("Shared Accept original HEAD is unavailable");
  }
  const original = originalInfo ? await readFile(originalFile, "utf8") : null;
  if (original !== null) {
    if (!object.test(original.trim())) throw Error("Shared Accept original HEAD is invalid");
    commits.add(original.trim());
  }
  const file = path.join(gitDir, "logs", "HEAD");
  await assertPlainIsolationPath(path.dirname(file));
  const info = await lstat(file).catch(missing);
  if (info) {
    if (!info.isFile() || info.isSymbolicLink() || info.size > 512 * 1024) throw Error("Shared Accept HEAD log is unavailable");
    for (const line of (await readFile(file, "utf8")).split(/\r?\n/u).filter(Boolean)) {
      const pair = line.split(" ", 2);
      if (pair.length !== 2 || !pair.every(oid => object.test(oid))) throw Error("Shared Accept HEAD log is invalid");
      for (const oid of pair) if (oid !== "0".repeat(40)) commits.add(oid);
    }
  }
  return [...commits];
}

export async function retireSharedReleaseCopyForClose({ layout, task, target, gitAt, assertCurrent, assertUnpinned }) {
  const owned = await sharedCloseJournal(layout, task, target.captureId);
  if (!owned || owned.journalSha256 !== target.journalSha256 || layout.receipt.digest !== target.migrationDigest
      || !sameReleasePath(owned.gitDir, target.gitDir)) throw Error("Shared Accept Close authority changed");
  const { repository, gitDir, head, reason } = owned;
  const primaryRoot = target.repositoryRoot;
  const commonDir = layout.receipt.plan.primaryGitCommonDir;
  const present = async () => ({ root: await directory(repository).catch(missing), registration: await directory(gitDir).catch(missing) });
  const assertAdmitted = async () => {
    await assertCurrent();
    await assertPlainIsolationPath(repository);
    await assertPlainIsolationPath(gitDir);
    const fresh = await sharedCloseJournal(layout, task, target.captureId);
    if (fresh?.journalSha256 !== target.journalSha256) throw Error("Shared Accept journal changed");
    const physical = await present();
    if (physical.root && !equal(physical.root, target.root)
        || physical.registration && !equal(physical.registration, target.registration)) throw Error("Shared Accept worktree was replaced");
    return physical;
  };
  const initial = await assertAdmitted();
  if (!initial.root && !initial.registration) return "already-removed";
  if (!initial.root || !initial.registration) throw Error("Shared Accept worktree removal is incomplete");

  const git = (args, options) => gitAt(repository, args, options);
  const primaryGit = (args, options) => gitAt(primaryRoot, args, options);
  const lockFile = path.join(gitDir, "locked");
  const locked = await lstat(lockFile).catch(missing);
  if (!sameReleasePath(await assertOwnedLinkedCheckout({ root: repository, primaryRoot, commonDir, reason,
    gitAt, allowUnlocked: locked === null }), gitDir)) throw Error("Shared Accept linked registration changed");

  // A linked capture has no independent object store. Retain private Git state,
  // in-progress operations, ignored files and unanchored HEAD/reflog commits.
  for (const name of ["objects", "config.worktree", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "AUTO_MERGE",
    "rebase-apply", "rebase-merge", "sequencer", "index.lock", "HEAD.lock", "packed-refs"]) {
    if (await lstat(path.join(gitDir, name)).catch(missing)) throw Error("Shared Accept has private or unfinished Git state");
  }
  const refs = path.join(gitDir, "refs");
  await assertPlainIsolationPath(refs);
  if ((await readdir(refs).catch(error => { if (error.code === "ENOENT") return []; throw error; })).length) {
    throw Error("Shared Accept has private worktree refs");
  }
  if ((await readFile(path.join(gitDir, "HEAD"), "utf8")).trim() !== head
      || await git(["rev-parse", "HEAD^{commit}"]) !== head
      || await git(["status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching"])) {
    throw Error("Shared Accept has uncommitted or different work");
  }
  const commits = await worktreeCommits(gitDir, head);
  if (await primaryGit(["rev-list", "--max-count=1", "--stdin"], { input: [
    ...commits, "^refs/heads/PreRelease", "^refs/heads/main", "",
  ].join("\n") })) throw Error("Shared Accept contains unanchored Git commits");

  await assertUnpinned(repository);
  await assertTechnicalGroupProcessQuiescent(repository);
  await assertAdmitted();
  const currentLock = await lstat(lockFile).catch(missing);
  if (Boolean(currentLock) !== Boolean(locked) || (currentLock
      && (!currentLock.isFile() || currentLock.isSymbolicLink() || (await readFile(lockFile, "utf8")).trim() !== reason))) {
    throw Error("Shared Accept worktree lock changed");
  }
  try {
    if (currentLock) await primaryGit(["worktree", "unlock", "--", repository]);
    // Git enforces the final cleanliness check again when it removes the exact
    // worktree. The primary HEAD, index, shared objects and refs stay untouched.
    if ((await readFile(path.join(gitDir, "HEAD"), "utf8")).trim() !== head
        || !equal(await worktreeCommits(gitDir, head), commits)
        || await git(["status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching"])) {
      throw Error("Shared Accept changed before removing its worktree");
    }
    await primaryGit(["worktree", "remove", "--", repository], { timeoutMs: 120_000 });
  } catch (error) {
    const current = await assertAdmitted();
    if (!current.root && !current.registration) return "removed";
    if (current.root && current.registration && !await lstat(lockFile).catch(missing)) {
      await primaryGit(["worktree", "lock", "--reason", reason, "--", repository]);
    }
    throw error;
  }
  const remaining = await assertAdmitted();
  if (remaining.root || remaining.registration) throw Error("Shared Accept removal lacks physical readback");
  return "removed";
}

// Explicit technical-copy disposition only. It neither certifies the old
// generated head nor adopts an existing native-dev retirement original.
export class ReleaseSelectedRepositoryRetention {
  id = ownerId;
  reconcileInBackground = false;

  constructor({ dataDir, taskBoard, readOriginal, readGeneration, withOwnedRepository,
    assertSourceUnpinned, recordTiming, readTaskEvidence = nativeCaptureRetirementEvidence,
    store = new MaintenanceOperationStore({ dataDir }), retire = retireSealedNativeCapture,
    measure = measureNativeCaptureAllocation, isStopping = () => false }) {
    for (const port of [readOriginal, readGeneration, withOwnedRepository, assertSourceUnpinned, recordTiming, readTaskEvidence]) {
      if (typeof port !== "function") throw TypeError("Selected repository retention requires owning ports");
    }
    Object.assign(this, { dataDir, taskBoard, readOriginal, readGeneration, withOwnedRepository,
      assertSourceUnpinned, recordTiming, readTaskEvidence, store, retire, measure, isStopping });
    this.root = path.join(dataDir, "release-repositories");
  }

  // No name/age discovery or automatic legacy adoption. The operational caller
  // supplies one hash-bound literal disposition through runApproved.
  async list() { return { items: [], done: true }; }

  async withRetainedArchive({ operationId, candidate }, consume) {
    const row = this.store.getReadonly(operationId);
    if (!row || row.kind !== "storage-retention" || row.metadata.owner !== this.id
        || !equal(row.metadata.candidate, candidate) || !row.metadata.admitted
        || !row.metadata.selectedArchive || typeof consume !== "function") {
      throw Error("Exact selected repository archive original required");
    }
    const taskIds = row.metadata.binding.authority.tasks.map(task => task.taskId);
    return this.withOwnedRepository(candidate, taskIds, ({ objects }) => objects.withArchiveLease(row.metadata.selectedArchive, fresh => {
      if (!equal(fresh.manifest.binding.retirement, row.metadata.binding)
          || hash(JSON.stringify(fresh.manifest.binding.state)) !== row.metadata.binding.authority.stateSha256) {
        throw Error("Selected historical archive context changed");
      }
      return consume(fresh);
    }));
  }

  async #publication(candidate, state) {
    const selected = candidate.disposition.publication;
    const proof = await this.readGeneration(selected.operationId, selected.generation);
    if (!proof || proof.kind || !proof.completedAt || proof.operationId !== selected.operationId
        || proof.generation !== selected.generation) throw Error("Selected source publication is not completed");
    const candidates = proof.candidates.filter(item => samePath(item.repositoryRoot, candidate.repositoryRoot));
    if (candidates.length !== 1) throw Error("Selected source publication repository is ambiguous");
    const published = candidates[0], generationRoot = published.generationRoot;
    if (!/^[a-f0-9]{40}$/u.test(published.commit ?? "") || !/^[a-f0-9]{64}$/u.test(published.manifestHash ?? "")
        || !generationRoot || !samePath(generationRoot, path.join(this.dataDir, "release-gens", path.basename(generationRoot)))
        || !/^[a-f0-9]{24}$/u.test(path.basename(generationRoot))
        || !samePath(published.releaseRoot, path.join(generationRoot, "release-repositories", candidate.repositoryKey, "repository"))) {
      throw Error("Selected source publication path is foreign");
    }
    return withInterprocessLocks([path.join(this.dataDir, "locks", `release-generation-${path.basename(generationRoot)}`)], async lease => {
      await lease.assertOwned();
      if (!equal(await this.readGeneration(selected.operationId, selected.generation), proof)) throw Error("Selected source generation changed");
      const result = await this.#publicationMetadata(candidate, state, proof, published);
      await lease.assertOwned();
      return result;
    }, { timeoutMs: 250 });
  }

  async #publicationMetadata(candidate, state, proof, published) {
    const generationRoot = published.generationRoot;
    const selected = candidate.disposition.publication;
    const owner = path.dirname(published.releaseRoot);
    const liveCheckpoint = await lstat(path.join(owner, "checkpoint.json")).catch(missing);
    const archiveRoot = path.join(this.dataDir, "release-generation-evidence", path.basename(generationRoot));
    const evidenceRoot = liveCheckpoint ? owner : archiveRoot;
    for (const root of [path.dirname(evidenceRoot), evidenceRoot, path.join(evidenceRoot, "evidence")]) await directory(root);
    const identity = await metadata(path.join(liveCheckpoint ? generationRoot : archiveRoot, "identity.json"));
    const generation = identity.value;
    if (generation.schemaVersion !== 1 || generation.operationId !== selected.operationId
        || generation.generation !== selected.generation || !samePath(generation.repositoryRoot, candidate.repositoryRoot)
        || generation.identitySha256 !== hash(`${generation.operationId}:${generation.generation}:${generation.repositoryRoot}`)
        || generation.identitySha256.slice(0, 24) !== path.basename(generationRoot)) {
      throw Error("Selected publication original generation identity changed");
    }
    const checkpoint = await metadata(path.join(evidenceRoot, "checkpoint.json"));
    const manifest = await metadata(path.join(evidenceRoot, "evidence", published.manifestHash + ".json"));
    if (checkpoint.value.phase !== "frozen" || checkpoint.value.preReleaseHead !== published.commit
        || checkpoint.value.manifestHash !== published.manifestHash || manifest.sha256 !== published.manifestHash
        || manifest.value.compositionPolicy !== "main-selected-git-merge-v1"
        || manifest.value.workspaceId !== state.identity.workspaceId
        || !samePath(manifest.value.primaryRoot, candidate.repositoryRoot)
        || !samePath(manifest.value.releaseRoot, published.releaseRoot)
        || manifest.value.publication?.head !== published.commit) throw Error("Selected source raw publication binding changed");
    for (const task of state.identity.tasks) {
      const matches = manifest.value.tasks.filter(item => item.taskId === task.taskId);
      if (matches.length !== 1 || matches[0].resultCommit !== task.resultCommit
          || matches[0].baseCommit !== task.baseCommit) throw Error("Historical selected source is not published");
    }
    return { proof, identitySha256: identity.sha256, checkpointSha256: checkpoint.sha256,
      manifestSha256: manifest.sha256, metadataSource: liveCheckpoint ? "live-generation" : "normal-generation-archive" };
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

  async #owned(candidate, action) {
    if (candidate?.kind !== kind || !/^[a-f0-9]{24}$/u.test(candidate.captureId ?? "")
        || candidate.repositoryKey !== taskRepositoryKey(candidate.repositoryRoot ?? "")
        || candidate.id !== candidate.repositoryKey + ":" + candidate.captureId + ":repository"
        || candidate.disposition?.kind !== "retired-selected-technical-copy-v1"
        || !candidate.disposition.originalOperationId || !candidate.disposition.publication) return retained("unknown-selected-repository");
    const owner = path.join(this.root, candidate.repositoryKey), capture = path.join(owner, "native-merges", candidate.captureId);
    const repository = path.join(capture, "repository"), stateFile = path.join(capture, "merge.json");
    for (const root of [this.root, owner, path.dirname(capture), capture]) await directory(root);
    const journal = await metadata(stateFile), state = journal.value, identity = state.identity;
    if (state.version !== 1 || identity?.policy !== "main-selected-git-merge-v1"
        || hash(JSON.stringify(identity, null, 2) + "\n").slice(0, 24) !== candidate.captureId
        || !Array.isArray(identity.tasks) || !identity.tasks.length || identity.tasks.length > 256
        || new Set(identity.tasks.map(task => task.taskId)).size !== identity.tasks.length
        || state.next !== identity.tasks.length || state.merges?.length !== state.next
        || state.conflict || state.merging || state.provisioningObjects || state.reuseIntent || state.reuseTransportIntent
        || state.head !== state.merges.at(-1)?.commit
        || !state.merges.every((step, index) => step.taskId === identity.tasks[index].taskId
          && step.resultCommit === identity.tasks[index].resultCommit)) return retained("selected-repository-not-completed");
    return this.withOwnedRepository(candidate, identity.tasks.map(task => task.taskId), async scope => {
      const assertAuthority = async () => {
        await scope.lease.assertOwned();
        for (const root of [this.root, owner, path.dirname(capture), capture]) await directory(root);
        if (this.isStopping() || (await metadata(stateFile)).sha256 !== journal.sha256) throw Error("Selected repository authority changed");
        const checkpointFile = path.join(owner, "checkpoint.json");
        const checkpoint = await lstat(checkpointFile).catch(missing) ? await metadata(checkpointFile) : null;
        if (checkpoint?.value.planRevision === identity.planRevision) throw Error("Selected repository is the current checkpoint source");
        const original = await this.readOriginal(candidate.disposition.originalOperationId);
        const accepted = original?.result;
        if (original?.requestId !== candidate.disposition.originalOperationId
            || original.status !== "succeeded" || original.operationStatus !== "succeeded"
            || original.receiptState !== "succeeded" || !original.completedAtMs
            || original.taskExecution?.arguments?.status !== "awaiting_implementation"
            || accepted?.releaseCandidate?.status !== "prepared"
            || accepted.releaseCandidate.planRevision !== identity.planRevision
            || original.taskExecution.taskId !== accepted.id || accepted.releaseIntegration?.taskId !== accepted.id
            || !identity.tasks.some(task => task.taskId === accepted.id
              && task.resultCommit === accepted.releaseIntegration?.resultCommit)) {
          throw Error("Selected repository lacks its exact terminal preparation original");
        }
        const tasks = identity.tasks.map(item => {
          const task = this.taskBoard.task(item.taskId);
          if (task?.status !== "done" || task.workflowStatus !== "done" || !task.completedAt) throw Error("Selected Task is not completed");
          const required = item.taskId === accepted.id ? original.requestId : candidate.disposition.taskOriginals?.[item.taskId];
          if (!required) throw Error("Selected Task canonical original is missing");
          return { taskId: item.taskId, revision: task.revision,
            evidence: this.readTaskEvidence(this.dataDir, item.taskId, required) };
        });
        const publication = await this.#publication(candidate, state);
        const borrowers = await this.#borrowers(candidate, repository);
        await this.assertSourceUnpinned(repository);
        await scope.lease.assertOwned();
        return { journalSha256: journal.sha256, stateSha256: hash(JSON.stringify(state)),
          originalSha256: hash(JSON.stringify(original)), tasks, publication, borrowers };
      };
      const authority = await assertAuthority();
      const current = () => measureTaskOperation("native-retire:current", async () => {
        if (!equal(await assertAuthority(), authority)) throw Error("Selected repository mutable proof changed");
      });
      return action({ ...scope, repository, state, authority, current });
    });
  }

  async #preview(owned) {
    const { repository, state, objects, git } = owned;
    for (const relative of [".git", ".git/objects"]) await directory(path.join(repository, relative));
    for (const relative of [".git/objects/info/alternates", ".git/objects/info/http-alternates", ".git/shallow",
      ".git/info/grafts", ".git/commondir", ".git/worktrees"]) {
      if (await lstat(path.join(repository, relative)).catch(missing)) throw Error("Selected repository history or worktrees are borrowed");
    }
    if (await git(["rev-parse", "--is-shallow-repository"]) !== "false"
        || !samePath(await realpath(await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])), await realpath(path.join(repository, ".git")))
        || !samePath(await realpath(await git(["rev-parse", "--show-toplevel"])), await realpath(repository))
        || /^(extensions\.partialclone|remote\..*\.promisor)=/imu.test(await git(["config", "--local", "--list"]))
        || await git(["rev-parse", "HEAD^{commit}"]) !== state.head
        || await git(["status", "--porcelain=v1", "--untracked-files=all", "--ignored"])) {
      throw Error("Selected repository is not its independent completed clean original");
    }
    let shared = false;
    if (state.objectStorage) {
      const identityHash = taskGitIdentityHash({ repository, identityHash: taskGitIdentityHash(state.identity) });
      await objects.assertConsumer({ repository, identityHash, storage: state.objectStorage,
        inputs: [...new Set([state.identity.baseCommit, ...state.identity.tasks.map(task => task.resultCommit)])] });
      shared = true;
    }
    const inventory = await inventoryNativeCapture(repository, { allowSharedObjects: shared });
    const allocation = await this.measure([repository]);
    await owned.current();
    return { status: "eligible", inventory, binding: { kind, authority: owned.authority,
      root: inventory.root, inventorySha256: hash(JSON.stringify(inventory)), allocation } };
  }

  async preview({ candidate }) {
    try { return await this.#owned(candidate, async owned => {
      const preview = await this.#preview(owned);
      return { status: preview.status, binding: preview.binding };
    }); } catch (error) { return retained("selected-repository-proof-unavailable:" + error.message); }
  }

  async #patch(row, patch) {
    const changed = await this.store.runRestartMutation(() => this.store.transition(row.operationId, patch, { expectedRevision: row.revision }));
    if (!changed.applied) throw Error("Selected retirement original CAS changed");
    return changed.operation;
  }

  async #effect(input) {
    return this.#owned(input.candidate, async owned => {
      let row = this.store.getReadonly(input.operationId);
      if (!row || !["running", "reconciling"].includes(row.status) || row.metadata.owner !== this.id || !row.metadata.admitted
          || !equal(row.metadata.candidate, input.candidate) || !equal(row.metadata.binding, input.binding)
          || !equal(owned.authority, input.binding.authority)) throw Error("Selected retirement original binding changed");
      let archive = row.metadata.selectedArchive;
      if (!archive) {
        const preview = await this.#preview(owned);
        if (!equal(preview.binding, input.binding)) throw Error("Selected retirement preview changed");
        const request = { sourceRoot: owned.repository, binding: { retirement: input.binding, state: owned.state },
          inventory: preview.inventory, assertCurrent: owned.current };
        const intent = owned.objects.archiveIntent(request);
        if (row.metadata.selectedArchiveIntent && !equal(row.metadata.selectedArchiveIntent, intent)) throw Error("Selected archive intent changed");
        if (!row.metadata.selectedArchiveIntent) row = await this.#patch(row, { phase: "archive-intent", metadata: { selectedArchiveIntent: intent } });
        const archived = await measureTaskOperation("native-retire:archive-intake", () => owned.objects.archive(request));
        archive = archived.archive;
        row = await this.#patch(row, { phase: "archive-confirmed", metadata: { selectedArchive: archive } });
      }
      return owned.objects.withArchiveLease(archive, async fresh => {
        if (!equal(fresh.manifest.binding.retirement, input.binding) || !equal(fresh.manifest.binding.state, owned.state)) {
          throw Error("Selected full archive binding changed");
        }
        const plan = fresh.manifest.inventory, bytes = Buffer.from(JSON.stringify(plan)), digest = hash(bytes);
        if (digest !== input.binding.inventorySha256 || !equal(plan.root, input.binding.root)) throw Error("Selected full inventory changed");
        const parent = path.join(this.dataDir, "native-git-objects", "proofs");
        await mkdir(parent, { recursive: true }); await directory(parent);
        const file = path.join(parent, digest + ".json");
        const handle = await open(file, "wx").catch(async error => {
          if (error.code !== "EEXIST") throw error;
          if (!(await readFile(file)).equals(bytes)) throw Error("Selected deletion plan changed");
          return null;
        });
        if (handle) { try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); } }
        const planInfo = await lstat(file);
        if (!planInfo.isFile() || planInfo.isSymbolicLink() || planInfo.nlink !== 1) throw Error("Selected deletion plan redirected");
        let allowPartial = row.metadata.selectedPruningIntent === digest;
        if (!allowPartial) row = await this.#patch(row, { phase: "selected-pruning", metadata: { selectedPruningIntent: digest } });
        return withSealedRuntimeExecutor(async () => {
          // Finite by the admitted file/directory inventory. Every positive
          // native reply commits on this SAME original before another call.
          const limit = plan.files.length + plan.directories.length + 1;
          for (let batch = 0; batch < limit; batch++) {
            await owned.current();
            const latest = this.store.getReadonly(row.operationId);
            if (!equal(latest, row)) throw Error("Selected retirement original fenced");
            const present = await lstat(owned.repository, { bigint: true }).catch(missing);
            if (!present) {
              if (!allowPartial) throw Error("Selected repository absent before original intent");
              return { status: "already-removed", files: 0, logicalBytes: 0 };
            }
            if (!equal(nativePhysicalIdentity(present), input.binding.root)) throw Error("Selected retirement root replaced");
            const result = await this.retire(owned.repository, file, digest, { allowPartial,
              onProducerClose: joined => recordTaskOperationTiming("native-retire:producer-close", joined) });
            if (!["complete", "partial"].includes(result.status) || !Number.isSafeInteger(result.files)
                || result.files < 0 || result.files > 64
                || !["logicalBytes", "allocatedBytesUnlinked", "sharedObjectsUnlinked"]
                  .every(key => Number.isSafeInteger(result[key]) && result[key] >= 0)) throw Error("Selected native outcome unknown");
            row = await this.#patch(row, { phase: "selected-pruning", metadata: {
              selectedBatchSequence: (row.metadata.selectedBatchSequence ?? 0) + 1,
              selectedLastResult: result,
              selectedFilesRemoved: (row.metadata.selectedFilesRemoved ?? 0) + result.files,
              selectedLogicalBytesRemoved: (row.metadata.selectedLogicalBytesRemoved ?? 0) + result.logicalBytes,
              selectedAllocatedBytesUnlinked: (row.metadata.selectedAllocatedBytesUnlinked ?? 0) + result.allocatedBytesUnlinked,
            } });
            recordTaskOperationTiming("native-retire:batch", { batchSequence: row.metadata.selectedBatchSequence,
              candidateHash: hash(JSON.stringify(input.candidate)), outcome: result.status,
              files: result.files, allocatedBytesUnlinked: result.allocatedBytesUnlinked });
            if (result.status === "complete") {
              if (await lstat(owned.repository).catch(missing)) throw Error("Selected retirement completion remains present");
              return { ...result, status: "removed", totalFiles: row.metadata.selectedFilesRemoved,
                logicalBytes: row.metadata.selectedLogicalBytesRemoved,
                allocatedBytesUnlinked: row.metadata.selectedAllocatedBytesUnlinked };
            }
            if (!result.files) throw Error("Selected retirement made no positive progress");
            allowPartial = true;
          }
          throw Error("Selected retirement exceeded its original inventory bound");
        }, { privateScope: true });
      });
    });
  }

  async prune(input) {
    try {
      const result = await withTaskOperationTiming({ operationId: input.operationId,
        record: this.recordTiming }, () => this.#effect(input));
      return result.status === "retained" ? { status: "unknown", reason: result.reason } : result;
    }
    catch (error) { return { status: "unknown", reason: "selected-repository-original-unresolved:" + error.message }; }
  }

  async reconcile(input) { return this.prune(input); }
}
