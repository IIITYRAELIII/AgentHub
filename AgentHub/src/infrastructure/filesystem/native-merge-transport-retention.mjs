import { createHash } from "node:crypto";
import { lstat, open, readFile, readdir, realpath, statfs } from "node:fs/promises";
import path from "node:path";
import { deleteSealedTransport } from "./sealed-transport-delete.mjs";
import { bindBundleHeads, readBundleHeads, bundleHeadsAnchored } from "./retained-bundle-heads.mjs";
import { NativeCaptureRetirement, nativeCaptureCandidate } from "./native-capture-retirement.mjs";
import { AUTOMATIC_NATIVE_DISPOSAL, automaticNativeCandidate, readAutomaticNativeCapture } from "./native-automatic-disposal.mjs";
import { TechnicalArtifactDisposal } from "./technical-artifact-disposal.mjs";
import { withoutGithubAccountEnvironment } from "./github-git-profile.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const absent = error => { if (error?.code === "ENOENT") return null; throw error; };
const retained = reason => ({ status: "retained", reason });
const ambientHistory = (environment = process.env) => ["GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_SHALLOW_FILE",
  "GIT_REPLACE_REF_BASE", "GIT_GRAFT_FILE", "GIT_COMMON_DIR", "GIT_DIR", "GIT_WORK_TREE",
  "GIT_INDEX_FILE", "GIT_NAMESPACE", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"].some(key => environment[key]);

async function plain(target, directory = true) {
  const info = await lstat(target, { bigint: true });
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) throw new Error("transport-plain-path-required");
  return info;
}

// Reachability through Git does not prove that its object files are stored
// locally. Inspect directory metadata only, without opening pack or loose data.
async function assertPlainObjectStorage(gitDir) {
  const pending = [path.join(gitDir, "objects")];
  while (pending.length) {
    const directory = pending.pop();
    await plain(directory);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        pending.push(path.join(directory, entry.name));
      } else if (!entry.isFile() || entry.isSymbolicLink()) {
        throw new Error("orphan-transport-object-storage-redirected");
      }
    }
  }
}

async function stateAt(root) {
  const file = path.join(root, "merge.json");
  const info = await plain(file, false);
  if (info.nlink !== 1n || info.size > 256n * 1024n) throw new Error("transport-state-budget");
  const bytes = await readFile(file);
  if (BigInt(bytes.length) !== info.size) throw new Error("transport-state-changed");
  return { state: JSON.parse(bytes), hash: digest(bytes) };
}

async function bundleAt(file) {
  const info = await plain(file, false).catch(absent);
  if (!info) return null;
  if (info.nlink !== 1n) throw new Error("transport-hardlink-retained");
  if (info.size > 8n * 1024n ** 3n) throw new Error("transport-unit-size-budget");
  const handle = await open(file, "r");
  try {
    const before = await handle.stat({ bigint: true });
    const sha = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) sha.update(chunk);
    const after = await handle.stat({ bigint: true });
    if (["dev", "ino", "size", "mtimeNs", "ctimeNs", "nlink"].some(k => before[k] !== after[k] || before[k] !== info[k])) {
      throw new Error("transport-file-changed");
    }
    return { dev: String(info.dev), ino: String(info.ino), size: String(info.size), sha256: sha.digest("hex") };
  } finally { await handle.close(); }
}

async function freeBytes(root) {
  try { const info = await statfs(root, { bigint: true }); return String(info.bavail * info.bsize); }
  catch { return null; }
}

// Legacy transport bindings keep their exact bundle-only effect. The distinct
// :repository resource delegates archive-first retirement under the SAME owner.
// Task branches/journals/results are never removed by either resource.
export class NativeMergeTransportRetention {
  id = "native-merge-transport";

  limitToOneBatchPerPass(candidate) {
    return candidate.kind === AUTOMATIC_NATIVE_DISPOSAL && candidate.resource === "repository";
  }

  constructor({ dataDir, taskBoard, taskGitWorkspaces, gitAt, deleteTransport = deleteSealedTransport,
    isStopping = () => false, readGeneration, platform = process.platform, automaticOwner, disposalPorts } = {}) {
    Object.assign(this, { root: path.join(dataDir, "task-native-merges"), dataDir, taskBoard, taskGitWorkspaces,
      gitAt, deleteTransport, isStopping, platform, automaticOwner });
    this.captureRetirement = new NativeCaptureRetirement({ dataDir, taskBoard, taskGitWorkspaces, gitAt, isStopping, readGeneration });
    if (automaticOwner) this.automaticDisposal = new TechnicalArtifactDisposal({ dataDir,
      store: this.captureRetirement.store, isStopping, automaticOwner, ...disposalPorts });
  }

  async list({ after, limit }) {
    const root = await lstat(this.root).catch(absent);
    if (!root) return { items: [], done: true };
    if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("transport-root-not-plain");
    // Only this owner's flat capture names; no recursive walk or Task/history scan.
    const names = (await readdir(this.root)).filter(n => /^[a-f0-9]{24}$/u.test(n));
    const items = names.flatMap(id => [{ id, cursor: id }, nativeCaptureCandidate(id),
      ...(this.automaticOwner && this.platform === "win32" ? [automaticNativeCandidate(id, "repository"),
        automaticNativeCandidate(id, "transport")] : [])])
      .filter(item => !after || item.cursor > after).sort((a, b) => a.cursor.localeCompare(b.cursor));
    return { items: items.slice(0, limit), done: items.length <= limit };
  }

  async #owned(candidate, action, { requireBundle = false } = {}) {
    if (!/^[a-f0-9]{24}$/u.test(candidate?.id)) return retained("unknown-capture");
    await plain(this.root);
    const root = path.join(this.root, candidate.id);
    await plain(root);
    const first = await stateAt(root);
    const identity = first.state?.identity;
    if (first.state.version !== 1 || identity?.policy !== "native-dev-merge-v1"
        || !/^[a-f0-9-]{36}$/u.test(identity.taskId ?? "")
        || digest(JSON.stringify(identity)).slice(0, 24) !== candidate.id) return retained("unknown-capture");
    return this.taskGitWorkspaces.withTaskLock(identity.taskId, async lease => {
      await lease.assertOwned();
      if (this.isStopping()) return retained("runtime-stopping");
      await plain(this.root); await plain(root);
      const current = await stateAt(root);
      if (current.hash !== first.hash) return retained("capture-changed");
      const task = this.taskBoard.task(identity.taskId);
      if (task?.workflowStatus !== "done" || task.status !== "done" || !task.completedAt
          || !task.gitReferences?.length) return retained("task-not-completed");
      const state = current.state;
      if (state.next !== 1 || state.merges?.length !== 1 || state.conflict || state.merging
          || state.merges[0].taskId !== identity.taskId || state.merges[0].resultCommit !== identity.resultCommit) {
        return retained("merge-incomplete");
      }
      const repository = path.join(root, "repository");
      if (requireBundle && !await lstat(path.join(root, "source.bundle")).catch(absent)) return retained("transport-absent");
      if (!await lstat(repository).catch(absent)) {
        return this.#orphan({ root, repository, state, stateHash: current.hash, task, lease }, action);
      }
      const publication = await this.taskGitWorkspaces.cleanupPreview(identity.taskId, {
        gitReferences: task.gitReferences, squashAbsorbedBy: task.squashAbsorbedBy,
      });
      if (publication.dirty || publication.unpublished.length
          || !publication.gitReferences.length || publication.gitReferences.some(r => !r.publishedRevision || !r.publicationGeneration)) {
        return retained("publication-or-work-pinned");
      }
      await plain(repository); await plain(path.join(repository, ".git"));
      await plain(path.join(repository, ".git", "objects"));
      await plain(path.join(repository, ".git", "objects", "info"));
      if (await lstat(path.join(repository, ".git", "objects", "info", "alternates")).catch(absent)) return retained("borrowed-objects");
      const git = (args, options) => this.gitAt(repository, args, { ...options, lease });
      if ((await realpath(path.resolve(await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])))).toLowerCase()
            !== (await realpath(path.join(repository, ".git"))).toLowerCase()
          || await git(["rev-parse", "--is-shallow-repository"]) !== "false"
          || await git(["rev-parse", "HEAD^{commit}"]) !== state.head
          || await git(["status", "--porcelain=v1", "--untracked-files=all"])) return retained("capture-work-pinned");
      for (const commit of [identity.before, identity.resultCommit, state.head]) await git(["cat-file", "-e", `${commit}^{commit}`]);
      const bundle = path.join(root, "source.bundle");
      const file = await bundleAt(bundle);
      const assertCurrent = async () => {
        await lease.assertOwned();
        if (this.isStopping() || this.taskBoard.task(identity.taskId)?.revision !== task.revision
            || (await stateAt(root)).hash !== current.hash
            || JSON.stringify(await this.taskGitWorkspaces.cleanupPreview(identity.taskId, {
              gitReferences: task.gitReferences, squashAbsorbedBy: task.squashAbsorbedBy,
            })) !== JSON.stringify(publication)) throw new Error("transport-admission-changed");
      };
      return action({ root, bundle, file, stateHash: current.hash, taskRevision: task.revision,
        publication, git, lease, assertCurrent });
    }, { timeoutMs: 250 });
  }

  async #orphan({ root, repository, state, stateHash, task, lease }, action) {
    const inputs = [state.identity.before, state.identity.resultCommit, state.head];
    if (this.platform !== "win32") return retained("sealed-delete-unavailable");
    if (state.provisioningObjects || state.merges[0].commit !== state.head
        || inputs.some(commit => !/^[a-f0-9]{40}$/u.test(commit ?? "")) || ambientHistory()) {
      return retained("orphan-transport-capture-unproven");
    }
    const bundle = path.join(root, "source.bundle");
    const file = await bundleAt(bundle);
    return this.taskGitWorkspaces.withOrphanNativeTransportSource({ task, root, state, lease }, async source => {
      const { git, authority } = source;
      const assertCurrent = async () => {
        await source.assertCurrent();
        if (ambientHistory() || this.isStopping() || this.taskBoard.task(task.id)?.revision !== task.revision
            || (await stateAt(root)).hash !== stateHash || await lstat(repository).catch(absent)) {
          throw new Error("orphan-transport-custody-changed");
        }
        await assertPlainObjectStorage(authority.gitDir);
        for (const relative of ["objects/info/alternates", "objects/info/http-alternates", "info/grafts", "shallow"]) {
          if (await lstat(path.join(authority.gitDir, relative)).catch(absent)) throw new Error("orphan-transport-history-borrowed");
        }
        if (/^(extensions\.partialclone|remote\..*\.promisor)=/imu.test(await git(["config", "--local", "--list"]))) {
          throw new Error("orphan-transport-history-borrowed");
        }
      };
      await assertCurrent();
      const commitRoots = [authority.publishedRevision, authority.dev].filter(Boolean);
      return action({ root, bundle, file, stateHash, taskRevision: task.revision,
        orphan: authority, commitRoots, captureInputs: inputs, git, lease: source.lease, assertCurrent });
    });
  }

  async #preview(owned) {
    if (!owned.file) return retained("transport-absent");
    if (this.platform !== "win32") return retained("sealed-delete-unavailable");
    const heads = String(await owned.git(["bundle", "list-heads", owned.bundle])).split(/\r?\n/u).filter(Boolean);
    const headBinding = bindBundleHeads(heads);
    if (!headBinding) return retained("bundle-head-budget");
    if (owned.orphan && !await bundleHeadsAnchored(owned.git, heads, {
      commitRoots: owned.commitRoots, additionalCommits: owned.captureInputs,
    })) return retained("bundle-roots-unanchored");
    if (!owned.orphan && headBinding.headsProof && !await this.#wideAnchored(owned, heads)) return retained("bundle-roots-unanchored");
    await owned.git(["bundle", "verify", owned.bundle]);
    const input = `${heads.map(h => h.split(" ")[0]).join("\n")}\n`;
    const objects = String(await owned.git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input })).split(/\r?\n/u);
    if (objects.length !== heads.length || objects.some((entry, i) => !new RegExp(`^${heads[i].split(" ")[0]} (commit|tag|tree|blob)$`, "u").test(entry))) {
      return retained("bundle-objects-unavailable");
    }
    await owned.git(["rev-list", "--objects", "--quiet", "--missing=error", "--stdin"], {
      input,
    });
    await owned.lease.assertOwned();
    const checked = await bundleAt(owned.bundle);
    if (JSON.stringify(checked) !== JSON.stringify(owned.file)) return retained("transport-changed");
    return { status: "eligible", binding: { file: checked, stateHash: owned.stateHash,
      taskRevision: owned.taskRevision, ...(owned.orphan ? { orphan: owned.orphan } : { publication: owned.publication }),
      ...headBinding } };
  }

  async preview({ candidate }) {
    if (candidate?.kind === AUTOMATIC_NATIVE_DISPOSAL) {
      if (!this.automaticDisposal || this.platform !== "win32") return retained("automatic-native-owner-unavailable");
      if (ambientHistory(withoutGithubAccountEnvironment())) return retained("automatic-native-history-redirected");
      if (candidate.resource === "repository") return this.automaticDisposal.preview({ candidate });
      try {
        const capture = await readAutomaticNativeCapture(this.dataDir, candidate);
        if (!capture.info) return retained("transport-absent");
        return await this.automaticOwner(candidate, capture, async ({ current }) => {
          const authority = await current(), file = await bundleAt(capture.target);
          if (!file || JSON.stringify(await current()) !== JSON.stringify(authority)) return retained("transport-changed");
          return { status: "eligible", binding: { kind: AUTOMATIC_NATIVE_DISPOSAL, authority, file } };
        });
      } catch (error) { return retained("automatic-native-proof-unavailable:" + error.message); }
    }
    if (candidate?.kind === "native-capture-retirement-v1") return this.captureRetirement.preview({ candidate });
    try { return await this.#owned(candidate, owned => this.#preview(owned), { requireBundle: true }); }
    catch { return retained("owner-verification-unavailable"); }
  }

  async #wideAnchored(owned, heads) {
    // New wide-list admission cannot depend on ambient/rewritten/borrowed
    // history. Legacy array bindings retain their original identity and route.
    if (["GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_SHALLOW_FILE",
      "GIT_REPLACE_REF_BASE", "GIT_GRAFT_FILE", "GIT_COMMON_DIR", "GIT_DIR", "GIT_WORK_TREE"].some(key => process.env[key])) return false;
    const git = (args, options) => owned.git(["--no-lazy-fetch", "--no-replace-objects", ...args], options);
    if (/^(extensions\.partialclone|remote\..*\.promisor)=/imu.test(await git(["config", "--local", "--list"]))
        || await lstat(path.join(path.dirname(owned.bundle), "repository", ".git", "info", "grafts")).catch(absent)) return false;
    return bundleHeadsAnchored(git, heads);
  }

  async prune({ candidate, binding, operationId }) {
    if (candidate?.kind === AUTOMATIC_NATIVE_DISPOSAL) {
      if (!this.automaticDisposal || this.platform !== "win32") return retained("automatic-native-owner-unavailable");
      if (ambientHistory(withoutGithubAccountEnvironment())) return { status: "unknown", reason: "automatic-native-history-redirected" };
      if (candidate.resource === "repository") return this.automaticDisposal.prune({ candidate, binding, operationId });
      try {
        const store = this.captureRetirement.store, row = store.getReadonly(operationId);
        if (!row?.metadata.admitted || row.metadata.owner !== this.id
            || !["running", "reconciling"].includes(row.status)
            || JSON.stringify(row.metadata.candidate) !== JSON.stringify(candidate)
            || JSON.stringify(row.metadata.binding) !== JSON.stringify(binding)) throw Error("Exact automatic transport original required");
        const capture = await readAutomaticNativeCapture(this.dataDir, candidate);
        return await this.automaticOwner(candidate, capture, async ({ current }) => {
          const file = await bundleAt(capture.target);
          if (JSON.stringify(await current()) !== JSON.stringify(binding.authority)) throw Error("Automatic transport proof changed");
          if (!file && row.metadata.automaticTransportIntent) return { status: "already-removed", logicalBytes: Number(binding.file.size) };
          if (!file || JSON.stringify(file) !== JSON.stringify(binding.file)) throw Error("Automatic transport identity changed");
          if (row.metadata.automaticTransportIntent) throw Error("Automatic transport original effect unresolved");
          const intent = await store.runRestartMutation(() => store.transition(operationId, {
            metadata: { automaticTransportIntent: true },
          }, { expectedRevision: row.revision }));
          if (!intent.applied || JSON.stringify(await current()) !== JSON.stringify(binding.authority)) {
            throw Error("Automatic transport intent changed");
          }
          await this.deleteTransport(capture.target, file);
          if (await lstat(capture.target).catch(absent)) throw Error("Automatic transport still present");
          return { status: "removed", logicalBytes: Number(file.size) };
        });
      } catch (error) { return { status: "unknown", reason: "automatic-native-original-unresolved:" + error.message }; }
    }
    if (candidate?.kind === "native-capture-retirement-v1") return this.captureRetirement.prune({ candidate, binding, operationId });
    return this.#owned(candidate, async owned => {
      const current = await this.#preview(owned);
      if (current.status !== "eligible") return current;
      if (JSON.stringify(current.binding) !== JSON.stringify(binding)) return retained("preview-changed");
      if (binding.orphan && !await bundleHeadsAnchored(owned.git, readBundleHeads(binding), {
        commitRoots: owned.commitRoots, additionalCommits: owned.captureInputs,
      })) return retained("bundle-roots-unanchored");
      await owned.assertCurrent();
      if (!binding.orphan && binding.headsProof && !await this.#wideAnchored(owned, readBundleHeads(binding))) return retained("bundle-roots-unanchored");
      const before = await freeBytes(this.root);
      await this.deleteTransport(await realpath(owned.bundle), binding.file);
      const after = await freeBytes(this.root);
      return { status: "removed", logicalBytes: Number(binding.file.size),
        freeBeforeBytes: before, freeAfterBytes: after,
        observedFreeDeltaBytes: before !== null && after !== null ? String(BigInt(after) - BigInt(before)) : null };
    }, { requireBundle: true });
  }

  async reconcile({ candidate, binding, operationId }) {
    if (candidate?.kind === AUTOMATIC_NATIVE_DISPOSAL) return this.prune({ candidate, binding, operationId });
    if (candidate?.kind === "native-capture-retirement-v1") return this.captureRetirement.reconcile({ candidate, binding, operationId });
    const result = await this.#owned(candidate, async owned => {
      if (owned.stateHash !== binding.stateHash || Boolean(owned.orphan) !== Boolean(binding.orphan)
          || owned.orphan && JSON.stringify(owned.orphan.record) !== JSON.stringify(binding.orphan.record)) {
        return { status: "unknown", reason: "original-capture-changed" };
      }
      if (!owned.file) return { status: "already-removed", logicalBytes: 0 };
      // There is no evidence that an interrupted destructive child is dead just
      // because its caller lost the reply. Preserve the SAME original intent.
      return { status: "unknown", reason: "original-effect-unresolved" };
    });
    return result.status === "retained" ? { status: "unknown", reason: "original-owner-unavailable" } : result;
  }
}
