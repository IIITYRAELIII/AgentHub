import { TaskGenerationTransportRetention } from "./task-generation-transport-retention.mjs";
import { planLegacyReleaseCopiesForClose, ReleaseSelectedRepositoryRetention, retireLegacyReleaseCopyForClose } from "./release-selected-repository-retention.mjs";
import { assertNativeCaptureNotSourcePinned } from "./native-capture-source-pins.mjs";
import { withRuntimeInstallationLease } from "./runtime-installation-custody.mjs";
import { spawn } from "node:child_process";
import { preparationIsolationLayout, assertPlainIsolationPath, withPreparationGitIsolation, preparationGitInvocation, preparationGitIsolationActive, guardedPreparationGit, preparationObjectStore, assertPreparationProcessOwned } from "./preparation-git-isolation.mjs";
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ReleaseCandidateFrozenError } from "../../domain/task-board-task.mjs";
import { TaskPreparationRejectedError } from "../../domain/task-preparation-error.mjs";
import { assertPreparationCheckpoint } from "./release-preparation-guard.mjs";
import { createSelectedGitBundle } from "./selected-git-bundle.mjs";
import { runOwnedGit, TaskGitWorkspaceService } from "./task-git-workspace.mjs";
import { hasOwnGitPublicationReceipt, readOwnGitPublicationOrigin } from "../persistence/task-publication-history.mjs";
import { assertInstalledLocalSourceBaseline, installedNativeHistoryBaseline, publishedMetadataContext, assertInstalledAgreedMainOrigin, assertOwnGitPublicationOrigin, assertHistoricalChangelog } from "./local-source-baseline.mjs";
import { readNativeUpstreamAdoptions, assertNativeUpstreamOrigin } from "./native-upstream-adoption.mjs";
import { inspectPublishedNotesArchive, archivePublishedNotesCheckout } from "./native-await-published-notes-recovery.mjs";
import { defaultRuntimeRoot } from "./runtime-layout.mjs";
import process from "node:process";

import { normalizedTaskId, taskRepositoryKey, taskGitIdentityHash } from "../../domain/task-git-reference.mjs";
import { assertReleaseBaseProvenance, localSourceSelectionHash, NATIVE_MAIN_PROVENANCE, LOCAL_SOURCE_BASELINE_PROVENANCE, normalizedReleaseBaseProvenance } from "../../domain/release-base-provenance.mjs";
import { normalizedTaskSquashTransfer } from "../../domain/task-squash-transfer.mjs";
import { selectedCompositionFields, selectedCompositionIdentity } from "../../domain/task-selected-composition.mjs";
import { canonicalPath } from "./config.mjs";
import { withInterprocessLocks, interprocessLockAdmissionTimeoutPath } from "../process/interprocess-lock.mjs";
import { measureTaskOperation, recordTaskOperationTiming, taskOperationGitCommandClass } from "../process/task-operation-timing.mjs";
import { publicationStateFile, publicationStateRepositories, readPublicationState } from "../persistence/publication-state.mjs";
import { assertAwaitRetainedContent, assertNativeTaskHistories, assertNativePreparedComposition,
  assertNativeMergedResults, assertRetainedReleasePathDelta, historicalSelectedBase, readReviewedIntegrateMain,
  mergeSelectedResults, prepareNativeGitObjects, NATIVE_RELEASE_POLICY, existingNativeMergeCapture, withCompositionObjects } from "./native-release-merge.mjs";
import {
  composeDevTrees, devReleaseReverts, devReleaseTaskChanges, devResultEffects, verifyDevIntegrationReceipt, verifyDevResult,
} from "./task-dev-result.mjs";
import { activeReleaseWorktree, assertOwnedLinkedCheckout, assertSharedReleaseWorktree, devReleaseWorktrees, migrationDigest,
  PRERELEASE_REF, readReleaseWorktreeRecord, RELEASE_WORKTREE_KIND, RELEASE_WORKTREE_MARKER,
  releaseBuildWorktree, sharedReleaseLayout } from "./release-worktree.mjs";

const RELEASE_MARKER = "agent-hub-release-clone.json";
const RELEASE_BRANCH = "PreRelease";
// Both layers report an unknown Accept outcome: this module owns the candidate
// restore, the lifecycle owns the Task CAS readback.
const AWAIT_UNKNOWN_OUTCOME_CODES = new Set([
  "AWAIT_PREPARATION_UNKNOWN",
  "AWAIT_ACCEPTANCE_UNKNOWN",
]);


function runGit(args, options = {}) {
  return measureTaskOperation("release:git-command", () => runGitUnmeasured(args, options), { detail: true, command: taskOperationGitCommandClass(args) });
}

function runGitUnmeasured(args, { cwd, timeoutMs = null, rawOutput = false, acceptableExitCodes = [], input = null, stdoutFd = null } = {}) {
  if (stdoutFd !== null && (!Number.isSafeInteger(stdoutFd) || stdoutFd < 3)) throw new TypeError("Invalid owned Git output descriptor");
  const guarded = guardedPreparationGit(lease => {
    const invocation = preparationGitInvocation(args, cwd);
    // runOwnedGit merges its environment with process.env; explicit undefined
    // removes inherited Git keys instead of accidentally reintroducing them.
    const env = { ...Object.fromEntries(Object.keys(process.env).filter(key => /^GIT_/iu.test(key))
      .map(key => [key, undefined])), ...invocation.env };
    return runOwnedGit(invocation.args, { lease, cwd, timeoutMs, rawOutput, acceptableExitCodes, input, stdoutFd, env });
  });
  if (guarded) return guarded;
  return new Promise((resolve, reject) => {
    const invocation = preparationGitInvocation(args, cwd);
    const child = spawn("git", invocation.args, { cwd, ...(invocation.env ? { env: invocation.env } : {}),
      windowsHide: true, stdio: [input == null ? "ignore" : "pipe", stdoutFd ?? "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    const timer = timeoutMs == null ? null : setTimeout(() => {
      child.kill();
      reject(new Error(`git ${args[0]} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const bytes = Buffer.concat(stdout);
      const output = rawOutput ? bytes : bytes.toString("utf8").trim();
      const errorText = Buffer.concat(stderr).toString("utf8").trim();
      if (code === 0 || acceptableExitCodes.includes(code)) resolve(output);
      else reject(new Error(errorText || `git ${args[0]} exited with ${code}`));
    });
    if (input != null) child.stdin.end(input);
  });
}

async function gitMaybe(args, options) {
  try {
    return await runGit(args, options);
  } catch {
    return null;
  }
}


function samePath(left, right) {
  const first = canonicalPath(left);
  const second = canonicalPath(right);
  return process.platform === "win32" ? first.toLowerCase() === second.toLowerCase() : first === second;
}

async function dirtyState(root) {
  const [status, listed] = await Promise.all([
    runGit(["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all",
      "--ignore-submodules=none", "--no-renames"], { cwd: root }),
    runGit(["--no-optional-locks", "ls-files", "--stage", "--others", "--exclude-standard", "-t", "-z"],
      { cwd: root, rawOutput: true }),
  ]);
  // Retain Git's tagged index/untracked streams and exact fingerprint format.
  const others = [], entries = [];
  for (const record of listed.toString("utf8").split("\0").filter(Boolean)) {
    (record.startsWith("? ") ? others : entries).push(record.slice(2) + "\0");
  }
  const untracked = others.join("").trim(), indexEntries = entries.join("").trim();
  const changes = status || untracked ? await Promise.all([
    runGit(["diff", "--name-only", "-z", "--"], { cwd: root }),
    runGit(["diff", "--cached", "--name-only", "-z", "--"], { cwd: root }),
  ]) : [];
  const paths = [...new Set([...changes, untracked]
    .flatMap(value => value.split("\0").filter(Boolean)))].sort();
  const files = [];
  for (const relativePath of paths) {
    const bytes = await readFile(path.join(root, relativePath)).catch((error) => {
      if (error?.code === "ENOENT" || error?.code === "EISDIR") return null;
      throw error;
    });
    files.push({
      path: relativePath,
      sha256: bytes == null ? null : createHash("sha256").update(bytes).digest("hex"),
    });
  }
  return {
    files,
    fingerprint: sha256(JSON.stringify(files)),
    indexFingerprint: sha256(indexEntries),
  };
}

async function primarySnapshot(projectRoot, { includeDirty = true } = {}) {
  const { root, commonDir } = await measureTaskOperation("release:primary-root", () => repositoryDirectories(projectRoot), { detail: true });
  const [revisions, worktrees, dirty] = await Promise.all([
    // --not marks main independently of HEAD, including when main is absent.
    // Only OIDs/ref names are batched: rev-parse does not quote path outputs.
    measureTaskOperation("release:primary-revisions", () => runGit(["rev-parse", "--revs-only", "HEAD^{commit}", "--not",
      "refs/heads/main^{commit}", "--not", "--symbolic-full-name", "HEAD"], { cwd: root }), { detail: true }),
    measureTaskOperation("release:primary-worktrees", () => runGit(["worktree", "list", "--porcelain"], { cwd: root }), { detail: true }),
    includeDirty ? measureTaskOperation("release:primary-dirty", () => dirtyState(root), { detail: true }) : null,
  ]);
  const fields = revisions.split("\n");
  const headCommit = fields.shift();
  const main = fields[0]?.startsWith("^") ? fields.shift() : null;
  const branch = fields.shift();
  const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
  if (!oid.test(headCommit ?? "") || fields.length
      || !(branch === undefined || branch === "HEAD" || branch.startsWith("refs/"))
      || (main !== null && (!main.startsWith("^") || !oid.test(main.slice(1))))) {
    throw new Error("Cannot resolve the primary HEAD/main revisions");
  }
  // An absent main stops rev-parse's option parsing; an ambiguous HEAD name
  // can omit its symbolic form. Preserve symbolic-ref's own semantics there,
  // including recursive refs and a genuinely detached HEAD.
  const branchRef = branch === undefined || branch === "HEAD"
    ? await gitMaybe(["symbolic-ref", "--quiet", "HEAD"], { cwd: root }) : branch;
  const mainCommit = main === null ? null : main.slice(1);
  const linked = parseWorktrees(worktrees);
  const legacyLinkedHolders = linked.filter((item) => (
    !samePath(item.path, root)
    && (
      item.branchRef === "refs/heads/main"
      || item.branchRef === `refs/heads/${RELEASE_BRANCH}`
      || /(?:^|[-_.])prerelease(?:[-_.]|$)/iu.test(path.basename(item.path))
    )
  ));
  return {
    root, branchRef, headCommit, mainCommit, commonDir, dirty, worktrees: linked, legacyLinkedHolders,
  };
}

function pathInside(root, candidate) {
  const relative = path.relative(canonicalPath(root), canonicalPath(candidate));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function parseWorktrees(value) {
  const records = [];
  let current = null;
  for (const line of String(value ?? "").split(/\r?\n/u)) {
    if (line.startsWith("worktree ")) {
      current = { path: canonicalPath(line.slice(9)), branchRef: null, detached: false };
      records.push(current);
    } else if (current && line.startsWith("branch ")) {
      current.branchRef = line.slice(7);
    } else if (current && line === "detached") {
      current.detached = true;
    }
  }
  return records;
}

async function repositoryRoot(projectRoot) {
  return canonicalPath(await runGit([
    "rev-parse", "--path-format=absolute", "--show-toplevel",
  ], { cwd: path.resolve(projectRoot) }));
}

async function gitCommonDir(projectRoot) {
  return canonicalPath(path.resolve(await runGit([
    "rev-parse", "--path-format=absolute", "--git-common-dir",
  ], { cwd: path.resolve(projectRoot) })));
}

async function repositoryDirectories(projectRoot) {
  const directories = String(await runGit(["rev-parse", "--path-format=absolute", "--show-toplevel",
    "--git-common-dir"], { cwd: path.resolve(projectRoot) })).split(/\r?\n/u);
  if (directories.length === 2 && directories.every(directory => path.isAbsolute(directory))) {
    const [root, commonDir] = directories.map(canonicalPath);
    return { root, commonDir };
  }
  // Git paths on some platforms can contain a newline.
  const root = await repositoryRoot(projectRoot);
  return { root, commonDir: await gitCommonDir(root) };
}

async function fileExists(file) {
  try {
    return (await stat(file)).isFile();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, file);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function stableManifest(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function assertRetainedReleaseResults(git, tasks, head, tree, prior = null) {
  let changed;
  const retainedContent = prior && (async (task, missing) => {
    if (!prior.tasks.some(entry => entry.taskId === task.taskId && entry.resultCommit === task.resultCommit)) return missing;
    changed ??= (async () => {
      await git(["merge-base", "--is-ancestor", prior.head, head]);
      await prior.verify();
      const output = await git(["diff", "--name-only", "--no-renames", "-z", prior.head, head], { rawOutput: true });
      return new Set(String(output).split("\0").filter(Boolean));
    })();
    const changedPaths = await changed;
    return missing.filter(file => changedPaths.has(file));
  });
  if (prior) await measureTaskOperation("native:await-retained-evidence", () => prior.verify());
  await measureTaskOperation("native:await-retained-full", () => assertNativeMergedResults({ git, baseCommit: head, tasks, head, tree,
    merges: tasks.map(({ taskId, resultCommit }) => ({ taskId, resultCommit, commit: head, contained: true })),
    identity: { policy: NATIVE_RELEASE_POLICY, baseCommit: head, tasks,
      ...(prior ? { retainedContentBase: prior.baseCommit } : {}) }, retainedContent }));
}

async function changedReleasePaths(git, before, after) {
  const output = await git(["diff", "--name-only", "--no-renames", "-z", before, after], { rawOutput: true });
  return String(output).split("\0").filter(Boolean);
}

async function retainedReleasePathIndex(git, baseCommit, tasks, head) {
  const paths = new Set(await changedReleasePaths(git, baseCommit, head));
  for (const task of tasks) {
    for (const file of await changedReleasePaths(git, task.baseCommit ?? baseCommit, task.resultCommit)) paths.add(file);
  }
  return paths;
}

async function retainedMigrationRechecks({ git, manifest, head, readEvidence }) {
  const rechecks = [];
  const seen = new Set();
  while (manifest) {
    const pin = manifest.worktreeMigration;
    if (pin) {
      if (pin.head !== head || !/^[a-f0-9]{40}$/u.test(pin.tree ?? "")
          || !/^refs\/agent-hub\/prerelease-migrations\/[a-f0-9]{64}$/u.test(pin.retainedRef ?? "")) {
        throw new Error("Migrated PreRelease pin changed");
      }
      const verify = async () => {
        const current = await git(["rev-parse", `${pin.retainedRef}^{commit}`, `${pin.retainedRef}^{tree}`],
          { acceptableExitCodes: [128] });
        if (String(current).split(/\r?\n/u).join(" ") !== `${pin.head} ${pin.tree}`) {
          throw new Error("Migrated PreRelease pin changed");
        }
      };
      await verify();
      rechecks.push(verify);
    }
    const append = manifest.commonGitAppend;
    if (!append?.previousManifestHash) break;
    if (seen.has(append.previousManifestHash)) throw new Error("Shared PreRelease evidence cycle");
    seen.add(append.previousManifestHash);
    head = append.previousHead;
    manifest = await readEvidence(append.previousManifestHash);
  }
  return rechecks;
}

function releaseContentWitness(git, head, manifest, readEvidence, reads = {}) {
  if (!/^[a-f0-9]{40}$/u.test(head ?? "")) throw new Error("Prepared PreRelease proof has no exact head");
  const tasks = normalizedFrozenTasks(manifest.tasks);
  let verified;
  return { head, tasks, baseCommit: manifest.baseCommit, verify: () => verified ??= (async () => {
    const tree = await git(["rev-parse", `${head}^{tree}`]);
    await assertSharedPreparedResults({ git, manifest, tasks, head, tree, readEvidence, ...reads });
  })() };
}

async function readSharedReleaseEvidence(root, hash) {
  if (!/^[a-f0-9]{64}$/u.test(hash ?? "")) throw new Error("Shared PreRelease evidence digest is invalid");
  const bytes = await awaitEvidenceBytes(path.join(root, `${hash}.json`));
  if (sha256(bytes) !== hash) throw new Error("Shared PreRelease proof changed");
  return JSON.parse(bytes);
}

// A rebuild cannot reuse the previous tree after a Task returns. It may read
// a surviving Task's exact historical resolution from the accepted evidence.
function acceptedResolutionReader({ source, git, readEvidence, readOutcome, manifest }) {
  if (!source) return null;
  const { requestId, manifestHash, head, tree } = source;
  const validCommit = value => /^[a-f0-9]{40}$/u.test(value ?? "");
  return async ({ taskId, resultCommit }) => {
    const outcome = requestId ? await readOutcome(requestId) : null;
    const proof = outcome?.result?.evidence?.nativeAwaitProof;
    if (outcome?.result?.task?.workflowStatus !== "awaiting_implementation" || outcome.result.rollback
        || !validCommit(head) || !validCommit(tree) || proof?.version !== 1
        || proof.operationId !== requestId || proof.manifestHash !== manifestHash
        || proof.head !== head || proof.tree !== tree || proof.workspaceId !== manifest.workspaceId
        || !samePath(proof.repositoryRoot, manifest.primaryRoot)) {
      throw new Error("Historical PreRelease resolution outcome changed");
    }
    if (!validCommit(resultCommit) || !taskId) return null;
    const selected = row => row.taskId === taskId && row.resultCommit === resultCommit;
    let digest = manifestHash, expectedHead = head;
    const visited = new Set();
    while (digest) {
      if (visited.has(digest)) throw new Error("Historical PreRelease resolution chain is cyclic");
      visited.add(digest);
      const old = await readEvidence(digest);
      const last = old.merges?.at(-1);
      if (old.workspaceId !== manifest.workspaceId || old.baseCommit !== manifest.baseCommit
          || old.compositionPolicy !== NATIVE_RELEASE_POLICY || !samePath(old.primaryRoot, manifest.primaryRoot)
          || !samePath(old.primaryGitCommonDir, manifest.primaryGitCommonDir)
          || last?.commit !== expectedHead || (digest === manifestHash && old.planRevision !== proof.planRevision)) {
        throw new Error("Historical PreRelease resolution manifest changed");
      }
      if (digest === manifestHash && !old.tasks?.some(task => task.taskId === outcome.taskId
          && task.resultCommit === outcome.result.evidence.resultCommit)) {
        throw new Error("Historical PreRelease resolution outcome does not match the manifest");
      }
      if (!old.tasks?.some(selected)) return null;
      const merge = old.merges.find(selected);
      if (merge) {
        const binding = merge.resolution?.binding;
        if (!binding) return null;
        if (binding.commit !== merge.commit || !validCommit(binding.commit) || !validCommit(binding.tree)
            || binding.parents?.length !== 2 || !validCommit(binding.parents[0]) || binding.parents[1] !== resultCommit
            || String(await git(["show", "-s", "--format=%T %P", binding.commit]))
              !== [binding.tree, ...binding.parents].join(" ")
            || await git(["rev-parse", head + "^{tree}"]) !== tree) {
          throw new Error("Historical PreRelease resolution Git binding changed");
        }
        await git(["merge-base", "--is-ancestor", binding.commit, head]);
        return { taskId, resultCommit, manifestHash: digest, commit: binding.commit, parents: binding.parents, tree: binding.tree };
      }
      const append = old.commonGitAppend;
      if (!append) return null;
      if (old.merges.length !== 1 || last.taskId !== append.taskId || !validCommit(append.previousHead)) {
        throw new Error("Historical PreRelease resolution ancestry changed");
      }
      digest = append.previousManifestHash;
      expectedHead = append.previousHead;
    }
    return null;
  };
}

async function readReviewedRebuildIntegrates(manifest, tasks, readReviewedAppend) {
  const proofs = [];
  if (!manifest.reviewedRebuild) return proofs;
  for (const binding of manifest.reviewedRebuild.integrates) {
    const task = tasks.find(task => task.taskId === binding.taskId && task.resultCommit === binding.resultCommit);
    if (!task) continue;
    const proof = await readReviewedAppend?.(manifest, task);
    if (!proof) throw new Error("Original Integrate agreed main evidence changed");
    proofs.push([task, proof]);
  }
  return proofs;
}

async function retainedAwaitRechecks(manifest, tasks, { git, readEvidence, readOutcome, readReviewedAppend }) {
  const selected = new Map(tasks.map(task => [task.taskId, task.resultCommit]));
  const checkedIntegrates = new Set();
  const rechecks = [];
  // Follow the immutable evidence chain without replaying retained file content.
  while (manifest && selected.size) {
    for (const step of manifest.merges ?? []) {
      const accepted = step.resolution?.binding?.acceptedResolution;
      if (!accepted || selected.get(step.taskId) !== step.resultCommit) continue;
      const read = acceptedResolutionReader({ source: manifest.acceptedResolutionSource,
        git, readEvidence, readOutcome, manifest });
      const verify = async () => {
        const witness = await read?.({ taskId: step.taskId, resultCommit: step.resultCommit });
        if (!witness || taskGitIdentityHash(witness) !== taskGitIdentityHash(accepted)) {
          throw new Error("Historical PreRelease resolution binding changed");
        }
      };
      await verify();
      rechecks.push(verify);
    }
    for (const [task, proof] of await readReviewedRebuildIntegrates(manifest,
      tasks.filter(task => !checkedIntegrates.has(task.taskId)), readReviewedAppend)) {
      rechecks.push(proof.verify);
      checkedIntegrates.add(task.taskId);
    }
    const append = manifest.commonGitAppend;
    const result = append && selected.get(append.taskId);
    if (result && append.reviewedIntegrate && !checkedIntegrates.has(append.taskId)) {
      const task = manifest.tasks.find(task => task.taskId === append.taskId && task.resultCommit === result);
      if (task) {
        const proof = await readReviewedAppend(manifest, task);
        if (!proof) throw new Error("Original Integrate agreed main evidence changed");
        rechecks.push(proof.verify);
        checkedIntegrates.add(append.taskId);
      }
    }
    manifest = append?.previousManifestHash ? await readEvidence(append.previousManifestHash) : null;
  }
  return rechecks;
}

async function assertSharedPreparedResults({ git: invokeGit, manifest, tasks, head, tree, readEvidence,
  readMigrationRef = ref => invokeGit(["rev-parse", "--verify", ref]), readReviewedAppend,
  readOutcome = () => null, acceptedResolutionGit = invokeGit }) {
  const git = withCompositionObjects(invokeGit);
  const reads = { readMigrationRef, readReviewedAppend, readOutcome, acceptedResolutionGit };
  const readAcceptedResolution = acceptedResolutionReader({ source: manifest.acceptedResolutionSource,
    git: acceptedResolutionGit, readEvidence, readOutcome, manifest });
  if (manifest.worktreeMigration) {
    const pin = manifest.worktreeMigration;
    if (pin.head !== head || pin.tree !== tree || await readMigrationRef(pin.retainedRef) !== head) {
      throw new Error("Migrated PreRelease pin changed");
    }
    const { worktreeMigration, ...prepared } = manifest;
    const prior = releaseContentWitness(git, pin.preparedHead, prepared, readEvidence, reads);
    return assertRetainedReleaseResults(git, tasks, head, tree, prior);
  }
  const append = manifest.commonGitAppend ?? manifest.awaitAppend;
  if (manifest.awaitAppend && !manifest.commonGitAppend) {
    await assertNativeMergedResults({ git, baseCommit: manifest.awaitAppend.before,
      tasks: tasks.filter(task => task.taskId === manifest.awaitAppend.taskId),
      merges: manifest.merges, head, tree, identity: { policy: NATIVE_RELEASE_POLICY } });
    return assertAwaitRetainedContent({ git, tasks, awaitAppend: manifest.awaitAppend, head, tree });
  }
  if (!append) {
    const reviewed = await readReviewedRebuildIntegrates(manifest, tasks, readReviewedAppend);
    await assertNativeMergedResults({ git, baseCommit: manifest.baseCommit, tasks,
      merges: manifest.merges, head, tree, identity: { policy: NATIVE_RELEASE_POLICY,
        baseCommit: manifest.baseCommit, tasks, reviewedRebuild: manifest.reviewedRebuild },
      readAcceptedResolution, acceptedResolutionGit });
    for (const [, proof] of reviewed) await proof.verify();
    return;
  }
  const selected = tasks.filter(task => task.taskId === append.taskId);
  if (selected.length !== 1 || !/^[a-f0-9]{40}$/u.test(append.before ?? "")) {
    throw new Error("Shared PreRelease append proof changed");
  }
  if (append.contentReplayBase && append.contentReplayBase !== manifest.baseCommit) {
    throw new Error("Shared PreRelease content base changed");
  }
  const reviewed = manifest.commonGitAppend?.reviewedIntegrate
    ? await readReviewedAppend?.(manifest, selected[0]) : null;
  if (manifest.commonGitAppend?.reviewedIntegrate && !reviewed) {
    throw new Error("Original Integrate agreed main evidence changed");
  }
  await assertNativeMergedResults({ git, baseCommit: append.before, tasks: selected,
    merges: manifest.merges, head, tree, identity: { policy: NATIVE_RELEASE_POLICY, commonGitAppend: append } });
  const prior = append.previousManifestHash
    ? releaseContentWitness(git, append.previousHead, await readEvidence(append.previousManifestHash), readEvidence, reads)
    : null;
  await assertRetainedReleaseResults(git, tasks.filter(task => task.taskId !== append.taskId), head, tree, prior);
  await reviewed?.verify();
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => [key, stableValue(item)]));
}

function recoveryDigest(value) {
  return sha256(`${JSON.stringify(stableValue(value))}\n`);
}

const PUBLICATION_TERMINAL_STATUSES = new Set(["succeeded", "published", "failed", "interrupted"]);
const FREEZING_RECOVERY_MODE = "abandon-freezing-candidate-v1";
const FAILED_FROZEN_RECOVERY_MODE = "abandon-failed-frozen-candidate-v1";

function parseRecoveryJson(bytes, label) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`publication freeze recovery ${label} is not valid JSON`);
  }
}

const normalizedBaseProvenance = normalizedReleaseBaseProvenance;

// Independent freeze defense, checked under the release and repository locks
// before any freeze effect: an advanced base is frozen only with the same
// immutable provenance in its manifest and checkpoint. A later preflight
// receipt cannot retroactively repair a candidate that lacks it.
async function durablePublishedRevision(environment, primaryRoot) {
  const state = await readPublicationState(publicationStateFile(environment));
  return publicationRevisionForRepository(state, primaryRoot);
}

function publicationRevisionForRepository(state, primaryRoot) {
  const entry = publicationStateRepositories(state ?? {}).find((item) => samePath(item.root, primaryRoot));
  return entry?.revision ?? null;
}

function githubLoginFromEmail(value) {
  const match = String(value ?? "").trim().match(/^(?:\d+\+)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)@users\.noreply\.github\.com$/iu);
  return match?.[1] ?? null;
}

function releaseImpact(files) {
  const categories = new Set();
  for (const file of files) {
    if (file.startsWith("AgentHub/src/") || /(^|\/)AgentHub\/[^/]+\.mjs$/u.test(file)) categories.add("runtime");
    else if (file.startsWith("AgentHub/assets/") || file.startsWith("AgentHub/VSCodeExtension/")) categories.add("client");
    else if (file.startsWith("AgentHub/cloudflare-worker/")) categories.add("worker");
    else if (file.startsWith("AgentHub/docs/") || file === "AgentHub/README.md") categories.add("documentation");
    else if (file.startsWith("AgentHub/tests/")) categories.add("tests");
    else if (file === "AGENTS.md" || file.endsWith("/AGENTS.md")) categories.add("agent-rules");
    else categories.add("workspace");
  }
  return [...categories].sort();
}

async function disclosedCommit(root, commit, { localMain, originMain }) {
  const fields = String(await runGit([
    "show", "-s", "--format=%H%x00%P%x00%an%x00%ae%x00%cn%x00%ce%x00%aI%x00%cI%x00%G?%x00%GS%x00%s",
    commit,
  ], { cwd: root })).split("\0");
  const parents = String(fields[1] ?? "").split(" ").filter(Boolean);
  const files = String(await runGit([
    "diff", "--name-only", "--diff-filter=ACMRTUXB", parents[0], commit, "--",
  ], { cwd: root })).split(/\r?\n/u).filter(Boolean).sort();
  return {
    commit: fields[0],
    parents,
    subject: fields[10] ?? "",
    author: {
      name: fields[2] ?? "",
      email: fields[3] ?? "",
      githubLogin: githubLoginFromEmail(fields[3]),
      at: fields[6] ?? "",
    },
    committer: {
      name: fields[4] ?? "",
      email: fields[5] ?? "",
      githubLogin: githubLoginFromEmail(fields[5]),
      at: fields[7] ?? "",
    },
    signature: { status: fields[8] ?? "N", signer: fields[9] ?? "" },
    files,
    impact: releaseImpact(files),
    inLocalMain: await gitMaybe(["merge-base", "--is-ancestor", commit, localMain], { cwd: root }) !== null,
    inOriginMain: await gitMaybe(["merge-base", "--is-ancestor", commit, originMain], { cwd: root }) !== null,
  };
}

function interruptedAwaitRefusal(reason) {
  return Object.assign(new Error(`Interrupted native Accept: ${reason}`), { code: "AWAIT_PREPARATION_UNKNOWN" });
}

async function awaitEvidenceBytes(file, { optional = false } = {}) {
  const stat = await lstat(file).catch(error => {
    if (optional && error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) {
    throw interruptedAwaitRefusal("expected a bounded, private evidence file");
  }
  return readFile(file);
}

function awaitPromotionFailure(phase, error, readbackError) {
  const describe = value => String(value?.message ?? value).slice(0, 1600);
  return Object.assign(new Error(
    `Native Accept ${phase}: ${describe(error)}; rollback/readback: ${describe(readbackError)}`,
    { cause: error }), { code: "AWAIT_PREPARATION_UNKNOWN", phase, readbackError });
}

async function revisionList(root, args) {
  const output = String(await runGit(["rev-list", "--reverse", "--topo-order", ...args], { cwd: root }));
  return output.split(/\r?\n/u).filter(Boolean);
}

function normalizedFrozenTasks(tasks = []) {
  const unique = new Map();
  for (const task of tasks) {
    const taskId = String(task?.taskId ?? "").trim();
    const taskRevision = Number(task?.taskRevision);
    const resultReleaseRevision = task?.resultReleaseRevision == null
      ? null
      : Number(task.resultReleaseRevision);
    const baseCommit = String(task?.baseCommit ?? "").trim();
    const resultCommit = String(task?.resultCommit ?? "").trim();
    if (!taskId || !Number.isInteger(taskRevision) || taskRevision < 1 || !resultCommit) {
      throw new Error("release candidate requires exact Task IDs, revisions and result commits");
    }
    if (resultReleaseRevision != null
        && (!Number.isInteger(resultReleaseRevision) || resultReleaseRevision < 1)) {
      throw new Error(`release Task ${taskId} has an invalid result release revision`);
    }
    if (baseCommit && !/^[0-9a-f]{40}$/u.test(baseCommit)) {
      throw new Error(`release Task ${taskId} has an invalid base commit`);
    }
    const integrations = (Array.isArray(task?.integrations) ? task.integrations : []).map((integration) => ({
      commit: String(integration?.commit ?? "").trim(),
      parent: String(integration?.parent ?? "").trim(),
      order: Number(integration?.order),
    }));
    if (integrations.some((integration) => (
      !integration.commit || !integration.parent || !Number.isInteger(integration.order) || integration.order < 0
    ))) throw new Error(`release Task ${taskId} has invalid dev integration evidence`);
    const normalized = {
      taskId, taskRevision,
      ...(resultReleaseRevision != null ? { resultReleaseRevision } : {}),
      ...(baseCommit ? { baseCommit } : {}), resultCommit, integrations,
      ...selectedCompositionFields(task),
      ...(task?.squashTransfer ? {
        squashTransfer: normalizedTaskSquashTransfer(task.squashTransfer),
      } : {}),
    };
    const existing = unique.get(taskId);
    if (existing && stableManifest(existing) !== stableManifest(normalized)) {
      throw new Error(`release Task ${taskId} has multiple result commits or integration histories`);
    }
    unique.set(taskId, normalized);
  }
  return [...unique.values()].sort((left, right) => (
    (left.integrations[0]?.order ?? Number.MAX_SAFE_INTEGER)
    - (right.integrations[0]?.order ?? Number.MAX_SAFE_INTEGER)
    || left.taskId.localeCompare(right.taskId)
  ));
}

function migrationSelection(tasks) {
  if (!Array.isArray(tasks)) throw new Error("PreRelease migration requires the exact current Await set");
  return normalizedFrozenTasks(tasks).map(task => ({
    taskId: task.taskId, taskRevision: task.taskRevision, resultCommit: task.resultCommit,
    resultReleaseRevision: task.resultReleaseRevision ?? null,
    selectedComposition: selectedCompositionIdentity(task),
    squashTransfer: task.squashTransfer?.transferHash ?? null,
  })).sort((a, b) => a.taskId.localeCompare(b.taskId));
}

function sameFrozenSelection(left, right) {
  return stableManifest(migrationSelection(left)) === stableManifest(migrationSelection(right));
}

function primaryInvariantFailure(snapshot, phase) {
  if (snapshot.branchRef !== "refs/heads/main" || snapshot.headCommit !== snapshot.mainCommit) {
    return `registered primary Workspace invariant failed during ${phase}: `
      + `HEAD must remain attached to refs/heads/main (${snapshot.root})`;
  }
  const mainHolder = snapshot.worktrees.find((item) => item.branchRef === "refs/heads/main");
  if (!mainHolder || !samePath(mainHolder.path, snapshot.root)) {
    return `registered primary Workspace does not own refs/heads/main during ${phase}`;
  }
  return null;
}

function assertPrimarySnapshot(snapshot, phase) {
  const failure = primaryInvariantFailure(snapshot, phase);
  if (failure) throw new Error(failure);
}

function publicPrimaryEvidence(snapshot) {
  return {
    projectRoot: snapshot.root,
    gitCommonDir: snapshot.commonDir,
    branch: snapshot.branchRef,
    headCommit: snapshot.headCommit,
    mainCommit: snapshot.mainCommit,
    ...(snapshot.dirty ? {
      dirtyFingerprint: snapshot.dirty.fingerprint,
      indexFingerprint: snapshot.dirty.indexFingerprint,
      dirtyPaths: snapshot.dirty.files.map((item) => item.path),
    } : {}),
    legacyLinkedHolders: snapshot.legacyLinkedHolders,
  };
}

export async function assertReleaseCloneForPublication({ repositoryRoot: requestedRoot } = {}) {
  const root = await repositoryRoot(requestedRoot);
  const commonDir = await gitCommonDir(root);
  const markerFile = path.join(commonDir, RELEASE_MARKER);
  const marker = await readJson(markerFile);
  if (marker?.kind !== "agent-hub-owned-release-clone" || marker.schemaVersion !== 1) {
    throw new Error("publication requires an Agent Hub-owned independent release clone");
  }
  if (!samePath(marker.releaseRoot, root) || !samePath(marker.releaseGitCommonDir, commonDir)) {
    throw new Error("release clone marker does not match the current repository");
  }
  if (samePath(marker.primaryRoot, root) || samePath(marker.primaryGitCommonDir, commonDir)) {
    throw new Error("publication from the registered primary Workspace is forbidden");
  }
  return { ...marker, markerFile };
}

const SUPPLEMENTAL_PROVENANCE_KIND = "supplemental-reviewed-adoption-v1";
const MISSING_PROVENANCE_RECOVERY_KIND = "missing-provenance-recovery-v1";

async function withPreparationCleanup(root, operation) {
  const before = await lstat(root);
  let result, original;
  try { result = await operation(); } catch (error) { original = error; }
  try {
    await assertPreparationProcessOwned();
    const current = await lstat(root);
    if (!current.isDirectory() || current.isSymbolicLink() || before.dev !== current.dev
        || before.ino !== current.ino || before.birthtimeMs !== current.birthtimeMs) throw new Error("Invocation cleanup root changed; retained");
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (cleanup) {
    if (original) throw new AggregateError([original, cleanup], "Preparation and owned cleanup failed", { cause: original });
    throw cleanup;
  }
  if (original) throw original;
  return result;
}

export class TaskIntegrationGitService {
  #environment;
  #validationBundle = null;
  #validationReferenceRoot = null;
  #isolationContext = null;
  #derivedLocalSourceProofs = new WeakMap();
  #readPreparationAuthority;
  #readPreparationOriginal;
  #readAcceptedAwaitOutcome;
  #publicationDataDir;

  #repositoryOwner;
  #ownedInputs = [];

  constructor({
    dataDir, environment = process.env,
    readPreparationAuthority = () => null,
    readPreparationOriginal = () => null,
    readAcceptedAwaitOutcome = () => null,
  } = {}) {
    this.#environment = environment;
    this.#readPreparationAuthority = readPreparationAuthority;
    this.#readPreparationOriginal = readPreparationOriginal;
    this.#readAcceptedAwaitOutcome = readAcceptedAwaitOutcome;
    this.dataDir = canonicalPath(String(dataDir ?? ""));
    this.#publicationDataDir = this.dataDir;
    this.#repositoryOwner = new TaskGitWorkspaceService({ dataDir: this.dataDir });
    this.releaseRepositoriesRoot = path.join(this.dataDir, "release-repositories");
    this.lastReconciliation = {
      checked: 0, registeredWorkspaceRoots: 0, checkpointCount: 0, repositories: [],
    };
  }

  storageRetentionOwner({ readGeneration, isStopping } = {}) {
    return new TaskGenerationTransportRetention({ dataDir: this.dataDir, readGeneration, isStopping,
      withGenerationLease: (key, action) => withInterprocessLocks([
        path.join(this.dataDir, "locks", `release-generation-${key}`),
      ], async generationLease => {
        const root = path.join(this.dataDir, "release-gens", key);
        const identity = await readJson(path.join(root, "identity.json"));
        if (!identity?.repositoryRoot) throw new Error("Generation process owner identity missing");
        return this.#repositoryOwner.withNativeRepositoryOwner({ sourceRoot: identity.repositoryRoot, repositoryRoot: root },
          ({ lease, objects }) => withPreparationGitIsolation(this.dataDir, () => action({ ...lease,
            assertOwned: async () => { await generationLease.assertOwned(); await lease.assertOwned(); } }), lease, objects));
      }, { timeoutMs: 250 }),
      gitAt: async (root, args, { lease, ...options } = {}) => {
        await lease.assertOwned();
        if (["GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_SHALLOW_FILE", "GIT_GRAFT_FILE",
          "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"].some(name => process.env[name])) {
          throw new Error("Release retention requires its ordinary local Git object/index context");
        }
        const result = await runGit(["--no-lazy-fetch", "--no-replace-objects", "--no-optional-locks",
          "-c", "core.fsmonitor=false", ...args], { ...options, cwd: root });
        await lease.assertOwned();
        return result;
      } });
  }

  selectedRepositoryRetentionOwner({ taskBoard, readGeneration, recordTiming, store, isStopping } = {}) {
    const runtimeRoot = path.dirname(this.dataDir);
    return new ReleaseSelectedRepositoryRetention({ dataDir: this.dataDir, taskBoard, readGeneration, recordTiming, store, isStopping,
      readOriginal: id => this.#readPreparationOriginal(id),
      assertSourceUnpinned: repository => assertNativeCaptureNotSourcePinned(runtimeRoot, repository, { readGeneration }),
      withOwnedRepository: (candidate, taskIds, action) => this.#repositoryOwner.withTaskLocks(taskIds, taskLease => {
        const layout = this.#legacyLayout(canonicalPath(candidate.repositoryRoot));
        if (layout.repositoryKey !== candidate.repositoryKey) throw Error("Selected repository owner key changed");
        return this.#repositoryOwner.withNativeRepositoryOwner({ sourceRoot: candidate.repositoryRoot,
          repositoryRoot: layout.releaseRoot }, scope => withInterprocessLocks([
          path.join(this.dataDir, "locks", `release-git-${layout.repositoryKey}`),
        ], releaseLease => withRuntimeInstallationLease(runtimeRoot, installation => {
            const lease = { ...scope.lease, assertOwned: async () => {
              await taskLease.assertOwned(); await scope.lease.assertOwned();
              await releaseLease.assertOwned(); await installation.assertOwned();
            } };
            const objects = this.#repositoryOwner.createNativeObjectStore({ sourceRoot: candidate.repositoryRoot, lease, store });
            return withPreparationGitIsolation(this.dataDir, () => action({ lease, objects,
              git: (args, options = {}) => scope.gitAt(path.join(this.releaseRepositoriesRoot,
                candidate.repositoryKey, "native-merges", candidate.captureId, "repository"),
              ["--no-optional-locks", "--no-lazy-fetch", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args], options),
            }), lease, objects);
        }), { timeoutMs: 250 }));
      }, { timeoutMs: 250 }),
    });
  }


  async #withCloseReleaseRepository(task, repository, taskLease, action, { standalone = false } = {}) {
    await taskLease.assertOwned();
    const primaryRoot = await repositoryRoot(repository);
    if (!samePath(primaryRoot, repository) || this.#isolationContext || this.#readPreparationAuthority(primaryRoot)) return null;
    const legacy = this.#legacyLayout(primaryRoot);
    const active = standalone ? null : await activeReleaseWorktree(this.dataDir, primaryRoot);
    if (!standalone && (!active || active.receipt.phase !== "succeeded" || active.receipt.plan.workspaceId !== task.workspaceId)) return null;
    const layout = active ?? legacy;
    if (standalone && !await stat(path.join(layout.root, "native-merges")).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    })) return null;
    const timeout = { timeoutMs: 250, localWaitTimeoutMs: 250 };
    return this.#repositoryOwner.withNativeRepositoryOwner({
      sourceRoot: primaryRoot, repositoryRoot: legacy.releaseRoot, ...timeout,
    }, scope => withInterprocessLocks([path.join(this.dataDir, "locks", "release-git-" + legacy.repositoryKey)], async releaseLease => {
      const assertCurrent = async () => {
        await taskLease.assertOwned();
        await scope.lease.assertOwned();
        await releaseLease.assertOwned();
        if (active) {
          const fresh = await activeReleaseWorktree(this.dataDir, primaryRoot);
          if (fresh?.receipt.phase !== "succeeded" || fresh.receipt.digest !== active.receipt.digest) {
            throw Error("Shared release migration changed during Close");
          }
        }
      };
      return withPreparationGitIsolation(this.dataDir, async () => {
        const gitAt = (cwd, args, options) => runGit(["--no-optional-locks", ...args], { ...options, cwd });
        await assertCurrent();
        if (active) await assertSharedReleaseWorktree(active, gitAt);
        return action({ layout, primaryRoot, gitAt, assertCurrent });
      }, scope.lease, scope.objects);
    }, timeout));
  }

  async planCloseReleaseCopies(task, { targets, lease }) {
    const copies = [];
    for (const repository of targets.repositories) {
      for (const standalone of [false, true]) {
        const selected = await this.#withCloseReleaseRepository(task, repository, lease, ({ layout, primaryRoot, gitAt }) =>
          planLegacyReleaseCopiesForClose({ layout, task, repositoryRoot: primaryRoot, gitAt }), { standalone });
        if (selected) copies.push(...selected);
      }
    }
    return { copies };
  }

  async removeCloseReleaseCopies(task, { targets, lease }) {
    const results = [...(targets.releaseCopies?.retained ?? [])].map(entry => ({ ...entry, status: "retained" }));
    for (const target of targets.releaseCopies?.copies ?? []) {
      const status = await this.#withCloseReleaseRepository(task, target.repositoryRoot, lease, ({ layout, gitAt, assertCurrent }) =>
        retireLegacyReleaseCopyForClose({ layout, task, target, gitAt, assertCurrent }), { standalone: target.standalone });
      if (!status) throw Error("Shared release worktree is no longer active");
      results.push({ captureId: target.captureId, status });
    }
    return results;
  }

  async assertPrimaryInvariant(projectRoot, { phase = "release", includeDirty = true } = {}) {
    const snapshot = await primarySnapshot(projectRoot, { includeDirty });
    assertPrimarySnapshot(snapshot, phase);
    return publicPrimaryEvidence(snapshot);
  }

  async withAwaitTransition(workspaceId, operation) {
    if (typeof operation !== "function") throw new TypeError("Accept transition operation is required");
    const identity = sha256(String(workspaceId ?? "").trim()).slice(0, 24);
    const lock = path.join(this.dataDir, "locks", `release-await-${identity}`);
    return measureTaskOperation("release:await-boundary", () => withInterprocessLocks([lock],
      lease => measureTaskOperation("release:await-owned", () => operation(lease)), {
        onAcquired: metadata => recordTaskOperationTiming("release:await-acquired", metadata),
      }));
  }

  awaitTransitionAdmissionNoEffect(workspaceId, error) {
    const identity = sha256(String(workspaceId ?? "").trim()).slice(0, 24);
    const lockPath = path.join(this.dataDir, "locks", `release-await-${identity}.lock`);
    return interprocessLockAdmissionTimeoutPath(error) === lockPath
      ? { kind: "release-await-lock-admission-v1", workspaceId, lockPath } : null;
  }

  async inspectMainChanges({
    projectRoot, publishedRevision, approvedLocalMainCommit = null, approvedOriginMainCommit = null,
  } = {}) {
    if (!preparationObjectStore()) {
      const sourceRoot = await repositoryRoot(projectRoot);
      return this.#repositoryOwner.withNativeRepositoryOwner({ sourceRoot,
        repositoryRoot: this.#legacyLayout(sourceRoot).releaseRoot }, ({ lease, objects }) =>
        withPreparationGitIsolation(this.dataDir, () => this.inspectMainChanges({ projectRoot,
          publishedRevision, approvedLocalMainCommit, approvedOriginMainCommit }), lease, objects));
    }
    const authority = this.#readPreparationAuthority(canonicalPath(projectRoot));
    if (authority && !preparationGitIsolationActive()) return withPreparationGitIsolation(authority.isolation.dataDir,
      () => this.inspectMainChanges({ projectRoot, publishedRevision, approvedLocalMainCommit, approvedOriginMainCommit }));
    const baseline = String(publishedRevision ?? "").trim();
    if (!baseline) throw new Error("main review requires the last published revision");
    // Fixed phases survive the shared detail budget without recording Git args,
    // repository paths, commit metadata or credentials. Lock includes waiting;
    // owned begins only after acquisition, so the intervals remain separable.
    const measured = (phase, operation, metadata = {}) =>
      measureTaskOperation(`release:main-review:${phase}`, operation, metadata);
    const primary = await measured("primary", () => primarySnapshot(projectRoot));
    assertPrimarySnapshot(primary, "main review");
    const lock = path.join(this.dataDir, "locks", `release-git-${taskRepositoryKey(primary.root)}`);
    return measured("lock", () => withInterprocessLocks([lock], () => measured("owned", async () => {
      const layout = await this.#layout(primary.root);
      const clone = await measured("clone", () => this.#ensureClone(primary, this.#ownedInputs, layout));
      const workspace = authority?.phase === "completed" ? primary.root : "workspace";
      if (!clone.shared) await measured("workspace-fetch", () => runGit(["fetch", workspace, "+refs/heads/main:refs/remotes/workspace/main"], {
        cwd: clone.releaseRoot,
        timeoutMs: null,
      }));
      await measured("origin-fetch", () => runGit(["fetch", "--prune", "origin", "+refs/heads/main:refs/remotes/origin/main"], {
        cwd: clone.releaseRoot,
        timeoutMs: null,
      }));
      if (await measured("baseline-check", () => gitMaybe(["cat-file", "-e", `${baseline}^{commit}`], { cwd: clone.releaseRoot })) === null) {
        if (clone.shared) throw new Error("Published baseline is absent from the registered Git repository");
        await measured("baseline-fetch", () => runGit(["fetch", workspace, baseline], { cwd: clone.releaseRoot, timeoutMs: null }));
      }
      const localMain = primary.mainCommit;
      const originMain = await runGit(["rev-parse", "refs/remotes/origin/main^{commit}"], { cwd: clone.releaseRoot });
      const { localContainsPublished, publishedContainsLocal, originContainsPublished } = await measured("ancestry", async () => {
      const localContainsPublished = await gitMaybe(["merge-base", "--is-ancestor", baseline, localMain], {
        cwd: clone.releaseRoot,
      }) !== null;
      const publishedContainsLocal = await gitMaybe(["merge-base", "--is-ancestor", localMain, baseline], {
        cwd: clone.releaseRoot,
      }) !== null;
      if (!localContainsPublished && !publishedContainsLocal) {
        throw new Error(`last published revision ${baseline} is unrelated to local main ${localMain}`);
      }
      const originContainsPublished = await gitMaybe(["merge-base", "--is-ancestor", baseline, originMain], {
        cwd: clone.releaseRoot,
      }) !== null;
      if (!originContainsPublished) {
        throw new Error(`last published revision ${baseline} is not an ancestor of origin/main ${originMain}`);
      }
      return { localContainsPublished, publishedContainsLocal, originContainsPublished };
      });
      const commitIds = await measured("revision-list", async () => new Set([
        ...(localContainsPublished ? await revisionList(clone.releaseRoot, [localMain, `^${baseline}`]) : []),
        ...await revisionList(clone.releaseRoot, [originMain, `^${baseline}`]),
        ...(!localContainsPublished && publishedContainsLocal
          ? await revisionList(clone.releaseRoot, [baseline, `^${localMain}`])
          : []),
      ]));
      const commits = await measured("disclosures", async () => {
        const commits = [];
        for (const commit of commitIds) commits.push(await disclosedCommit(clone.releaseRoot, commit, {
          localMain,
          originMain,
        }));
        return commits;
      }, { commitCount: commitIds.size });
      const approved = String(approvedLocalMainCommit ?? "").trim() === localMain
        && String(approvedOriginMainCommit ?? "").trim() === originMain;
      const audit = {
        projectRoot: primary.root,
        publishedRevision: baseline,
        localMain,
        originMain,
        commits,
        changed: commits.length > 0,
        diverged: localMain !== originMain,
        localContainsPublished,
        publishedContainsLocal,
        originContainsPublished,
        approved,
        approvalRequired: (commits.length > 0 || localMain !== originMain) && !approved,
      };
      const finalPrimary = await measured("final-primary", () => primarySnapshot(primary.root));
      assertPrimarySnapshot(finalPrimary, "main review");
      if (
        finalPrimary.headCommit !== primary.headCommit
        || finalPrimary.mainCommit !== primary.mainCommit
        || finalPrimary.branchRef !== primary.branchRef
        || finalPrimary.dirty.indexFingerprint !== primary.dirty.indexFingerprint
      ) {
        throw new Error("registered primary Workspace changed during main review");
      }
      return audit;
    })));
  }

  #legacyLayout(primaryRoot) {
    const repositoryKey = taskRepositoryKey(primaryRoot);
    const authority = this.#readPreparationAuthority(primaryRoot);
    let storage = this.releaseRepositoriesRoot;
    if (authority) {
      const expected = preparationIsolationLayout(this.dataDir, primaryRoot, authority.requestId, authority.argumentsHash);
      if (authority.isolation?.dataDir !== expected.dataDir || authority.isolation.projectRoot !== primaryRoot
          || authority.isolation.key !== expected.key) throw new Error("Preparation candidate routing identity changed");
      storage = path.join(expected.dataDir, "release-repositories");
    }
    const root = path.join(storage, repositoryKey);
    return {
      repositoryKey,
      root,
      releaseRoot: path.join(root, "repository"),
      evidenceRoot: path.join(root, "evidence"),
      checkpointFile: path.join(root, "checkpoint.json"),
    };
  }

  async #layout(primaryRoot) {
    const legacy = this.#legacyLayout(primaryRoot);
    if (this.#isolationContext || this.#readPreparationAuthority(primaryRoot)) return legacy;
    const shared = await activeReleaseWorktree(this.dataDir, primaryRoot);
    if (!shared) return legacy;
    if (shared.receipt.phase !== "succeeded") {
      throw new Error("Continue the original PreRelease worktree migration before preparing another candidate");
    }
    return { ...legacy, ...shared, shared: true };
  }

  async #assertManagedReleaseCheckout(layout) {
    const marker = layout.shared
      ? await assertSharedReleaseWorktree(layout, (cwd, args) => runGit(args, { cwd }))
      : await assertReleaseCloneForPublication({ repositoryRoot: layout.releaseRoot });
    return { ...marker, releaseGitDir: marker.releaseGitDir ?? marker.releaseGitCommonDir };
  }

  async readConfirmedAwaitPrefix({ projectRoot, workspaceId, readAcceptedAwaitOutcome, includeAcceptOperationId = false } = {}) {
    return measureTaskOperation("native:await-prefix", async () => {
      const primary = await repositoryDirectories(projectRoot);
      if (!samePath(primary.root, projectRoot) || this.#readPreparationAuthority(primary.root)
          || this.#isolationContext) return null;
      const layout = await this.#layout(primary.root);
      if (layout.shared && layout.receipt.plan.workspaceId !== workspaceId) return null;
      const checkpointBytes = await awaitEvidenceBytes(layout.checkpointFile, { optional: true });
      const checkpoint = checkpointBytes && JSON.parse(checkpointBytes);
      if (checkpoint?.phase !== "prepared" || checkpoint.compositionPolicy !== NATIVE_RELEASE_POLICY) return null;
      const journal = await readJson(path.join(layout.root, "native-preparation.json"));
      if (journal?.phase === "prepared") {
        throw interruptedAwaitRefusal("unresolved preparation needs its original reconciliation");
      }
      const { manifestHash, preReleaseHead: head, planRevision } = checkpoint;
      const fromJournal = journal?.phase === "completed" && journal.manifestHash === manifestHash && journal.target === head;
      const requestId = checkpoint.acceptOperationId ?? (fromJournal ? journal.requestId : null);
      const migration = layout.shared && layout.receipt.manifestHash === manifestHash
        && layout.receipt.plan.head === head ? layout.receipt : null;
      const outcome = !migration && requestId ? readAcceptedAwaitOutcome(requestId) : null;
      const proof = outcome?.result?.evidence?.nativeAwaitProof;
      if (!migration && (outcome?.result?.task?.workflowStatus !== "awaiting_implementation" || outcome.result.rollback || !proof
          || proof.version !== 1 || proof.operationId !== requestId || proof.workspaceId !== workspaceId
          || !samePath(proof.repositoryRoot, primary.root) || proof.planRevision !== planRevision
          || proof.manifestHash !== manifestHash || proof.head !== head
          || !/^[a-f0-9]{40}$/u.test(proof.tree) || (fromJournal && proof.tree !== journal.targetTree))) return null;
      const tree = migration?.plan.tree ?? proof.tree;
      const manifest = await readSharedReleaseEvidence(layout.evidenceRoot, manifestHash);
      if (manifest.workspaceId !== workspaceId || manifest.planRevision !== planRevision
          || manifest.compositionPolicy !== NATIVE_RELEASE_POLICY || manifest.baseCommit !== checkpoint.baseCommit
          || !samePath(manifest.primaryRoot, primary.root) || !samePath(manifest.primaryGitCommonDir, primary.commonDir)) {
        throw new Error("Confirmed PreRelease manifest differs from its original");
      }
      const tasks = normalizedFrozenTasks(manifest.tasks);
      if (!migration && !tasks.some(task => task.taskId === outcome.taskId
          && task.resultCommit === outcome.result.evidence.resultCommit)) {
        throw new Error("Confirmed PreRelease manifest does not contain its original result");
      }
      const current = await runGit(["--no-replace-objects", "rev-parse",
        PRERELEASE_REF + "^{commit}", PRERELEASE_REF + "^{tree}"], { cwd: layout.releaseRoot });
      if (current.split(/\r?\n/u).join(" ") !== head + " " + tree) {
        if (layout.shared) return null; // Adopted checkout changes use the existing full proof.
        const [currentHead] = current.split(/\r?\n/u);
        // The slow append verifies a manual descendant against all selected results.
        if (currentHead !== head && await gitMaybe(["--no-replace-objects", "merge-base", "--is-ancestor", head, currentHead],
          { cwd: layout.releaseRoot }) !== null) return null;
        throw new Error("Confirmed PreRelease ref changed");
      }
      recordTaskOperationTiming("native:accepted-prefix-size", { count: tasks.length });
      return { head, tree, manifestHash, manifest, tasks, checkpointHash: sha256(checkpointBytes),
        ...(includeAcceptOperationId && requestId && !migration ? { acceptOperationId: requestId } : {}),
        ...(layout.shared && layout.receipt.plan.reviewedMain ? { reviewedMain: layout.receipt.plan.reviewedMain } : {}) };
    });
  }

  async #reviewedAppendMain(projectRoot, layout, workspaceId, publishedBase) {
    const approval = layout.shared && layout.receipt.plan.workspaceId === workspaceId
      ? layout.receipt.plan.reviewedMain : null;
    if (!approval || approval.publishedBaseCommit !== publishedBase
        || await durablePublishedRevision(this.#environment, projectRoot) !== publishedBase) return null;
    const main = await runGit(["--no-replace-objects", "rev-parse", "refs/heads/main^{commit}"], { cwd: projectRoot });
    return main === approval.agreedMainCommit ? main : null;
  }

  async #reviewedRebuildHistory({ git, integrateGit = git, projectRoot, layout, workspaceId, publishedBase,
    baseCommit, tasks, before, captured }) {
    const agreedMain = layout.shared ? layout.receipt.plan.reviewedMain?.agreedMainCommit : null;
    const direct = tasks.filter(task => task.baseCommit === agreedMain);
    const candidates = captured === undefined && before
      ? tasks.filter(task => task.baseCommit !== agreedMain && task.integrations?.length) : [];
    if (!captured && (!agreedMain || agreedMain === baseCommit || !direct.length && !candidates.length)) return null;
    const reviewed = await this.#reviewedAppendMain(projectRoot, layout, workspaceId, publishedBase);
    if (!reviewed || await gitMaybe(["--no-replace-objects", "merge-base", "--is-ancestor", baseCommit, reviewed],
      { cwd: projectRoot }) === null) {
      if (captured) throw new Error("Prepared PreRelease reviewed main changed");
      return null;
    }
    const selected = [...direct];
    const rechecks = [];
    let binding = captured ?? null;
    if (captured) {
      const manifest = { workspaceId, baseCommit, baseProvenance: { publishedBaseCommit: publishedBase },
        reviewedRebuild: captured };
      if (captured.main !== reviewed) throw new Error("Prepared PreRelease reviewed main changed");
      const read = this.#reviewedAppendReader({ git, integrateGit, projectRoot, layout });
      for (const [task, proof] of await readReviewedRebuildIntegrates(manifest, tasks, read)) {
        selected.push(task);
        rechecks.push(proof.verify);
      }
    } else {
      const integrates = [];
      for (const task of candidates) {
        const proof = await readReviewedIntegrateMain({ git, integrateGit, task, projectRoot,
          dataDir: this.#publicationDataDir, workspaceId, reviewedMain: reviewed, compositionBase: baseCommit,
          prefixHead: before });
        if (!proof) continue;
        selected.push(task);
        rechecks.push(proof.verify);
        integrates.push({ taskId: task.taskId, resultCommit: task.resultCommit, ...proof.binding });
      }
      if (integrates.length) binding = { before, main: reviewed, integrates };
    }
    return selected.length ? { main: reviewed, tasks: selected, binding, rechecks } : null;
  }

  #reviewedAppendReader({ git, integrateGit = git, projectRoot, layout }) {
    return async (manifest, task) => {
      const rebuild = manifest.reviewedRebuild;
      const integrate = rebuild?.integrates.find(entry => entry.taskId === task.taskId
        && entry.resultCommit === task.resultCommit);
      const { before, reviewedHistoryBase, reviewedIntegrate } = manifest.commonGitAppend ?? {
        before: rebuild?.before, reviewedHistoryBase: rebuild?.main, reviewedIntegrate: integrate,
      };
      const plan = layout.shared ? layout.receipt.plan : null;
      const approval = plan?.reviewedMain;
      if (!reviewedIntegrate || !approval || plan.workspaceId !== manifest.workspaceId
          || approval.publishedBaseCommit !== manifest.baseProvenance?.publishedBaseCommit
          || approval.agreedMainCommit !== reviewedHistoryBase) return null;
      const readCurrentMain = () => this.#layout(projectRoot).then(current =>
        this.#reviewedAppendMain(projectRoot, current, manifest.workspaceId, approval.publishedBaseCommit));
      if (rebuild && await readCurrentMain() !== reviewedHistoryBase) return null;
      // The former PreRelease tip and the exact Integrate merge need not be in
      // the prepared candidate's isolated object closure.
      const proof = await readReviewedIntegrateMain({ git: rebuild ? integrateGit : git, integrateGit, task,
        projectRoot, dataDir: this.#publicationDataDir,
        workspaceId: manifest.workspaceId, reviewedMain: reviewedHistoryBase, compositionBase: manifest.baseCommit,
        prefixHead: before, expected: reviewedIntegrate });
      if (!rebuild || !proof) return proof;
      return { ...proof, verify: async () => {
        if (await readCurrentMain() !== reviewedHistoryBase) throw new Error("Prepared PreRelease reviewed main changed");
        await proof.verify();
      } };
    };
  }

  async canAppendConfirmedAwaitResult({ projectRoot, prefix, taskBaseCommit }) {
    const baseCommit = prefix.manifest.baseCommit;
    if (baseCommit === taskBaseCommit || await gitMaybe(["--no-replace-objects", "merge-base", "--is-ancestor",
      taskBaseCommit, baseCommit], { cwd: projectRoot }) !== null) return true;
    if (!prefix.reviewedMain) return false;
    const reviewed = await this.#reviewedAppendMain(projectRoot, await this.#layout(projectRoot),
      prefix.manifest.workspaceId, prefix.manifest.baseProvenance?.publishedBaseCommit);
    return reviewed === taskBaseCommit;
  }

  async migratePreReleaseWorktree({ projectRoot, workspaceId, requestId, expectedDigest = null, readAwaitResults,
    approvedLocalMainCommit = null, approvedOriginMainCommit = null } = {}) {
    if (!workspaceId || typeof requestId !== "string" || !requestId.trim()
        || expectedDigest !== null && !/^[a-f0-9]{64}$/u.test(expectedDigest)) {
      throw new Error("PreRelease migration requires its Workspace, original request and exact preview digest");
    }
    if (typeof readAwaitResults !== "function") throw new Error("PreRelease migration requires the current Await owner");
    const primaryRoot = await repositoryRoot(projectRoot);
    if (!samePath(projectRoot, primaryRoot) || this.#readPreparationAuthority(primaryRoot) || this.#isolationContext) {
      throw new Error("PreRelease migration requires the registered primary and no isolated preparation owner");
    }
    const legacy = this.#legacyLayout(primaryRoot), shared = sharedReleaseLayout(legacy.root);
    return this.withAwaitTransition(workspaceId, awaitLease => this.#repositoryOwner
      .withNativeRepositoryOwner({ sourceRoot: primaryRoot, repositoryRoot: legacy.releaseRoot }, ({ lease, objects }) =>
        withPreparationGitIsolation(this.dataDir, () => withInterprocessLocks([
          path.join(this.dataDir, "locks", `release-git-${legacy.repositoryKey}`),
        ], async releaseLease => {
          const gitAt = (cwd, args, options) => runGit(args, { ...options, cwd });
          const primaryGit = (args, options) => gitAt(primaryRoot, args, options);
          const sourceGit = (args, options) => gitAt(legacy.releaseRoot, args, options);
          await assertPlainIsolationPath(shared.root);
          const previous = await activeReleaseWorktree(this.dataDir, primaryRoot);
          if (previous && (previous.receipt.plan.requestId !== requestId
              || previous.receipt.plan.workspaceId !== workspaceId
              || (previous.receipt.plan.reviewedMain?.approvedLocalMainCommit ?? null) !== approvedLocalMainCommit
              || (previous.receipt.plan.reviewedMain?.approvedOriginMainCommit ?? null) !== approvedOriginMainCommit
              || expectedDigest !== null && previous.receipt.digest !== expectedDigest)) {
            throw new Error("PreRelease worktree migration already has a different original");
          }
          if (previous?.receipt.phase === "succeeded") return previous.receipt;
          const readSource = async () => {
            const source = await this.#readWorktreeMigrationSource(legacy, primaryRoot, workspaceId, requestId, readAwaitResults);
            if (approvedLocalMainCommit === null && approvedOriginMainCommit === null) return source;
            const publishedBaseCommit = await durablePublishedRevision(this.#environment, primaryRoot);
            const reviewedMain = normalizedBaseProvenance({ schemaVersion: 1, kind: NATIVE_MAIN_PROVENANCE,
              publishedBaseCommit, agreedMainCommit: source.plan.main, approvedLocalMainCommit, approvedOriginMainCommit });
            if (reviewedMain.approvedLocalMainCommit !== reviewedMain.approvedOriginMainCommit
                || source.manifest.baseProvenance?.publishedBaseCommit !== publishedBaseCommit
                || (await primaryGit(["ls-remote", "origin", "refs/heads/main"])).split(/\s/u)[0] !== approvedOriginMainCommit) {
              throw new Error("PreRelease migration reviewed main or published floor changed");
            }
            await primaryGit(["--no-replace-objects", "merge-base", "--is-ancestor", publishedBaseCommit, reviewedMain.agreedMainCommit]);
            return { ...source, plan: { ...source.plan, reviewedMain } };
          };
          const original = await readSource();
          const { plan, checkpoint, manifest } = original;
          const digest = migrationDigest(plan);
          if (previous && previous.receipt.digest !== digest) throw new Error("PreRelease migration source changed after intake");
          if (expectedDigest !== null && expectedDigest !== digest) {
            throw new Error("PreRelease migration source changed after preview");
          }
          try {
            const git = plan.sourceRoot ? sourceGit : primaryGit;
            const prior = releaseContentWitness(git, plan.preparedHead, manifest, null);
            await prior.verify();
            await assertRetainedReleaseResults(git, prior.tasks, plan.head, plan.tree, prior);
          } catch (error) {
            if (expectedDigest !== null || error.code !== "RELEASE_SELECTED_CONTENT_MISSING") throw error;
            return { phase: "preview", plan, digest, selectedContent: {
              status: "blocked", taskId: error.taskId, resultCommit: error.resultCommit, missingPaths: error.missingPaths,
            } };
          }
          if (expectedDigest === null) return { phase: "preview", plan, digest, selectedContent: { status: "verified" } };
          const assertCurrent = async () => {
            await awaitLease.assertOwned();
            await releaseLease.assertOwned();
            await lease.assertOwned();
            const current = await readSource();
            if (migrationDigest(current.plan) !== digest) throw new Error("PreRelease migration source changed during transfer");
          };
          const branch = () => gitMaybe(["rev-parse", "--verify", `${PRERELEASE_REF}^{commit}`], { cwd: primaryRoot });
          const worktreePresent = await lstat(shared.releaseRoot).then(() => true, error => {
            if (error.code === "ENOENT") return false;
            throw error;
          });
          if (!previous && (worktreePresent || await branch() !== null)) throw new Error("Common Git already has a PreRelease holder");
          await assertCurrent();
          if (!previous) await writeJsonAtomic(shared.migrationFile, { phase: "requested", plan, digest });
          const closure = ["rev-list", "--objects", "--quiet", "--missing=print", plan.head];
          if (plan.sourceRoot && await sourceGit(closure)) throw new Error("Original PreRelease Git history is incomplete");
          if (plan.sourceRoot && await gitMaybe(closure, { cwd: primaryRoot }) !== "") {
            await primaryGit(["fetch", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", legacy.releaseRoot, plan.head]);
          }
          if (await primaryGit(closure)) throw new Error("Imported PreRelease Git history is incomplete");
          await assertCurrent();
          const reason = `Agent Hub PreRelease ${digest}`;
          if (!worktreePresent) await primaryGit(["worktree", "add", "--detach", "--lock", "--reason", reason,
            shared.releaseRoot, plan.head]);
          const gitDir = await assertOwnedLinkedCheckout({ root: shared.releaseRoot, primaryRoot,
            commonDir: plan.primaryGitCommonDir, reason, gitAt });
          const git = (args, options) => gitAt(shared.releaseRoot, args, options);
          if (await git(["rev-parse", "HEAD^{commit}"]) !== plan.head
              || await git(["rev-parse", "HEAD^{tree}"]) !== plan.tree
              || await git(["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"])) {
            throw new Error("Migrated PreRelease worktree does not match the confirmed exact source");
          }
          await assertCurrent();
          const currentBranch = await branch();
          if (currentBranch !== null && currentBranch !== plan.head) throw new Error("Common PreRelease changed during migration");
          const retainedRef = `refs/agent-hub/prerelease-migrations/${digest}`;
          const retained = await gitMaybe(["rev-parse", "--verify", retainedRef], { cwd: shared.releaseRoot });
          if (retained !== null && retained !== plan.head) throw new Error("Retained PreRelease migration ref changed");
          const compare = (ref, present) => present ? `verify ${ref} ${plan.head}` : `create ${ref} ${plan.head}`;
          await git(["update-ref", "--stdin"], { input: [
            `verify refs/heads/main ${plan.main}`, compare(PRERELEASE_REF, currentBranch),
            compare(retainedRef, retained), "",
          ].join("\n") });
          const symbolic = await gitMaybe(["symbolic-ref", "-q", "HEAD"], { cwd: shared.releaseRoot });
          if (symbolic && symbolic !== PRERELEASE_REF) throw new Error("Migrated checkout has a different branch");
          if (!symbolic) await git(["symbolic-ref", "HEAD", PRERELEASE_REF]);
          const marker = { schemaVersion: 1, kind: RELEASE_WORKTREE_KIND, migrationDigest: digest,
            managedRoot: this.releaseRepositoriesRoot, primaryRoot, primaryGitCommonDir: plan.primaryGitCommonDir,
            releaseRoot: shared.releaseRoot, releaseGitDir: gitDir, releaseGitCommonDir: plan.primaryGitCommonDir };
          const markerFile = path.join(gitDir, RELEASE_WORKTREE_MARKER);
          const existingMarker = await readReleaseWorktreeRecord(markerFile);
          if (existingMarker && stableManifest(existingMarker) !== stableManifest(marker)) {
            throw new Error("PreRelease worktree marker changed after intake");
          }
          if (!existingMarker) await writeJsonAtomic(markerFile, marker);
          const migratedManifest = { ...manifest, releaseRoot: shared.releaseRoot, releaseGitCommonDir: plan.primaryGitCommonDir,
            worktreeMigration: { digest, retainedRef, head: plan.head, tree: plan.tree, preparedHead: plan.preparedHead } };
          const manifestHash = sha256(stableManifest(migratedManifest));
          const manifestFile = path.join(shared.evidenceRoot, `${manifestHash}.json`);
          await writeJsonAtomic(manifestFile, migratedManifest);
          await writeJsonAtomic(shared.checkpointFile, { ...checkpoint, phase: "prepared", preReleaseHead: plan.head,
            manifestHash, manifestFile });
          await assertCurrent();
          const receipt = { phase: "succeeded", plan, digest, retainedRef, manifestHash };
          await assertSharedReleaseWorktree({ ...shared, receipt }, gitAt);
          if (await branch() !== plan.head || await git(["rev-parse", "HEAD^{commit}"]) !== plan.head) {
            throw new Error("Migrated PreRelease changed before activation");
          }
          await writeJsonAtomic(shared.migrationFile, receipt);
          return receipt;
        }), lease, objects)));
  }

  async #readWorktreeMigrationSource(legacy, primaryRoot, workspaceId, requestId, readAwaitResults) {
    if (this.#readPreparationAuthority(primaryRoot)) throw new Error("An isolated preparation owns this PreRelease");
    const primary = await primarySnapshot(primaryRoot);
    assertPrimarySnapshot(primary, "PreRelease worktree migration");
    const shared = sharedReleaseLayout(legacy.root);
    const awaitResults = migrationSelection(await readAwaitResults(workspaceId, primaryRoot));
    const primaryPlan = { kind: RELEASE_WORKTREE_KIND, requestId, workspaceId, primaryRoot,
      primaryGitCommonDir: primary.commonDir, main: primary.mainCommit,
      primaryIndex: primary.dirty.indexFingerprint, primaryFiles: primary.dirty.fingerprint,
      releaseRoot: shared.releaseRoot, awaitResults };
    if (!await lstat(legacy.releaseRoot).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    })) {
      if (awaitResults.length) throw new Error("Legacy PreRelease is required for the current Await set");
      if (await lstat(legacy.checkpointFile).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      })) throw new Error("Legacy PreRelease evidence exists without its original repository");
      const head = primary.mainCommit;
      const tree = await runGit(["rev-parse", `${head}^{tree}`], { cwd: primaryRoot });
      const planRevision = taskGitIdentityHash({ workspaceId, primaryRoot, main: head, tasks: [] });
      const manifest = { schemaVersion: 2, compositionPolicy: NATIVE_RELEASE_POLICY, workspaceId, planRevision,
        primaryRoot, primaryGitCommonDir: primary.commonDir, baseCommit: head, tasks: [], merges: [] };
      return { plan: { ...primaryPlan, sourceRoot: null, head, tree, preparedHead: head },
        manifest, checkpoint: { schemaVersion: 2, compositionPolicy: NATIVE_RELEASE_POLICY, planRevision, baseCommit: head } };
    }
    const marker = await this.#assertManagedReleaseCheckout(legacy);
    if (!samePath(marker.primaryRoot, primaryRoot) || !samePath(marker.primaryGitCommonDir, primary.commonDir)) {
      throw new Error("Legacy PreRelease belongs to another registered repository");
    }
    const journal = await awaitEvidenceBytes(path.join(legacy.root, "native-preparation.json"), { optional: true });
    if (journal && !["completed", "rolled_back"].includes(JSON.parse(journal).phase)) {
      throw new Error("Resolve the exact original PreRelease preparation before migration");
    }
    const checkpointBytes = await awaitEvidenceBytes(legacy.checkpointFile);
    const checkpoint = JSON.parse(checkpointBytes);
    if (!["prepared", "frozen"].includes(checkpoint.phase) || !/^[a-f0-9]{64}$/u.test(checkpoint.manifestHash ?? "")) {
      throw new Error("Legacy PreRelease does not have confirmed prepared evidence");
    }
    const manifestFile = path.join(legacy.evidenceRoot, `${checkpoint.manifestHash}.json`);
    const bytes = await awaitEvidenceBytes(manifestFile);
    const manifest = JSON.parse(bytes);
    if (!samePath(checkpoint.manifestFile, manifestFile) || sha256(bytes) !== checkpoint.manifestHash
        || manifest.compositionPolicy !== NATIVE_RELEASE_POLICY || manifest.workspaceId !== workspaceId
        || manifest.planRevision !== checkpoint.planRevision || manifest.baseCommit !== checkpoint.baseCommit
        || !samePath(manifest.primaryRoot, primaryRoot) || !samePath(manifest.releaseRoot, legacy.releaseRoot)) {
      throw new Error("Legacy PreRelease checkpoint and manifest disagree");
    }
    if (stableManifest(migrationSelection(manifest.tasks)) !== stableManifest(awaitResults)) {
      throw new Error("Legacy PreRelease manifest differs from the current Await set");
    }
    const git = (args, options) => runGit(args, { ...options, cwd: legacy.releaseRoot });
    const head = await git(["rev-parse", `${PRERELEASE_REF}^{commit}`]);
    const tree = await git(["rev-parse", `${head}^{tree}`]);
    const preparedHead = checkpoint.preReleaseHead;
    const branch = await git(["symbolic-ref", "HEAD"]);
    if (![PRERELEASE_REF, "refs/heads/main"].includes(branch) || await git(["rev-parse", "HEAD^{commit}"]) !== head
        || await git(["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"])) {
      throw new Error("Legacy PreRelease is not an exact clean checkout");
    }
    await git(["merge-base", "--is-ancestor", preparedHead, head]);
    await git(["merge-base", "--is-ancestor", primary.mainCommit, head]);
    const plan = { ...primaryPlan, sourceRoot: legacy.releaseRoot, sourceGitDir: marker.releaseGitDir,
      head, tree, preparedHead, checkpointSha256: sha256(checkpointBytes), manifestSha256: checkpoint.manifestHash,
      journalSha256: journal ? sha256(journal) : null };
    return { plan, manifest, checkpoint };
  }

  async #legacyDevTreeComparison(git, { head, tree, legacyCommit, baseCommit = null }) {
    const [mergedTree, ...entries] = String(await git([
      "merge-tree", "--write-tree", "--no-messages", "--name-only", "-z",
      ...(baseCommit ? [`--merge-base=${baseCommit}`] : []), head, legacyCommit,
    ], { rawOutput: true, acceptableExitCodes: [1] })).split("\0");
    const conflicts = entries.filter(Boolean);
    return { mergedTree, conflicts, uniquePaths: mergedTree === tree ? "" : await git(["diff", "--name-only", tree, mergedTree]) };
  }

  async #projectLegacyDevTree(git, { legacyCommit, baseCommit, before, after }) {
    const beforeTree = await git(["rev-parse", `${before}^{tree}`]);
    const retained = await this.#legacyDevTreeComparison(git, {
      head: before, tree: beforeTree, legacyCommit, baseCommit,
    });
    if (retained.conflicts.length || retained.mergedTree !== beforeTree) {
      throw new Error("The confirmed legacy composition was missing before the migration Integrate");
    }
    // Apply just the verified migration delta to the legacy tree, without bringing
    // other Test work in the preceding dev tree into the legacy Await evidence.
    return composeDevTrees(git, { base: before, head: legacyCommit, incoming: after });
  }

  async #readLegacyDevCoverage(git, { root, workspaceId, head, tree }) {
    const file = path.join(this.releaseRepositoriesRoot, taskRepositoryKey(root), "dev-activation.json");
    const receipt = await readReleaseWorktreeRecord(file);
    const { plan } = receipt ?? {};
    if (!plan?.legacyCoverage) return null;
    if (migrationDigest(plan) !== receipt.digest || plan.workspaceId !== workspaceId || !samePath(plan.projectRoot, root)
        || !/^[a-f0-9]{40}$/u.test(plan.legacyCoverage.baseCommit ?? "")
        || plan.archiveRef !== `refs/agent-hub/legacy-prerelease/${plan.legacyCommit}`
        || await git(["rev-parse", "--revs-only", PRERELEASE_REF])
        || await git(["rev-parse", "--revs-only", plan.archiveRef]) !== plan.legacyCommit
        || await git(["rev-parse", `${plan.legacyCommit}^{tree}`]) !== plan.legacyTree) {
      throw new Error("Legacy dev activation source identity changed");
    }
    const { baseCommit, migration } = plan.legacyCoverage;
    let legacyCommit = plan.legacyCommit;
    if (migration) {
      if (await git(["merge-base", migration.after, head]) !== migration.after) return null;
      legacyCommit = await this.#projectLegacyDevTree(git, { legacyCommit, baseCommit,
        before: migration.before, after: migration.after });
      if (legacyCommit !== migration.projectedTree) throw new Error("Legacy migration projection changed");
    }
    const comparison = await this.#legacyDevTreeComparison(git, { head, tree, legacyCommit, baseCommit });
    if (comparison.conflicts.length || comparison.mergedTree !== tree) return null;
    return { ...plan.legacyCoverage, digest: receipt.digest };
  }

  async pinDevRelease({ projectRoot, workspaceId, releaseTaskId, commit = null, tree = null,
    readReleaseTask, readReleaseTasks, readTaskDevHistory } = {}) {
    if ((commit !== null || tree !== null) && ![commit, tree].every(oid => /^[a-f0-9]{40}$/u.test(oid ?? ""))) {
      throw new Error("Build requires the exact candidate commit and tree");
    }
    return this.withAwaitTransition(workspaceId, awaitLease => this.#repositoryOwner
      .withDevReleaseOwned(projectRoot, async ({ root, dev, assertOwned, gitAt }) => {
        const git = (args, options) => gitAt(root, args, options);
        const task = readReleaseTask(releaseTaskId);
        if (!task || task.status === "done" || task.workspaceId !== workspaceId) {
          throw new Error("Release Task is not open in this Workspace");
        }
        const { directory, reason, receiptFile, releaseRef, sourceRef, sourceRoot, build } =
          devReleaseWorktrees(this.dataDir, root, releaseTaskId, commit);
        await assertPlainIsolationPath(directory);
        const commonDir = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
        const clean = ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"];
        const readRef = name => git(["rev-parse", "--revs-only", name]);
        const treeAt = oid => git(["rev-parse", "--verify", `${oid}^{tree}`]);
        const assertLease = async () => { await awaitLease.assertOwned(); await assertOwned(); };
        let receipt = await readReleaseWorktreeRecord(receiptFile);
        if (!receipt) {
          if (commit) throw new Error("Pin the release source before pinning a build");
          const tasks = [];
          const decisions = [];
          const pinnedTree = await treeAt(dev.headCommit);
          let legacyCoverage;
          let reverts;
          for (const item of readReleaseTasks(workspaceId)) {
            if (item.id === releaseTaskId || item.status === "done"
                || !["testing", "awaiting_implementation"].includes(item.workflowStatus)) continue;
            const result = item.gitReferences.find(value => samePath(value.projectRoot, root));
            if (!result) continue;
            let verified;
            let historical;
            let results;
            try {
              ({ results } = readTaskDevHistory(item.id, root));
              verified = await verifyDevIntegrationReceipt(git, { head: dev.headCommit, resultCommit: result.resultCommit, results });
            } catch (error) {
              if (item.workflowStatus === "awaiting_implementation" && error.code === "TASK_DEV_RESULT_MISSING") {
                legacyCoverage ??= await this.#readLegacyDevCoverage(git, {
                  root, workspaceId, head: dev.headCommit, tree: pinnedTree,
                }) ?? false;
                historical = legacyCoverage?.results?.find(saved => saved.taskId === item.id
                  && saved.taskRevision === item.releaseRevision && saved.resultCommit === result.resultCommit);
              }
              if (!historical) {
                throw new Error(`Pinned dev does not verify the current result for ${item.taskNumber || item.id}: ${error.message}`, { cause: error });
              }
            }
            const member = { taskId: item.id, taskNumber: item.taskNumber, title: item.title,
              workflowStatus: item.workflowStatus, resultCommit: result.resultCommit,
              ...(verified ? { integrationOperationId: verified.integrationOperationId }
                : { legacyAcceptance: { activationDigest: legacyCoverage.digest, manifestHash: legacyCoverage.manifestHash } }),
            };
            reverts ??= await devReleaseReverts(git, dev.headCommit);
            const changes = await devReleaseTaskChanges(git, { branch: result.branch, resultCommit: result.resultCommit,
              results: verified ? results : [], reverts });
            if (changes.newCommits.length || changes.devReverts.length) decisions.push({ ...member, ...changes });
            tasks.push(member);
          }
          if (decisions.length) return { decisionRequired: true, commit: dev.headCommit, tree: pinnedTree,
            choices: ["integrate", "defer"], tasks: decisions };
          tasks.sort((a, b) => a.taskId.localeCompare(b.taskId));
          const source = { workspaceId, releaseTaskId, projectRoot: root, mainCommit: dev.mainCommit,
            commit: dev.headCommit, tree: pinnedTree, tasks };
          await assertLease();
          await mkdir(directory, { recursive: true });
          receipt = { source, digest: migrationDigest(source) };
          await writeJsonAtomic(receiptFile, receipt);
        }
        const { source, digest } = receipt;
        if (migrationDigest(source) !== digest || source.workspaceId !== workspaceId || source.releaseTaskId !== releaseTaskId
            || !samePath(source.projectRoot, root) || await treeAt(source.commit) !== source.tree) {
          throw new Error("Pinned dev release identity changed");
        }
        const present = await readRef(sourceRef);
        if (!present) {
          await assertLease();
          await git(["update-ref", "--stdin"], { input:
            `create ${sourceRef} ${source.commit}\ncreate ${releaseRef} ${source.commit}\n` });
        } else if (present !== source.commit) throw new Error("Pinned release source ref changed");
        const ensureCheckout = async (target, checkoutReason, start, detached) => {
          await assertPlainIsolationPath(target);
          await mkdir(path.dirname(target), { recursive: true });
          if (!await fileExists(path.join(target, ".git"))) {
            await assertLease();
            await git(["worktree", "add", ...(detached ? ["--detach"] : []),
              "--lock", "--reason", checkoutReason, target, start]);
          }
          await assertOwnedLinkedCheckout({ root: target, primaryRoot: root, commonDir, reason: checkoutReason, gitAt });
        };
        await ensureCheckout(sourceRoot, reason, releaseRef.replace(/^refs\/heads\//u, ""), false);
        if (!commit) return { ...receipt, releaseRoot: sourceRoot, retainedRef: sourceRef };
        const buildRef = build.ref;
        const pin = await readRef(buildRef);
        if (await treeAt(commit) !== tree || await git(["merge-base", source.commit, commit]) !== source.commit
            || await git(["rev-list", "-1", "--min-parents=2", commit, `^${source.commit}`])) {
          throw new Error("Build candidate must retain the pinned dev history with linear release preparation commits");
        }
        if (!pin) {
          const checklistLinks = new Set(task.checklist.map(item => item.linkedTaskId ?? item.releaseReference?.taskId));
          if (source.tasks.some(item => !checklistLinks.has(item.taskId))) {
            throw new Error("Link the pinned dev Tasks in the release Task checklist before building");
          }
          if (await gitAt(sourceRoot, ["symbolic-ref", "HEAD"]) !== releaseRef
              || await gitAt(sourceRoot, ["rev-parse", "HEAD^{commit}"]) !== commit || await gitAt(sourceRoot, clean)) {
            throw new Error("Build input is not the exact clean release checkout");
          }
          await assertLease();
          await git(["update-ref", "--stdin"], { input: `verify ${releaseRef} ${commit}\ncreate ${buildRef} ${commit}\n` });
        } else if (pin !== commit) throw new Error("Build ref changed");
        const buildRoot = build.root;
        await ensureCheckout(buildRoot, build.reason, commit, true);
        if (await gitAt(buildRoot, ["rev-parse", "HEAD^{commit}"]) !== commit
            || await gitAt(buildRoot, ["symbolic-ref", "-q", "HEAD"], { acceptableExitCodes: [1] })
            || await gitAt(buildRoot, clean)) throw new Error("Pinned build checkout changed");
        return { ...receipt, releaseRoot: buildRoot, commit, tree, retainedRef: buildRef };
      }));
  }

  async retireLegacyPreRelease({ projectRoot, workspaceId, expectedDigest = null, migrationTaskId = null,
    migrationOperationId = null, readAwaitResults, readTaskDevHistory, readMigrationTask } = {}) {
    return this.withAwaitTransition(workspaceId, awaitLease => this.#repositoryOwner
      .withDevReleaseOwned(projectRoot, async ({ root, dev, assertOwned, gitAt }) => {
        const git = (args, options) => gitAt(root, args, options);
        const active = await activeReleaseWorktree(this.dataDir, root);
        const receiptFile = path.join(this.releaseRepositoriesRoot, taskRepositoryKey(root), "dev-activation.json");
        const prior = await readReleaseWorktreeRecord(receiptFile);
        const live = await git(["rev-parse", "--revs-only", PRERELEASE_REF]);
        const old = live || prior?.plan?.legacyCommit;
        if (!old) return { status: "absent" };
        if (!active || active.receipt.plan.workspaceId !== workspaceId) {
          throw new Error("Cannot retire a Git ref outside the verified legacy Workspace checkout");
        }
        await assertSharedReleaseWorktree(active, gitAt);
        const archiveRef = `refs/agent-hub/legacy-prerelease/${old}`;
        const archive = await git(["rev-parse", "--revs-only", archiveRef]);
        if (!live) {
          if (!prior || migrationDigest(prior.plan) !== prior.digest || archive !== old
              || (expectedDigest && prior.digest !== expectedDigest)) {
            throw new Error("Legacy ref retirement cannot be verified");
          }
          return { ...prior, status: "retired" };
        }
        const journal = await readReleaseWorktreeRecord(path.join(active.root, "native-preparation.json"));
        if (journal && !["completed", "rolled_back"].includes(journal.phase)) {
          throw new Error("Resolve the original legacy Accept operation before retiring its branch");
        }
        const currentHead = await gitAt(active.releaseRoot, ["rev-parse", "HEAD^{commit}"]);
        const currentRef = await gitAt(active.releaseRoot, ["symbolic-ref", "-q", "HEAD"], { acceptableExitCodes: [1] });
        const clean = await gitAt(active.releaseRoot, ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"]);
        if (clean || currentHead !== old || (currentRef && currentRef !== PRERELEASE_REF)) {
          throw new Error("Retirement requires the exact clean owned legacy checkout");
        }
        const detached = !currentRef;
        if (detached && (!expectedDigest || prior?.digest !== expectedDigest || !prior.plan
            || migrationDigest(prior.plan) !== expectedDigest || prior.plan.workspaceId !== workspaceId
            || !samePath(prior.plan.projectRoot, root) || prior.plan.legacyCommit !== old
            || prior.plan.archiveRef !== archiveRef || prior.plan.migrationDigest !== active.receipt.digest)) {
          throw new Error("Detached legacy retirement requires the original confirmed intent");
        }
        const awaitResults = await readAwaitResults(workspaceId, root);
        const devTree = await git(["rev-parse", `${dev.headCommit}^{tree}`]);
        const needsLegacyProof = [];
        for (const result of awaitResults) {
          if (await git(["rev-list", "-1", result.resultCommit, `^${old}`])) {
            throw new Error(`Legacy Await result ${result.taskId} is outside the archived history`);
          }
          try {
            await verifyDevResult(git, { head: dev.headCommit, tree: devTree,
              resultCommit: result.resultCommit, results: readTaskDevHistory(result.taskId, root).results });
          } catch (error) {
            if (!["TASK_DEV_RESULT_MISSING", "TASK_DEV_RESULT_CONFLICT"].includes(error.code)) throw error;
            needsLegacyProof.push({ taskId: result.taskId, taskRevision: result.taskRevision, resultCommit: result.resultCommit });
          }
        }
        if (await git(["rev-list", "--objects", "--quiet", "--missing=print", old])) {
          throw new Error("Legacy Git objects are missing");
        }
        const legacyTree = await git(["rev-parse", `${old}^{tree}`]);
        let comparison = await this.#legacyDevTreeComparison(git, {
          head: dev.headCommit, tree: devTree, legacyCommit: old,
        });
        let legacyCoverage = null;
        const projectMigration = migrationTaskId !== null || migrationOperationId !== null;
        if (projectMigration || (needsLegacyProof.length && !comparison.uniquePaths && !comparison.conflicts.length)) {
          const candidate = await this.#readFrozenCandidate(root, {
            detachedRetirementDigest: detached ? expectedDigest : null,
          });
          if (candidate.preReleaseHead !== old || candidate.tree !== legacyTree || candidate.manifest.workspaceId !== workspaceId
              || needsLegacyProof.some(result => !candidate.manifest.tasks.some(item =>
                item.taskId === result.taskId && item.taskRevision === result.taskRevision
                && item.resultCommit === result.resultCommit))) {
            throw new Error("The verified legacy candidate does not cover the superseded Await results");
          }
          let legacyCommit = old;
          let migration = null;
          if (projectMigration) {
            const task = readMigrationTask?.(migrationTaskId);
            const reference = task?.gitReferences.find(item => samePath(item.projectRoot, root));
            const receipt = task && readTaskDevHistory(task.id, root).results.at(-1);
            if (task?.workspaceId !== workspaceId || !["testing", "awaiting_implementation"].includes(task.workflowStatus)
                || !reference || !migrationOperationId || receipt?.operationId !== migrationOperationId
                || receipt.resultCommit !== reference.resultCommit) {
              throw new Error("Activation requires the exact current migration Integrate receipt for this Workspace");
            }
            await verifyDevResult(git, { head: dev.headCommit, tree: devTree,
              resultCommit: reference.resultCommit, results: [receipt] });
            const [effect] = await devResultEffects(git, { head: dev.headCommit, results: [receipt] });
            if (!effect) throw new Error("Migration Integrate did not record a new dev effect");
            legacyCommit = await this.#projectLegacyDevTree(git, {
              legacyCommit: old, baseCommit: candidate.baseCommit, ...effect,
            });
            migration = { taskId: task.id, operationId: receipt.operationId,
              resultCommit: reference.resultCommit, ...effect, projectedTree: legacyCommit };
          }
          comparison = await this.#legacyDevTreeComparison(git, {
            head: dev.headCommit, tree: devTree, legacyCommit, baseCommit: candidate.baseCommit,
          });
          legacyCoverage = { manifestHash: candidate.manifestHash, baseCommit: candidate.baseCommit,
            results: needsLegacyProof, ...(migration ? { migration } : {}) };
        }
        const { mergedTree, conflicts, uniquePaths } = comparison;
        const plan = { workspaceId, projectRoot: root, legacyCommit: old, legacyTree, archiveRef,
          devCommit: dev.headCommit, devTree, mergedTree, uniquePaths, conflicts,
          awaitResults: awaitResults.map(({ taskId, taskRevision, resultCommit }) => ({ taskId, taskRevision, resultCommit })),
          ...(legacyCoverage ? { legacyCoverage } : {}),
          migrationDigest: active.receipt.digest };
        const digest = migrationDigest(plan);
        if (!expectedDigest) return { status: uniquePaths || conflicts.length ? "unique-work" : "ready", plan, digest };
        if (expectedDigest !== digest || uniquePaths || conflicts.length) {
          throw new Error("Legacy retirement evidence changed or the legacy tree has unique work. Resolve and verify that work in dev before retrying.");
        }
        if (archive && archive !== old) throw new Error("Legacy archive ref changed");
        await awaitLease.assertOwned();
        await assertOwned();
        if (!detached) {
          await writeJsonAtomic(receiptFile, { plan, digest });
          await gitAt(active.releaseRoot, ["checkout", "--detach", "--no-overwrite-ignore", old]);
        }
        await awaitLease.assertOwned();
        await assertOwned();
        await git(["update-ref", "--stdin"], { input: `verify refs/heads/${dev.branch} ${dev.headCommit}\n`
          + `${archive ? "verify" : "create"} ${archiveRef} ${old}\ndelete ${PRERELEASE_REF} ${old}\n` });
        return { status: "retired", plan, digest };
      }));
  }

  async pinPreReleaseBuild({ projectRoot, workspaceId, commit, tree } = {}) {
    if (!/^[a-f0-9]{40}$/u.test(commit ?? "") || !/^[a-f0-9]{40}$/u.test(tree ?? "")) {
      throw new Error("An exact PreRelease build SHA and tree are required");
    }
    const root = await repositoryRoot(projectRoot);
    if (!samePath(root, projectRoot)) throw new Error("PreRelease build requires the registered primary root");
    const legacy = this.#legacyLayout(root);
    return this.withAwaitTransition(workspaceId, awaitLease => this.#repositoryOwner
      .withNativeRepositoryOwner({ sourceRoot: root, repositoryRoot: legacy.releaseRoot }, ({ lease, objects }) =>
        withPreparationGitIsolation(this.dataDir, () => withInterprocessLocks([
          path.join(this.dataDir, "locks", `release-git-${legacy.repositoryKey}`),
        ], async releaseLease => {
          const layout = await this.#layout(root);
          if (!layout.shared || layout.receipt.plan.workspaceId !== workspaceId) {
            throw new Error("PreRelease build requires an activated worktree for this Workspace");
          }
          const marker = await this.#assertManagedReleaseCheckout(layout);
          const build = releaseBuildWorktree(layout, commit);
          const gitAt = (cwd, args, options) => runGit(args, { ...options, cwd });
          const git = (args, options) => gitAt(layout.releaseRoot, args, options);
          const existingPin = await gitMaybe(["rev-parse", "--verify", build.ref], { cwd: layout.releaseRoot });
          if (existingPin && (existingPin !== commit || await git(["rev-parse", `${commit}^{tree}`]) !== tree)) {
            throw new Error("PreRelease build ref or tree changed");
          }
          if (!existingPin) {
            // The Release Manager supplies the already checked release identity.
            // Pin its bytes in the owned checkout without repeating Accept.
            if (await git(["rev-parse", "HEAD^{commit}"]) !== commit
                || await git(["symbolic-ref", "HEAD"]) !== PRERELEASE_REF
                || await git(["rev-parse", "HEAD^{tree}"]) !== tree
                || await git(["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"])) {
              throw new Error("Build input is not the exact clean PreRelease checkout");
            }
            await awaitLease.assertOwned();
            await releaseLease.assertOwned();
            await lease.assertOwned();
            await git(["update-ref", "--stdin"], { input: `verify ${PRERELEASE_REF} ${commit}\ncreate ${build.ref} ${commit}\n` });
          }
          await assertPlainIsolationPath(build.root);
          await mkdir(path.dirname(build.root), { recursive: true });
          if (!await stat(build.root).catch(error => {
            if (error.code === "ENOENT") return null;
            throw error;
          })) await git(["worktree", "add", "--detach", "--lock", "--reason", build.reason, build.root, commit]);
          await assertOwnedLinkedCheckout({ root: build.root, primaryRoot: root, commonDir: marker.primaryGitCommonDir,
            reason: build.reason, gitAt });
          if (await gitAt(build.root, ["rev-parse", "HEAD^{commit}"]) !== commit
              || await gitAt(build.root, ["rev-parse", "HEAD^{tree}"]) !== tree
              || await gitMaybe(["symbolic-ref", "-q", "HEAD"], { cwd: build.root }) !== null
              || await gitAt(build.root, ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"])) {
            throw new Error("PreRelease build worktree changed");
          }
          return { releaseRoot: build.root, commit, tree, retainedRef: build.ref };
        }), lease, objects)));
  }

  async #ensureClone(primary, inputs, layout) {
    if (layout.shared) return { ...layout, ...await this.#assertManagedReleaseCheckout(layout) };
    const authority = this.#readPreparationAuthority(primary.root);
    const allowedStorage = authority ? path.join(authority.isolation.dataDir, "release-repositories") : this.releaseRepositoriesRoot;
    if (!pathInside(allowedStorage, layout.releaseRoot)) {
      throw new Error("release clone escaped its Agent Hub-owned root");
    }
    const gitFile = path.join(layout.releaseRoot, ".git");
    let created = false, objectStorage = null;
    if (!await fileExists(gitFile) && !await stat(gitFile).catch(() => null)) {
      if (authority) throw new Error("Registered isolated candidate is missing; preserve its original recovery");
      const upstream = await gitMaybe(["remote", "get-url", "origin"], { cwd: primary.root });
      if (!upstream) throw new Error(`release repository has no origin remote: ${primary.root}`);
      await mkdir(layout.root, { recursive: true });
      const sourceRoot = this.#validationReferenceRoot ?? primary.root;
      const objects = preparationObjectStore();
      if (!objects) throw new Error("Release object provisioning requires its guarded repository owner");
      if (this.#validationBundle) {
        // A retained legacy generation keeps its original transport identity.
        await runGit(["clone", "--single-branch", "--branch", "main", "--no-local", "--no-hardlinks",
          "--no-checkout", this.#validationBundle, layout.releaseRoot], { cwd: layout.root, timeoutMs: null });
        await runGit(["remote", "rename", "origin", "workspace"], { cwd: layout.releaseRoot });
      } else {
        const required = [...new Set([primary.mainCommit, ...inputs].filter(Boolean))];
        const identityHash = taskGitIdentityHash({ kind: "release-input-clone-v1", repository: layout.releaseRoot,
          sourceRoot, inputs: required });
        const storage = await objects.provision({ sourceRoot, repository: layout.releaseRoot,
          inputs: required, identityHash });
        await objects.assertConsumer({ repository: layout.releaseRoot, inputs: required, identityHash, storage });
        objectStorage = { inputs: required, identityHash, storage };
        await runGit(["update-ref", "--stdin"], {
          cwd: layout.releaseRoot,
          input: `create refs/heads/main ${primary.mainCommit}\ncreate refs/remotes/workspace/main ${primary.mainCommit}\n`,
        });
        await runGit(["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: layout.releaseRoot });
        await runGit(["remote", "add", "workspace", sourceRoot], { cwd: layout.releaseRoot });
      }
      if (this.#validationBundle) await runGit(["config", "core.longpaths", "true"], { cwd: layout.releaseRoot });
      if (this.#isolationContext) {
        for (const [key, value] of [["core.hooksPath", path.join(this.dataDir, "empty-hooks")],
          ["core.fsmonitor", "false"], ["gc.auto", "0"], ["maintenance.auto", "false"]]) {
          await runGit(["config", key, value], { cwd: layout.releaseRoot });
        }
      }
      created = true;
      await runGit(["remote", "add", "origin", upstream], { cwd: layout.releaseRoot });
      if (this.#isolationContext) {
        await runGit(["update-ref", "refs/remotes/origin/main", this.#isolationContext.originMainCommit,
          "0".repeat(40)], { cwd: layout.releaseRoot });
      } else await runGit(["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"], {
        cwd: layout.releaseRoot,
        timeoutMs: null,
      });
      await runGit(["checkout", "--no-overwrite-ignore", "main"], { cwd: layout.releaseRoot });
      if (await runGit(["rev-parse", "HEAD^{commit}"], { cwd: layout.releaseRoot }) !== primary.mainCommit) {
        throw new Error("Initial release checkout does not match the agreed main");
      }
    }

    const { root: releaseRoot, commonDir: releaseGitCommonDir } = await repositoryDirectories(layout.releaseRoot);
    if (!samePath(releaseRoot, layout.releaseRoot)) throw new Error("managed release clone root is not canonical");
    const releaseCommonDir = releaseGitCommonDir;
    if (samePath(releaseCommonDir, primary.commonDir)) {
      throw new Error("release repository is a linked worktree of the registered primary Workspace");
    }
    const markerFile = path.join(releaseCommonDir, RELEASE_MARKER);
    const existingMarker = await readJson(markerFile);
    if (!created && !existingMarker) {
      throw new Error("unmarked release repository requires explicit migration");
    }
    if (existingMarker && (
      existingMarker.kind !== "agent-hub-owned-release-clone"
      || !samePath(existingMarker.primaryRoot, primary.root)
      || !samePath(existingMarker.releaseRoot, releaseRoot)
    )) {
      throw new Error("managed release clone marker belongs to another repository");
    }
    objectStorage ??= existingMarker?.objectStorage ?? null;
    if (objectStorage) await preparationObjectStore().assertConsumer({ repository: releaseRoot, ...objectStorage });
    const marker = {
      schemaVersion: 1,
      ...(objectStorage ? { objectStorage } : {}),
      kind: "agent-hub-owned-release-clone",
      managedRoot: path.dirname(layout.root),
      primaryRoot: primary.root,
      primaryGitCommonDir: primary.commonDir,
      releaseRoot,
      releaseGitCommonDir: releaseCommonDir,
    };
    if (stableManifest(existingMarker) !== stableManifest(marker)) await writeJsonAtomic(markerFile, marker);
    return { ...layout, ...marker, markerFile };
  }

  // Revalidate an exact prepared native result, including its accepted resolutions.
  // Otherwise use the ordinary composer in a disposable owned repository.
  // No live candidate/checkpoint is promoted or rolled back.
  // The application owner holds Accept/Task/dev leases and revalidates identities.
  async validateCandidate({
    planRevision, projectRoot, workspaceId = null, frozenTasks = [],
    approvedBaseCommit = null, baseProvenance = null, validateBeforeCommit = null, commitPrepared = null,
  } = {}) {
    if (commitPrepared != null) throw new Error("Composition validation cannot commit Task acceptance");
    const checkpoint = await readJson((await this.#layout(projectRoot)).checkpointFile);
    if (checkpoint?.phase === "prepared" && checkpoint.planRevision === planRevision
        && checkpoint.baseCommit === approvedBaseCommit) {
      const input = { projectRoot, workspaceId, planRevision, frozenTasks, approvedBaseCommit,
        baseProvenance, exactBaseProvenance: true };
      const verificationRoot = await mkdtemp(path.join(os.tmpdir(), "ah-composition-"));
      return withPreparationCleanup(verificationRoot, async () => {
        if (typeof validateBeforeCommit === "function") await validateBeforeCommit();
        const prepared = await measureTaskOperation("release:prepared-source", async () => this.#preparedGenerationSource({ ...input,
          verificationRoot: path.join(verificationRoot, "before") }));
        if (typeof validateBeforeCommit === "function") await validateBeforeCommit();
        const current = await measureTaskOperation("release:prepared-source", async () => this.#preparedGenerationSource({ ...input,
          verificationRoot: path.join(verificationRoot, "after") }));
        if (stableManifest(current.binding) !== stableManifest(prepared.binding)) {
          throw new Error("Prepared composition changed during validation");
        }
        if (typeof validateBeforeCommit === "function") await validateBeforeCommit();
        return { status: "validated", repositoryRoot: current.candidate.repositoryRoot,
          planRevision, baseCommit: current.candidate.baseCommit, tree: current.candidate.tree,
          taskIds: current.candidate.frozenTasks.map(task => task.taskId).sort(),
          mergedTaskIds: current.candidate.mergedTaskIds };
      });
    }
    const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "ah-composition-"));
    return withPreparationCleanup(temporaryRoot, async () => {
      const isolated = new TaskIntegrationGitService({
        dataDir: temporaryRoot,
        environment: this.#environment,
      });
      isolated.#publicationDataDir = this.#publicationDataDir;
      isolated.#repositoryOwner = this.#repositoryOwner;
      isolated.#derivedLocalSourceProofs = this.#derivedLocalSourceProofs;
      const candidate = await isolated.prepareCandidate({
        planRevision, projectRoot, workspaceId, frozenTasks, approvedBaseCommit, baseProvenance,
        validateBeforeCommit,
      });
      const tree = await runGit(["rev-parse", `${candidate.preReleaseHead}^{tree}`], { cwd: candidate.releaseRoot });
      // Recheck after the final read as well; callers must not close a Task from
      // a result whose selection or approved base changed during validation.
      if (typeof validateBeforeCommit === "function") await validateBeforeCommit();
      return {
        status: "validated", repositoryRoot: candidate.repositoryRoot,
        planRevision, baseCommit: candidate.baseCommit, tree,
        taskIds: candidate.frozenTasks.map((task) => task.taskId).sort(),
        mergedTaskIds: candidate.mergedTaskIds,
      };
    });
  }

  async #preparedGenerationSource({ projectRoot, workspaceId, planRevision, frozenTasks, approvedBaseCommit, baseProvenance, changelogContent, releaseVersion, expectedRuntimeVersion,
    exactBaseProvenance = false, verificationRoot = null }) {
    const layout = await this.#layout(projectRoot);
    const stale = message => Object.assign(new Error(`${message}; prepare the current Accept candidate through the normal owner`),
      { code: "RELEASE_PREPARED_CANDIDATE_STALE" });
    return measureTaskOperation("release:prepared-source-lock", () => withInterprocessLocks([path.join(this.dataDir, "locks", `release-git-${layout.repositoryKey}`)], async () => {
      // Isolated validation replays the same shared graph below. Read its
      // exact checkout and manifest here without replaying it in the live ODB.
      const source = await this.#readFrozenCandidate(projectRoot,
        { changelogContent, verifySharedContents: !verificationRoot }).catch(error => { throw stale(error.message); });
      const manifestBytes = await readFile(source.manifestFile);
      if (sha256(manifestBytes) !== source.manifestHash) throw stale("Prepared PreRelease proof changed");
      const manifest = JSON.parse(manifestBytes);
      try {
        assertReleaseBaseProvenance({ publishedBaseCommit: await durablePublishedRevision(this.#environment, projectRoot),
          baseCommit: source.baseCommit, provenance: normalizedBaseProvenance(manifest.baseProvenance, source.baseCommit),
          phase: "PUBLIC prepared generation" });
      } catch (error) { throw stale(error.message); }
      const requested = normalizedFrozenTasks(frozenTasks);
      const captured = normalizedFrozenTasks(manifest.tasks);
      const tasks = manifest.commonGitAppend ? captured : requested;
      if (source.checkpointPhase !== "prepared" || manifest.compositionPolicy !== NATIVE_RELEASE_POLICY
          || source.planRevision !== planRevision || source.baseCommit !== approvedBaseCommit
          || String(manifest.workspaceId ?? "") !== String(workspaceId ?? "")
          || (manifest.commonGitAppend ? !sameFrozenSelection(captured, requested)
            : stableManifest(captured) !== stableManifest(requested))
          || (exactBaseProvenance && stableManifest(normalizedBaseProvenance(manifest.baseProvenance, source.baseCommit))
            !== stableManifest(normalizedBaseProvenance(baseProvenance, approvedBaseCommit)))
          || (manifest.baseProvenance?.publishedBaseCommit ?? null) !== (baseProvenance?.publishedBaseCommit ?? null)
          || ([manifest.baseProvenance?.kind, baseProvenance?.kind].includes(LOCAL_SOURCE_BASELINE_PROVENANCE)
            && stableManifest(manifest.baseProvenance) !== stableManifest(baseProvenance))) {
        throw stale("Prepared PreRelease selection, base or evidence is stale");
      }
      const verify = async verificationRepository => {
      const git = (args, options = {}) => runGit(args, { ...options, cwd: verificationRepository });
      // The isolated object closure contains exact candidate inputs, but not
      // the Integrate merge descendant or the retained migration ref.
      const sourceGit = (args, options) => runGit(["--no-replace-objects", "--no-lazy-fetch", ...args],
        { ...options, cwd: source.releaseRoot });
      const derived = this.#derivedLocalSourceProof({ projectRoot, provenance: baseProvenance, planRevision, tasks });
      if (derived) await this.assertDerivedInstalledSourceCurrent({ projectRoot, provenance: baseProvenance, planRevision, tasks });
      const historyAuthority = await this.#nativeHistoryAuthority({ projectRoot, provenance: manifest.baseProvenance,
        planRevision, tasks, verifiedLocalSource: derived?.verified });
      if (manifest.worktreeMigration || manifest.commonGitAppend) {
        const reviewedMain = await this.#reviewedAppendMain(projectRoot, layout, workspaceId,
          manifest.baseProvenance?.publishedBaseCommit);
        const laterClaims = [], recheckIntegrates = [];
        if (reviewedMain && reviewedMain !== source.baseCommit) {
          for (const task of tasks) {
            const expected = task.taskId === manifest.commonGitAppend?.taskId
              ? manifest.commonGitAppend.reviewedIntegrate : null;
            const proof = await readReviewedIntegrateMain({ git, integrateGit: sourceGit, task, projectRoot, dataDir: this.#publicationDataDir,
              workspaceId, reviewedMain, compositionBase: source.baseCommit, prefixHead: source.preReleaseHead, expected });
            if (expected && !proof) throw stale("Original Integrate agreed main evidence changed");
            if (proof) recheckIntegrates.push(proof.verify);
            if (proof || task.baseCommit === reviewedMain) laterClaims.push(task);
          }
        } else if (manifest.commonGitAppend?.reviewedIntegrate) {
          throw stale("Prepared PreRelease reviewed main changed");
        }
        const earlierClaims = await Promise.all(tasks.filter(task => !laterClaims.includes(task)).map(async task =>
          ({ ...task, baseCommit: await historicalSelectedBase(git, source.baseCommit, task) })));
        await assertNativeTaskHistories({ git, baseCommit: source.baseCommit, tasks: earlierClaims,
          historyAuthority, testRepositoryRoot: projectRoot });
        if (laterClaims.length) await assertNativeTaskHistories({ git, baseCommit: reviewedMain,
          tasks: laterClaims, historyAuthority: { agreedMainMetadataBase: reviewedMain, adoptions: [] },
          testRepositoryRoot: projectRoot });
        await assertSharedPreparedResults({ git, manifest, tasks, head: source.preReleaseHead, tree: source.tree,
          readEvidence: hash => readSharedReleaseEvidence(path.dirname(source.manifestFile), hash),
          readMigrationRef: ref => sourceGit(["rev-parse", "--verify", ref]),
          readOutcome: this.#readAcceptedAwaitOutcome, acceptedResolutionGit: sourceGit,
          readReviewedAppend: this.#reviewedAppendReader({ git, integrateGit: sourceGit, projectRoot, layout }) });
        if (recheckIntegrates.length && await this.#reviewedAppendMain(projectRoot, await this.#layout(projectRoot),
          workspaceId, manifest.baseProvenance?.publishedBaseCommit) !== reviewedMain) {
          throw stale("Prepared PreRelease reviewed main changed");
        }
        for (const recheck of recheckIntegrates) await recheck();
      } else if (manifest.awaitAppend) {
        await assertNativePreparedComposition({ git, baseCommit: source.baseCommit, tasks,
          historyAuthority, testRepositoryRoot: projectRoot,
          merges: manifest.merges, head: source.preReleaseHead, tree: source.tree, awaitAppend: manifest.awaitAppend,
          identity: { policy: NATIVE_RELEASE_POLICY, workspaceId, planRevision, baseCommit: source.baseCommit, tasks } });
      } else {
        const rebuild = await this.#reviewedRebuildHistory({ git, integrateGit: sourceGit, projectRoot, layout, workspaceId,
          publishedBase: manifest.baseProvenance?.publishedBaseCommit, baseCommit: source.baseCommit, tasks,
          captured: manifest.reviewedRebuild ?? null });
        const reviewedMain = rebuild?.main, reviewedTasks = rebuild?.tasks ?? [];
        await assertNativeTaskHistories({ git, baseCommit: source.baseCommit,
          tasks: tasks.filter(task => !reviewedTasks.includes(task)),
          historyAuthority, testRepositoryRoot: projectRoot });
        if (reviewedTasks.length) await assertNativeTaskHistories({ git, baseCommit: reviewedMain,
          tasks: reviewedTasks, historyAuthority: { agreedMainMetadataBase: reviewedMain, adoptions: [] },
          testRepositoryRoot: projectRoot });
        const readAcceptedResolution = acceptedResolutionReader({ source: manifest.acceptedResolutionSource,
          git: sourceGit, manifest, readOutcome: this.#readAcceptedAwaitOutcome,
          readEvidence: hash => readSharedReleaseEvidence(layout.evidenceRoot, hash) });
        await assertNativeMergedResults({ git, baseCommit: source.baseCommit, tasks,
          merges: manifest.merges, head: source.preReleaseHead, tree: source.tree,
          readAcceptedResolution, acceptedResolutionGit: sourceGit,
          identity: { policy: NATIVE_RELEASE_POLICY, workspaceId, planRevision, baseCommit: source.baseCommit, tasks,
            reviewedRebuild: rebuild?.binding } });
        for (const recheck of rebuild?.rechecks ?? []) await recheck();
        if (reviewedMain && await this.#reviewedAppendMain(projectRoot, await this.#layout(projectRoot),
          workspaceId, manifest.baseProvenance?.publishedBaseCommit) !== reviewedMain) {
          throw stale("Prepared PreRelease reviewed main changed");
        }
      }
      if (historyAuthority?.adoptions.length) await assertNativeUpstreamOrigin({
        git: (args, options = {}) => runGit(args, { ...options, cwd: projectRoot }),
        adoptions: historyAuthority.adoptions, originCommit: manifest.baseProvenance.approvedOriginMainCommit });
      else if (manifest.baseProvenance?.ownGitPublication) await assertOwnGitPublicationOrigin({
        provenance: manifest.baseProvenance, repositoryRoot: projectRoot, tasks,
        readOwnGitPublication: input => readOwnGitPublicationOrigin({ dataDir: this.#publicationDataDir, ...input }),
        git: (args, options = {}) => runGit(args, { ...options, cwd: projectRoot }) });
      else if (manifest.baseProvenance?.adoptions) await assertInstalledAgreedMainOrigin({
        provenance: manifest.baseProvenance,
        git: (args, options = {}) => runGit(args, { ...options, cwd: projectRoot }) });
      const binding = { kind: "native-prepared-release-v1", releaseRoot: source.releaseRoot,
        commit: source.preReleaseHead, tree: source.tree, manifestHash: source.manifestHash,
        checkpointSha256: sha256(await readFile(source.checkpointFile)),
        inputHash: sha256(stableManifest({ workspaceId, planRevision, approvedBaseCommit, tasks, baseProvenance,
          changelogHash: changelogContent === undefined ? "prepared" : changelogContent === null ? null : sha256(Buffer.from(changelogContent)),
          ...(releaseVersion !== undefined ? { releaseVersion } : {}),
          ...(expectedRuntimeVersion !== undefined ? { expectedRuntimeVersion } : {}) })) };
      return { binding, candidate: { ...source, baseProvenance, frozenTasks: tasks,
        mergedTaskIds: tasks.map(task => task.taskId),
        manifest: { ...manifest, ...(baseProvenance ? { baseProvenance } : {}), preparedCandidate: binding } } };
      };
      if (!verificationRoot) return verify(source.releaseRoot);
      return this.#repositoryOwner.withNativeRepositoryOwner({ sourceRoot: source.releaseRoot,
        repositoryRoot: verificationRoot }, ({ lease, objects }) =>
        withPreparationGitIsolation(this.dataDir, () => objects.withInputMath({ sourceRoot: source.releaseRoot,
          inputs: [source.baseCommit, source.preReleaseHead, ...tasks.map(task => task.resultCommit)] },
          ({ repository }) => verify(repository)), lease, objects));
    }, { onAcquired: metadata => recordTaskOperationTiming("release:git-acquired", metadata) }));
  }

  async #nativeCutover(clone, checkpoint) {
    return measureTaskOperation("native:cutover", async () => {
    if (!checkpoint) return null;
    const bytes = await readFile(clone.checkpointFile);
    const manifestBytes = await readFile(checkpoint.manifestFile);
    if (sha256(manifestBytes) !== checkpoint.manifestHash) throw new Error("Cutover manifest digest changed");
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    if (manifest.compositionPolicy === NATIVE_RELEASE_POLICY) return manifest.cutover ?? null;
    const head = checkpoint.preReleaseHead;
    const current = await runGit(["rev-parse", `refs/heads/${RELEASE_BRANCH}^{commit}`], { cwd: clone.releaseRoot });
    const journal = await readJson(path.join(clone.root, "native-preparation.json"));
    const exactOriginalInFlight = journal?.version === 1 && journal.policy === NATIVE_RELEASE_POLICY
      && !["completed", "rolled_back"].includes(journal.phase) && journal.target === current
      && journal.before?.branch === head
      && journal.before?.checkpointBytes === bytes.toString("base64");
    let abandonedRecovery = null;
    if (checkpoint.phase === "abandoned" && checkpoint.recovery?.outcome?.status === "abandoned") {
      const recovery = checkpoint.recovery, identity = recovery.identity;
      const evidenceFile = String(recovery.evidenceFile ?? "");
      if (!pathInside(clone.evidenceRoot, evidenceFile)) throw new Error("Cutover recovery evidence path changed");
      const stat = await lstat(evidenceFile), evidenceBytes = await readFile(evidenceFile);
      const evidence = parseRecoveryJson(evidenceBytes, "cutover recovery evidence");
      if (!stat.isFile() || stat.isSymbolicLink() || sha256(evidenceBytes) !== recovery.evidenceSha256
          || stableManifest(evidence) !== evidenceBytes.toString("utf8")
          || recoveryDigest(identity) !== recovery.proofHash || evidence.proofHash !== recovery.proofHash
          || recovery.outcome.proofHash !== recovery.proofHash
          || recovery.outcome.operationId !== recovery.operationId
          || Object.entries(identity).some(([key, value]) => JSON.stringify(evidence[key]) !== JSON.stringify(value))
          || identity.frozenHead !== head || identity.manifestHash !== checkpoint.manifestHash
          || identity.sourceManifestSha256 !== sha256(manifestBytes)
          || sha256(Buffer.from(evidence.sourceCheckpointBytesBase64 ?? "", "base64")) !== identity.sourceCheckpointSha256
          || sha256(Buffer.from(evidence.sourceManifestBytesBase64 ?? "", "base64")) !== identity.sourceManifestSha256
          || identity.oldPreRelease !== current) throw new Error("Cutover completed recovery identity changed");
      abandonedRecovery = { evidenceSha256: recovery.evidenceSha256,
        evidenceBytesBase64: evidenceBytes.toString("base64"), preparedHead: current };
    }
    if (!/^[a-f0-9]{40}$/u.test(String(head)) || (current !== head && !exactOriginalInFlight && !abandonedRecovery)) {
      throw new Error("Cutover requires the exact historical candidate ref");
    }
    const digest = sha256(bytes);
    const ref = `refs/agent-hub/release-cutovers/${digest}`;
    const prior = await gitMaybe(["rev-parse", `${ref}^{commit}`], { cwd: clone.releaseRoot });
    if (prior && prior !== head) throw new Error("Cutover retained ref changed");
    if (!prior) await runGit(["update-ref", ref, head, "0".repeat(40)], { cwd: clone.releaseRoot });
    return {
      version: 1, kind: "original-main-results-native-cutover-v1", retainedRef: ref,
      head, tree: await runGit(["rev-parse", `${head}^{tree}`], { cwd: clone.releaseRoot }),
      checkpointSha256: digest, checkpointBytesBase64: bytes.toString("base64"),
      manifestSha256: checkpoint.manifestHash, manifestBytesBase64: manifestBytes.toString("base64"),
      ...(abandonedRecovery ? { abandonedRecovery } : {}),
      // Each exact result still passes the bounded native-history admission.
      // This envelope preserves history; it grants no merge-side exception.
      originalTasks: manifest.tasks,
    };
    });
  }

  async deriveInstalledLocalSourceBaselineForSelection({ projectRoot, planRevision, tasks,
    publishedRevision, adoptions = [], retainProof = false, ordinarySelection = false, agreedMainCommit = null } = {}) {
    const needsLegacyPublication = ordinarySelection && !adoptions.length;
    const taskIds = needsLegacyPublication ? tasks.map(task => task.taskId) : [];
    if (needsLegacyPublication && !hasOwnGitPublicationReceipt({
      dataDir: this.#publicationDataDir, repositoryRoot: projectRoot, publishedRevision, taskIds,
      localMainCommit: agreedMainCommit ?? await runGit(["rev-parse", "--verify", "refs/heads/main^{commit}"], { cwd: projectRoot }),
    })) return null;
    const initial = await primarySnapshot(projectRoot, { includeDirty: false });
    assertPrimarySnapshot(initial, "ordinary Accept installed source binding");
    if (publishedRevision !== await durablePublishedRevision(this.#environment, initial.root)) {
      throw new Error("Ordinary Accept published baseline changed");
    }
    const git = (args, options = {}) => runGit(args, { ...options, cwd: initial.root, timeoutMs: null });
    const actual = await readNativeUpstreamAdoptions({ git, tasks, repositoryRoot: initial.root,
      localMainCommit: initial.mainCommit });
    const pins = actual.map(({ taskId, resultCommit, recordRef, recordHash, adoptedCommit, acceptedLocalMainCommit }) =>
      ({ taskId, resultCommit, recordRef, recordHash, adoptedCommit, acceptedLocalMainCommit }));
    if (JSON.stringify(pins) !== JSON.stringify(adoptions)) {
      throw new Error("Ordinary Accept selected adoption evidence changed");
    }
    if (needsLegacyPublication) {
      const originCommit = String(await git(["ls-remote", "origin", "refs/heads/main"])).split(/\s/u)[0];
      if (!readOwnGitPublicationOrigin({ dataDir: this.#publicationDataDir, repositoryRoot: initial.root,
        localMainCommit: initial.mainCommit, publishedRevision, originCommit, taskIds })) return null;
    }
    let proof;
    const provenance = await installedNativeHistoryBaseline({ git,
      ...(retainProof ? { onVerified: (verified, assertCurrent) => { proof = { verified, assertCurrent }; } } : {}),
      sourceGit: (cwd, args, options = {}) => runGit(args, { ...options, cwd, timeoutMs: null }),
      repositoryRoot: initial.root, primaryMainCommit: initial.mainCommit, publishedRevision,
      runtimeRoot: defaultRuntimeRoot({ environment: this.#environment }), environment: this.#environment, planRevision, tasks, adoptions: actual,
      readOwnGitPublication: input => readOwnGitPublicationOrigin({ dataDir: this.#publicationDataDir, ...input }) });
    if (!provenance && pins.length) throw new Error("Ordinary adopted Accept has no verified installed source baseline");
    if (!provenance) return null;
    const base = { ...provenance, compositionBaseCommit: provenance.ownGitPublication?.commit ?? publishedRevision };
    if (retainProof) {
      if (!proof?.assertCurrent) throw Error("Ordinary Accept installed source proof is missing");
      const verified = { ...proof.verified, provenance: Object.freeze(base) };
      this.#derivedLocalSourceProofs.set(base, { verified, assertCurrent: proof.assertCurrent,
        repositoryRoot: canonicalPath(initial.root) });
    }
    return base;
  }

  #derivedLocalSourceProof({ projectRoot, provenance, planRevision, tasks }) {
    const proof = this.#derivedLocalSourceProofs.get(provenance);
    if (!proof) return null;
    if (proof.repositoryRoot !== canonicalPath(projectRoot) || provenance.planRevision !== planRevision
        || provenance.selectionHash !== localSourceSelectionHash(tasks)) {
      throw Error("Ordinary Accept installed source proof scope changed");
    }
    return proof;
  }

  async assertDerivedInstalledSourceCurrent(request) {
    const proof = this.#derivedLocalSourceProof(request);
    if (!proof) throw Error("Ordinary Accept installed source proof is missing");
    await measureTaskOperation("native:installed-source-current", proof.assertCurrent);
    return proof.verified;
  }

  #historicalChangelogOriginal(provenance) {
    if (!provenance?.historicalChangelog) return null;
    const row = this.#readPreparationOriginal(provenance.historicalChangelog.requestId);
    if (!row || row.toolName !== "hub_release_prepare" || row.status !== "unknown" || row.receiptState !== "unknown"
        || row.operationStatus !== "pending" || row.preparationState?.kind !== "original-preparation-forward-v1") {
      throw new Error("Historical root CHANGELOG original record is unavailable");
    }
    return { requestId: row.requestId, argumentsHash: row.argumentsHash, originalPreparation: row.preparationState.originalPreparation };
  }

  async validateLocalSourceBaseline({ projectRoot, provenance, planRevision, tasks, originalAuthority = null } = {}) {
    const initial = await primarySnapshot(projectRoot);
    assertPrimarySnapshot(initial, "local source baseline verification");
    return assertInstalledLocalSourceBaseline({ provenance, planRevision, tasks,
      readOwnGitPublication: input => readOwnGitPublicationOrigin({ dataDir: this.#publicationDataDir, ...input }),
      originalAuthority: originalAuthority ?? this.#historicalChangelogOriginal(provenance),
      repositoryRoot: initial.root,
      primaryMainCommit: initial.mainCommit,
      publishedRevision: await durablePublishedRevision(this.#environment, initial.root),
      runtimeRoot: defaultRuntimeRoot({ environment: this.#environment }), environment: this.#environment,
      git: (args, options = {}) => runGit(args, { ...options, cwd: initial.root, timeoutMs: null }),
    });
  }

  async #nativeHistoryAuthority({ projectRoot, provenance, planRevision, tasks, expectedPublishedMetadata = undefined,
    expectedPublishedRevision = undefined, primary = null, verifiedLocalSource = null }) {
    return measureTaskOperation("native:history-authority", async () => {
    // Isolated composition keeps original Integrate and publication receipts at the parent owner.
    const dataDir = this.#publicationDataDir;
    if (provenance?.kind === LOCAL_SOURCE_BASELINE_PROVENANCE) {
      const verified = verifiedLocalSource
        ?? await this.validateLocalSourceBaseline({ projectRoot, provenance, planRevision, tasks });
      const publicBases = [...new Set([verified.provenance.compositionBaseCommit ?? verified.provenance.sourceBaseCommit,
        ...(verified.provenance.compositionBaseCommit ? [verified.provenance.publishedBaseCommit] : []),
        ...(verified.provenance.ownGitPublication ? [verified.provenance.ownGitPublication.commit] : [])])];
      return { bases: publicBases, publishedHistoryBase: verified.provenance.publishedBaseCommit, dataDir,
        metadataBases: verified.provenance.compositionBaseCommit ? publicBases : verified.metadataBases,
        ...(verified.changelogEntries ? { changelogEntries: verified.changelogEntries } : {}),
        adoptions: verified.adoptions ?? [] };
    }
    const initial = primary ?? await primarySnapshot(projectRoot, { includeDirty: false });
    const adoptions = await readNativeUpstreamAdoptions({
      git: (args, options = {}) => runGit(args, { ...options, cwd: initial.root }), tasks,
      repositoryRoot: initial.root, localMainCommit: initial.mainCommit });
    // New incoming plus an installed carry must be sealed together in the
    // existing exact local-source envelope, not inferred from a moving origin.
    if (adoptions.length) throw new Error("Native adopted history requires its exact installed-source preparation binding");
    if (provenance?.kind !== NATIVE_MAIN_PROVENANCE && expectedPublishedRevision === undefined) return null;
    // Read publication after the mutable Git inputs. An earlier read would miss
    // a generation change even when the published commit stayed the same.
    const publication = await readPublicationState(publicationStateFile(this.#environment));
    if (expectedPublishedRevision !== undefined
        && publicationRevisionForRepository(publication, initial.root) !== expectedPublishedRevision) {
      throw new Error("Publication authority changed during native release preparation");
    }
    if (provenance?.kind !== NATIVE_MAIN_PROVENANCE) return null;
    const publishedMetadata = await publishedMetadataContext({ repositoryRoot: initial.root, publication,
      verified: expectedPublishedMetadata,
      git: (args, options = {}) => runGit(args, { ...options, cwd: initial.root }) });
    if (!publishedMetadata && expectedPublishedMetadata === undefined) return null;
    if (!publishedMetadata || publishedMetadata.commit !== provenance.publishedBaseCommit
        || (expectedPublishedMetadata !== undefined
          && JSON.stringify(publishedMetadata) !== JSON.stringify(expectedPublishedMetadata))) {
      throw new Error("Native candidate published metadata authority changed");
    }
    return { bases: [publishedMetadata.commit], publishedHistoryBase: publishedMetadata.commit, dataDir,
      metadataBases: [publishedMetadata.commit], adoptions: [], publishedMetadata };
    });
  }

  async inspectNativeAwaitRecovery({ projectRoot, original, frozenTasks } = {}) {
    const primary = await primarySnapshot(projectRoot);
    const layout = { ...await this.#layout(primary.root), primaryRoot: primary.root };
    return withInterprocessLocks([path.join(this.dataDir, "locks", `release-git-${layout.repositoryKey}`)], async () => {
      await this.assertPrimaryInvariant(primary.root, { phase: "original native Accept inspection" });
      const publishedRevision = await durablePublishedRevision(this.#environment, primary.root);
      if (!publishedRevision) throw new Error("Original Accept has no OWN publication");
      const remote = await runGit(["ls-remote", "origin", "refs/heads/main"], { cwd: primary.root });
      const originMainCommit = remote.split(/\s/u)[0];
      if (!/^[a-f0-9]{40}$/u.test(originMainCommit) || (original.originMainCommit
          && original.originMainCommit !== originMainCommit)) throw new Error("Original Accept origin pin changed");
      const identity = { ...original, originMainCommit };
      if (!original.predecessor) {
        await assertPlainIsolationPath(layout.root);
        const bytes = await awaitEvidenceBytes(path.join(layout.root, "native-preparation.json"), { optional: true });
        const journal = bytes && JSON.parse(bytes);
        if (journal?.phase === "prepared" && !journal.publishedNotesArchive) {
          if (frozenTasks?.length !== 1 || frozenTasks[0].taskId !== original.taskId
              || frozenTasks[0].resultCommit !== original.resultCommit) {
            throw interruptedAwaitRefusal("the original Task result changed");
          }
          const journalHash = sha256(bytes);
          await this.#readInterruptedAwait(layout, primary, identity, journalHash);
          return { original: identity, preparedPromotion: {
            journalHash, manifestHash: journal.manifestHash, head: journal.target, tree: journal.targetTree,
          } };
        }
      }
      return inspectPublishedNotesArchive({ layout,
        original: original.predecessor ?? identity,
        successor: original.predecessor ? original : null, frozenTasks, publishedRevision,
        gitAt: (cwd, args, options) => runGit(args, { ...options, cwd }),
        assertClone: repositoryRoot => assertReleaseCloneForPublication({ repositoryRoot }), readJson });
    });
  }

  async readReviewedAwaitContinuation({ projectRoot, workspaceId, operationId }) {
    const layout = await this.#layout(projectRoot);
    if (!layout.shared || layout.receipt.plan.workspaceId !== workspaceId) return null;
    const bytes = await awaitEvidenceBytes(path.join(layout.root, "native-preparation.json"), { optional: true });
    const journal = bytes && JSON.parse(bytes);
    const reviewedHistoryBase = journal?.commonGitAppend?.reviewedHistoryBase ?? journal?.reviewedRebuild?.main;
    if (journal?.phase !== "prepared" || journal.requestId !== operationId || !reviewedHistoryBase) return null;
    try {
      if (!/^[a-f0-9]{64}$/u.test(journal.authorityHash ?? "")) {
        throw interruptedAwaitRefusal("original reviewed preparation authority is missing");
      }
      const manifest = await readSharedReleaseEvidence(layout.evidenceRoot, journal.manifestHash);
      if (manifest.workspaceId !== workspaceId || !samePath(manifest.primaryRoot, projectRoot)
          || manifest.baseProvenance?.kind !== NATIVE_MAIN_PROVENANCE
          || stableManifest(manifest.commonGitAppend) !== stableManifest(journal.commonGitAppend)
          || stableManifest(manifest.reviewedRebuild) !== stableManifest(journal.reviewedRebuild)) {
        throw interruptedAwaitRefusal("original reviewed manifest owner changed");
      }
      return { journalHash: sha256(bytes), reviewedHistoryBase, baseCommit: manifest.baseCommit,
        baseProvenance: manifest.baseProvenance };
    } catch (error) {
      if (error?.code === "AWAIT_PREPARATION_UNKNOWN") throw error;
      throw interruptedAwaitRefusal(error.message);
    }
  }

  // Read-only until the existing promotion owner has matched the complete
  // prepared identity against the current plan and native merge evidence.
  async #readInterruptedAwait(layout, primary, original, journalHash) {
    await assertPlainIsolationPath(layout.releaseRoot);
    if (!layout.shared) await assertPlainIsolationPath(path.join(layout.releaseRoot, ".git"));
    const clone = { ...layout, ...await this.#assertManagedReleaseCheckout(layout) };
    if (!samePath(clone.primaryRoot, primary.root) || !samePath(clone.primaryGitCommonDir, primary.commonDir)
        || !layout.shared && !samePath(clone.releaseGitCommonDir, path.join(layout.releaseRoot, ".git"))) {
      throw interruptedAwaitRefusal("release clone owner changed");
    }
    const journalFile = path.join(layout.root, "native-preparation.json");
    const bytes = await awaitEvidenceBytes(journalFile);
    const journal = JSON.parse(bytes);
    const oid = value => /^[a-f0-9]{40}$/u.test(value ?? "");
    const branchRef = `refs/heads/${RELEASE_BRANCH}`;
    const before = journal.before;
    const append = journal.commonGitAppend ?? journal.awaitAppend;
    const contained = append && before?.branch === journal.target && before?.head === journal.target;
    const sameOwnedHead = /^[a-f0-9]{64}$/u.test(journal.authorityHash ?? "") && journal.requestId === original.operationId
      && before?.branch === journal.target && before.head === journal.target;
    if (sha256(bytes) !== journalHash || journal.version !== 1 || journal.policy !== NATIVE_RELEASE_POLICY
        || journal.phase !== "prepared" || journal.publishedNotesArchive || journal.awaitSuccessor
        || (journal.requestId != null && journal.requestId !== original.operationId)
        || !/^[a-f0-9]{64}$/u.test(journal.manifestHash ?? "")
        || !oid(journal.target) || !oid(journal.targetTree) || !oid(before?.head)
        || (append
          ? append.taskId !== original.taskId || !oid(append.before) || append.before !== before.branch
          : ![null, before.head].includes(before.branch) || (before.head === journal.target && !sameOwnedHead)
            || before.checkout !== (before.branch ? branchRef : "refs/heads/main"))) {
      throw interruptedAwaitRefusal("prepared journal or original owner changed");
    }
    const checkpointBytes = await awaitEvidenceBytes(clone.checkpointFile, { optional: true });
    const beforeBytes = before.checkpointBytes === null ? null : Buffer.from(before.checkpointBytes ?? "", "base64");
    if ((beforeBytes?.toString("base64") ?? null) !== before.checkpointBytes
        || (beforeBytes === null ? before.checkpoint !== null
          : before.checkpoint?.phase !== "prepared" || (!append && !layout.shared && before.checkpoint.preReleaseHead !== before.branch)
            || stableManifest(JSON.parse(beforeBytes)) !== stableManifest(before.checkpoint))) {
      throw interruptedAwaitRefusal("previous checkpoint evidence differs");
    }
    const oldCheckpoint = (checkpointBytes === null && beforeBytes === null)
      || (checkpointBytes !== null && beforeBytes !== null && checkpointBytes.equals(beforeBytes));
    const git = (args, options) => runGit(["--no-optional-locks", ...args], { ...options, cwd: clone.releaseRoot });
    const head = await git(["rev-parse", "HEAD^{commit}", "HEAD^{tree}"]);
    const checkout = await git(["symbolic-ref", "-q", "HEAD"], { acceptableExitCodes: [1] });
    const branch = await git(["rev-parse", "--quiet", "--verify", `${branchRef}^{commit}`], { acceptableExitCodes: [1] });
    if (head.replaceAll("\r\n", "\n") !== `${journal.target}\n${journal.targetTree}`) throw interruptedAwaitRefusal("checkout target or tree changed");
    // With an old unaddressed journal we only accept the exact state before
    // updating the ref. Later recovery steps require an original-owned journal.
    const priorRef = (branch || null) === before.branch;
    const advancedRef = (!priorRef || contained) && journal.requestId === original.operationId && branch === journal.target;
    if ((!priorRef && !advancedRef)
        || (checkout && ((!advancedRef && !sameOwnedHead) || checkout !== branchRef))
        || (!oldCheckpoint && ((!advancedRef && !sameOwnedHead) || checkout !== branchRef))) {
      throw interruptedAwaitRefusal("PreRelease ref, symbolic HEAD or checkpoint phase changed");
    }
    for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer", "index.lock"]) {
      if (await lstat(path.join(clone.releaseGitDir, name)).then(() => true, error => {
        if (error.code === "ENOENT") return false;
        throw error;
      })) throw interruptedAwaitRefusal("unfinished Git operation in the release clone");
    }
    const flags = await git(["ls-files", "-v", "-z"]);
    if (flags.split("\0").some(entry => entry && !entry.startsWith("H "))
        || await git(["diff-index", "--cached", "--name-only", "HEAD", "--"])
        || await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"])) {
      throw interruptedAwaitRefusal("index or worktree does not match the target");
    }
    return { clone, journal, checkpointBytes, oldCheckpoint, branch: branch || null, checkout };
  }

  async finalizeInterruptedAwait({ projectRoot, original, planRevision } = {}) {
    const primary = await primarySnapshot(projectRoot);
    const layout = await this.#layout(primary.root);
    const journalFile = path.join(layout.root, "native-preparation.json");
    return withInterprocessLocks([path.join(this.dataDir, "locks", `release-git-${layout.repositoryKey}`)], async lease => {
      await assertPlainIsolationPath(layout.root);
      const bytes = await awaitEvidenceBytes(journalFile, { optional: true });
      const journal = bytes && JSON.parse(bytes);
      // Only finish this original's outstanding journal write.
      const expected = original.preparedPromotion;
      if (!["prepared", "completed"].includes(journal?.phase) || journal.requestId !== original.operationId
          || journal.manifestHash !== expected.manifestHash || journal.target !== expected.head
          || journal.targetTree !== expected.tree) throw interruptedAwaitRefusal("committed original journal changed");
      if (journal.phase === "completed") return;
      const state = await this.#readInterruptedAwait(layout, primary, original, sha256(bytes));
      const checkpoint = state.checkpointBytes && JSON.parse(state.checkpointBytes);
      const manifestFile = path.join(layout.evidenceRoot, `${expected.manifestHash}.json`);
      if (state.oldCheckpoint || checkpoint?.phase !== "prepared" || checkpoint.planRevision !== planRevision
          || checkpoint.preReleaseHead !== expected.head || checkpoint.manifestHash !== expected.manifestHash
          || !samePath(checkpoint.manifestFile, manifestFile)) throw interruptedAwaitRefusal("committed checkpoint changed");
      await assertPlainIsolationPath(layout.evidenceRoot);
      if (sha256(await awaitEvidenceBytes(manifestFile)) !== expected.manifestHash) {
        throw interruptedAwaitRefusal("committed manifest changed");
      }
      await lease.assertOwned();
      await writeJsonAtomic(journalFile, { ...journal, phase: "completed" });
    });
  }

  async archivedNativeAwaitOriginal({ projectRoot, operationId } = {}) {
    const layout = this.#legacyLayout(await repositoryRoot(projectRoot));
    return withInterprocessLocks([path.join(this.dataDir, "locks", `release-git-${layout.repositoryKey}`)], async () => {
      const journal = await readJson(path.join(layout.root, "native-preparation.json"));
      if (!journal?.publishedNotesArchive) return null;
      if (journal.phase !== "published-notes-archived"
          && (!journal.awaitSuccessor || journal.awaitSuccessor.operationId !== operationId)) return null;
      // Observation only. The lifecycle must prove the old terminal failure;
      // prepareCandidate independently verifies physical archive/current pins.
      return structuredClone(journal.publishedNotesArchive.original);
    });
  }

  async #assertIsolationClone(clone, isolation) {
    await assertPlainIsolationPath(clone.releaseRoot);
    await assertPlainIsolationPath(clone.releaseGitCommonDir);
    if (!samePath(clone.releaseGitCommonDir, path.join(clone.releaseRoot, ".git"))) throw new Error("Isolation candidate is a linked worktree");
    for (const file of ["objects/info/alternates", "objects/info/http-alternates", "commondir"]) {
      const entry = await lstat(path.join(clone.releaseGitCommonDir, file)).catch(error => {
        if (error.code === "ENOENT") return null; throw error;
      });
      if (entry) throw new Error(`Isolated Git object/common store is shared: ${file}`);
    }
    let count = 0;
    const verifyObjects = async root => {
      await assertPlainIsolationPath(root);
      for (const name of await readdir(root)) {
        if (++count > 100000) throw new Error("Isolation object custody inventory exceeds its bound");
        const file = path.join(root, name), entry = await lstat(file);
        if (entry.isSymbolicLink()) throw new Error(`Isolation object path is redirected: ${file}`);
        if (entry.isDirectory()) await verifyObjects(file);
        else if (!entry.isFile() || entry.nlink !== 1) throw new Error(`Isolation object file is shared: ${file}`);
      }
    };
    await verifyObjects(path.join(clone.releaseGitCommonDir, "objects"));
    for (const file of ["config", RELEASE_MARKER]) {
      const entry = await lstat(path.join(clone.releaseGitCommonDir, file));
      if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1) throw new Error(`Isolated Git control file is shared: ${file}`);
    }
    const git = args => runGit(args, { cwd: clone.releaseRoot });
    const allowed = /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|longpaths|hookspath|fsmonitor)|gc\.auto|maintenance\.auto|remote\.(?:workspace|origin)\.(?:url|fetch)|branch\.main\.(?:remote|merge))$/u;
    const keys = String(await git(["config", "--local", "--null", "--name-only", "--list"])).split("\0").filter(Boolean);
    if (keys.some(key => !allowed.test(key))) throw new Error("Isolated Git contains an unowned configuration/helper");
    for (const [key, expected] of [["core.hooksPath", path.join(isolation.dataDir, "empty-hooks")],
      ["core.fsmonitor", "false"], ["gc.auto", "0"], ["maintenance.auto", "false"]]) {
      if (await git(["config", "--local", "--get", key]) !== expected) throw new Error(`Isolated Git configuration changed: ${key}`);
    }
    await assertPlainIsolationPath(path.join(isolation.dataDir, "empty-hooks"));
    if ((await readdir(path.join(isolation.dataDir, "empty-hooks"))).length) throw new Error("Isolation hooks directory changed");
    await git(["fsck", "--full", "--strict"]);
  }

  async #prepareIsolatedCandidate(options, isolation) {
    const expected = preparationIsolationLayout(this.dataDir, canonicalPath(options.projectRoot),
      options.preflightRequestId, options.preparationGuard.argumentsHash);
    if (isolation.key !== expected.key || isolation.dataDir !== expected.dataDir) throw new Error("Isolation candidate owner identity changed");
    await assertPlainIsolationPath(expected.dataDir);
    const isolated = new TaskIntegrationGitService({ dataDir: expected.dataDir,
      environment: this.#environment,
      readPreparationOriginal: this.#readPreparationOriginal,
      readAcceptedAwaitOutcome: this.#readAcceptedAwaitOutcome,
      });
    isolated.#publicationDataDir = this.#publicationDataDir;
    isolated.#repositoryOwner = this.#repositoryOwner;
    isolated.#isolationContext = isolation;
    const lease = options.forwardPreparation.repositoryLease;
    if (typeof lease?.assertOwned !== "function" || typeof lease?.beginProcessTreeGuard !== "function") {
      throw new Error("Isolated preparation requires its existing repository process guard lease");
    }
    return withPreparationGitIsolation(expected.dataDir, async () => {
      await mkdir(expected.dataDir, { recursive: true });
      for (const name of ["identity.json", "source.bundle", "empty-gitconfig"]) {
        const entry = await lstat(path.join(expected.dataDir, name)).catch(error => {
          if (error.code === "ENOENT") return null; throw error;
        });
        if (entry && (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1)) {
          throw new Error(`Isolation file custody changed: ${name}`);
        }
      }
      const identityFile = path.join(expected.dataDir, "identity.json");
      const identity = await readJson(identityFile);
      if (identity && stableManifest(identity) !== stableManifest(isolation)) throw new Error("Isolated preparation identity changed");
      if (!identity) {
        if ((await readdir(expected.dataDir)).length) throw new Error("Unregistered isolation output requires exact owner readback");
        await writeFile(identityFile, stableManifest(isolation), { flag: "wx" });
      }
      await mkdir(path.join(expected.dataDir, "empty-hooks"), { recursive: true });
      await assertPlainIsolationPath(path.join(expected.dataDir, "empty-hooks"));
      const config = path.join(expected.dataDir, "empty-gitconfig");
      if (!await fileExists(config)) await writeFile(config, "", { flag: "wx" });
      if ((await readFile(config)).length || (await readdir(path.join(expected.dataDir, "empty-hooks"))).length) {
        throw new Error("Isolation Git config/hooks changed");
      }
      const bundle = path.join(expected.dataDir, "source.bundle");
      const main = options.preparationGuard.primaryMainCommit;
      if (!await fileExists(bundle)) await createSelectedGitBundle({ root: expected.dataDir,
        sourceRoot: options.projectRoot, bundle, mainCommit: main,
        inputs: [...new Set([main, isolation.originMainCommit, options.approvedBaseCommit,
          ...options.frozenTasks.map(task => task.resultCommit)])],
        gitAt: (cwd, args, extra) => runGit(args, { ...extra, cwd, timeoutMs: null }) });
      await runGit(["bundle", "verify", bundle], { cwd: options.projectRoot });
      isolated.#validationBundle = bundle;
      const result = await isolated.prepareCandidate(options);
      return result;
    }, lease);
  }

  async prepareCandidate({
    planRevision, projectRoot, workspaceId = null, preflightRequestId = null,
    frozenTasks = [], approvedBaseCommit = null, baseProvenance = null,
    validateBeforeCommit = null, preserveFrozen = false, commitPrepared = null, preparationGuard = null,
    nativeAwaitRecovery = null, forwardPreparation = null, awaitOperationId = null, admitAwaitPromotion = null,
    readAcceptedAwaitOutcome = null, appendTaskId = null, confirmedAwaitPrefix = null, reviewedAwaitContinuation = null,
  } = {}) {
    if (!preparationObjectStore()) {
      const sourceRoot = await repositoryRoot(projectRoot);
      return this.#repositoryOwner.withNativeRepositoryOwner({ sourceRoot,
        repositoryRoot: this.#legacyLayout(sourceRoot).releaseRoot }, ({ lease, objects }) =>
        withPreparationGitIsolation(this.dataDir, () => this.prepareCandidate({
          planRevision, projectRoot, workspaceId, preflightRequestId, frozenTasks, approvedBaseCommit, baseProvenance,
          validateBeforeCommit, preserveFrozen, commitPrepared, preparationGuard,
          nativeAwaitRecovery, forwardPreparation, awaitOperationId, admitAwaitPromotion, readAcceptedAwaitOutcome,
          appendTaskId, confirmedAwaitPrefix, reviewedAwaitContinuation }), lease, objects));
    }
    const isolation = forwardPreparation?.readIsolation?.();
    if (isolation && !this.#isolationContext) return this.#prepareIsolatedCandidate({
      planRevision, projectRoot, workspaceId, preflightRequestId, frozenTasks, approvedBaseCommit, baseProvenance,
      validateBeforeCommit, preserveFrozen, commitPrepared, preparationGuard,
      nativeAwaitRecovery, forwardPreparation }, isolation);
    const authority = this.#readPreparationAuthority(canonicalPath(projectRoot));
    if (authority && !preparationGitIsolationActive()) return withPreparationGitIsolation(authority.isolation.dataDir,
      () => this.prepareCandidate({ planRevision, projectRoot, workspaceId, preflightRequestId, frozenTasks,
        approvedBaseCommit, baseProvenance, validateBeforeCommit, preserveFrozen, commitPrepared, preparationGuard,
        nativeAwaitRecovery, forwardPreparation, awaitOperationId, admitAwaitPromotion, readAcceptedAwaitOutcome,
        appendTaskId, confirmedAwaitPrefix, reviewedAwaitContinuation }));
    if (authority && authority.phase !== "completed" && preflightRequestId !== authority.requestId) {
      throw new Error("Isolated original preparation still owns this candidate");
    }
    const revision = String(planRevision ?? "").trim();
    const baseCommit = String(approvedBaseCommit ?? "").trim();
    const localSource = baseProvenance?.kind === LOCAL_SOURCE_BASELINE_PROVENANCE
      ? normalizedBaseProvenance(baseProvenance, baseCommit) : null;
    const nativeSource = baseProvenance?.kind === NATIVE_MAIN_PROVENANCE
      ? normalizedBaseProvenance(baseProvenance, baseCommit) : null;
    // An ordinary Accept only uses committed objects from the primary.
    const ordinaryAwait = awaitOperationId && commitPrepared && !preflightRequestId
      && !nativeAwaitRecovery && !forwardPreparation && !preparationGuard && !localSource
      && !nativeSource?.approvedLocalMainCommit && !nativeSource?.approvedOriginMainCommit;
    if (confirmedAwaitPrefix && (!ordinaryAwait || !appendTaskId || !readAcceptedAwaitOutcome)) {
      throw new Error("Confirmed PreRelease append requires its ordinary Accept owner");
    }
    const primaryOptions = { includeDirty: !ordinaryAwait };
    const usesCommittedAuthority = confirmedAwaitPrefix || reviewedAwaitContinuation;
    const initial = usesCommittedAuthority ? await repositoryDirectories(projectRoot) : await primarySnapshot(projectRoot, primaryOptions);
    if (!usesCommittedAuthority) assertPrimarySnapshot(initial, "native release preparation");
    if (!revision || !/^[a-f0-9]{40}$/u.test(baseCommit)
        || (!usesCommittedAuthority && ((localSource ?? nativeSource)?.agreedMainCommit ?? baseCommit) !== initial.mainCommit)) {
      throw new Error("native release requires the exact agreed local main and plan revision");
    }
    const published = usesCommittedAuthority ? nativeSource?.publishedBaseCommit ?? null
      : await durablePublishedRevision(this.#environment, initial.root);
    const provenance = normalizedBaseProvenance(baseProvenance ?? (published ? {
      schemaVersion: 1, kind: NATIVE_MAIN_PROVENANCE,
      publishedBaseCommit: published, agreedMainCommit: baseCommit,
    } : null), baseCommit);
    assertReleaseBaseProvenance({ publishedBaseCommit: published, baseCommit, provenance });
    const requestedTasks = normalizedFrozenTasks(frozenTasks);
    const lock = path.join(this.dataDir, "locks", `release-git-${taskRepositoryKey(initial.root)}`);
    const preparationLockStarted = performance.now();
    return withInterprocessLocks([lock], async (promotionLease) => {
      const prefix = confirmedAwaitPrefix && await this.readConfirmedAwaitPrefix({
        projectRoot: initial.root, workspaceId, readAcceptedAwaitOutcome,
      });
      if (confirmedAwaitPrefix && (prefix?.manifestHash !== confirmedAwaitPrefix.manifestHash
          || prefix?.head !== confirmedAwaitPrefix.head || prefix.checkpointHash !== confirmedAwaitPrefix.checkpointHash
          || prefix.manifest.baseCommit !== baseCommit
          || stableManifest(prefix.manifest.baseProvenance ?? null) !== stableManifest(provenance))) {
        throw new Error("Confirmed PreRelease prefix changed before append");
      }
      const layout = await this.#layout(initial.root);
      if (layout.shared && workspaceId !== layout.receipt.plan.workspaceId) {
        throw new Error("Shared PreRelease belongs to another Workspace");
      }
      recordTaskOperationTiming("preparation:candidate-lock-wait", {
        durationMs: performance.now() - preparationLockStarted,
      });
      const validateArchive = async () => {
        if (validateBeforeCommit) await validateBeforeCommit();
        await this.assertPrimaryInvariant(initial.root, { phase: "original Accept archive" });
        const current = await primarySnapshot(initial.root);
        const remote = await runGit(["ls-remote", "origin", "refs/heads/main"], { cwd: initial.root });
        if (current.mainCommit !== initial.mainCommit || current.headCommit !== initial.headCommit
            || current.branchRef !== initial.branchRef
            || current.dirty.indexFingerprint !== initial.dirty.indexFingerprint
            || current.dirty.fingerprint !== initial.dirty.fingerprint
            || await durablePublishedRevision(this.#environment, initial.root) !== published
            || remote.split(/\s/u)[0] !== nativeAwaitRecovery.originMainCommit) throw new Error("Original Accept archive authority changed");
      };
      const branchRef = PRERELEASE_REF;
      const journalFile = path.join(layout.root, "native-preparation.json");
      const originalJournal = awaitOperationId && !nativeAwaitRecovery ? await readJson(journalFile) : null;
      if (originalJournal?.phase === "prepared" && originalJournal.requestId !== awaitOperationId) {
        throw interruptedAwaitRefusal("unresolved preparation needs its original reconciliation");
      }
      // The guard-based continuation can finish its own already-promoted
      // checkpoint. Only explicit promotion admission can move an old ref.
      const samePromotedOriginal = originalJournal?.phase === "prepared"
        && /^[a-f0-9]{64}$/u.test(originalJournal.authorityHash ?? "") && !prefix && !forwardPreparation && !preparationGuard;
      const original = nativeAwaitRecovery ?? (samePromotedOriginal ? {
        operationId: awaitOperationId, workspaceId, taskId: appendTaskId,
        resultCommit: requestedTasks.find(task => task.taskId === appendTaskId)?.resultCommit,
        preparedPromotion: { journalHash: sha256(await awaitEvidenceBytes(journalFile)) },
      } : null);
      const interrupted = original?.preparedPromotion;
      if (interrupted && (workspaceId !== original.workspaceId || !commitPrepared
          || awaitOperationId !== original.operationId || forwardPreparation || preparationGuard
          || !requestedTasks.some(task => task.taskId === original.taskId
            && task.resultCommit === original.resultCommit))) {
        throw interruptedAwaitRefusal("original Accept owner or selected result changed");
      }
      const preparedPromotion = interrupted
        ? await this.#readInterruptedAwait(layout, initial, original, interrupted.journalHash)
        : null;
      if (reviewedAwaitContinuation && (!samePromotedOriginal
          || interrupted.journalHash !== reviewedAwaitContinuation.journalHash
          || (originalJournal.commonGitAppend?.reviewedHistoryBase ?? originalJournal.reviewedRebuild?.main)
            !== reviewedAwaitContinuation.reviewedHistoryBase)) {
        throw interruptedAwaitRefusal("original reviewed preparation changed");
      }
      if (samePromotedOriginal && (preparedPromotion.oldCheckpoint || preparedPromotion.branch !== originalJournal.target
          || preparedPromotion.checkout !== PRERELEASE_REF)) {
        throw interruptedAwaitRefusal("original still requires promotion admission");
      }
      const sealedManifest = preparedPromotion?.journal.authorityHash
        ? await readSharedReleaseEvidence(layout.evidenceRoot, preparedPromotion.journal.manifestHash) : null;
      const tasks = sealedManifest ? normalizedFrozenTasks(sealedManifest.tasks) : requestedTasks;
      if (sealedManifest && !sameFrozenSelection(tasks, requestedTasks)) {
        throw interruptedAwaitRefusal("original selected results changed");
      }
      const archive = nativeAwaitRecovery && !interrupted && !layout.shared ? await archivePublishedNotesCheckout({
        layout: { ...layout, primaryRoot: initial.root }, original: nativeAwaitRecovery.predecessor ?? nativeAwaitRecovery,
        successor: nativeAwaitRecovery.predecessor ? nativeAwaitRecovery : null,
        frozenTasks: tasks, publishedRevision: published, validate: validateArchive,
        gitAt: (cwd, args, options) => runGit(args, { ...options, cwd }),
        assertClone: repositoryRoot => assertReleaseCloneForPublication({ repositoryRoot }),
        readJson, writeJson: writeJsonAtomic,
      }) : null;
      // Forward custody never recreates a missing clone or rewrites its marker
      // before accounting for the original effects. Missing/partial stays put.
      if (forwardPreparation && nativeAwaitRecovery) throw new Error("Forward preparation cannot archive another Accept original");
      const clone = preparedPromotion?.clone ?? (prefix || forwardPreparation && !this.#isolationContext
        ? { ...layout, ...await this.#assertManagedReleaseCheckout(layout) }
        : await this.#ensureClone(initial, [baseCommit, ...tasks.map(task => task.resultCommit)], layout));
      if (prefix && (!samePath(clone.primaryRoot, initial.root)
          || !samePath(clone.primaryGitCommonDir, initial.commonDir))) {
        throw new Error("Confirmed PreRelease repository changed before append");
      }
      if (this.#isolationContext) await this.#assertIsolationClone(clone, this.#isolationContext);
      const git = (args, options = {}) => runGit(args, { ...options, cwd: clone.releaseRoot, timeoutMs: null });
      const checkpoint = preparedPromotion ? preparedPromotion.journal.before.checkpoint
        : await readJson(clone.checkpointFile);
      if (!commitPrepared && !preparationGuard && !forwardPreparation && !nativeAwaitRecovery
          && checkpoint?.planRevision === revision && checkpoint.baseCommit === baseCommit) {
        const prepared = await this.frozenCandidate(initial.root);
        if (prepared.manifest.commonGitAppend || clone.shared) {
          if (!sameFrozenSelection(prepared.manifest.tasks, tasks)) throw new Error("Prepared PreRelease selection changed");
          if (validateBeforeCommit) await validateBeforeCommit();
          return { ...prepared, branch: RELEASE_BRANCH, independentGitCommonDir: !clone.shared,
            frozenTasks: tasks, mergedTaskIds: tasks.map(task => task.taskId) };
        }
      }
      if (forwardPreparation) {
        if (!preparationGuard || !preflightRequestId || typeof commitPrepared !== "function"
            || typeof forwardPreparation.observeEffects !== "function") throw new Error("Forward preparation owning boundaries are incomplete");
        const journalFile = path.join(layout.root, "native-preparation.json");
        const readEffectRecord = async file => {
          const entry = await lstat(file).catch(error => { if (error.code === "ENOENT") return null; throw error; });
          if (!entry) return null;
          if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("Forward preparation effect record is unsafe");
          const bytes = await readFile(file);
          return { sha256: sha256(bytes), bytes: bytes.length, value: JSON.parse(bytes) };
        };
        // Native journals contain complete index/automatic inventories. Their
        // evidence digest is streamed independently of parsed checkpoints;
        // the native sequencer still owns parsing and semantic validation.
        const nativeRecordHash = async file => {
          const entry = await lstat(file).catch(error => { if (error.code === "ENOENT") return null; throw error; });
          if (!entry) return null;
          if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("Forward preparation effect record is unsafe");
          const sameFile = info => info.isFile() && !info.isSymbolicLink()
            && ["dev", "ino", "size", "mtimeMs", "ctimeMs"].every(key => info[key] === entry[key]);
          const handle = await open(file, "r");
          try {
            if (!sameFile(await handle.stat())) throw new Error("Forward native effect record changed");
            const digest = createHash("sha256");
            let bytes = 0;
            for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 64 * 1024 })) {
              bytes += chunk.length;
              if (bytes > entry.size) throw new Error("Forward native effect record changed");
              digest.update(chunk);
            }
            if (bytes !== entry.size || !sameFile(await handle.stat()) || !sameFile(await lstat(file))) {
              throw new Error("Forward native effect record changed");
            }
            return digest.digest("hex");
          } finally { await handle.close(); }
        };
        const journalRecord = await readEffectRecord(journalFile), journal = journalRecord?.value;
        const checkpointBytes = await readFile(clone.checkpointFile).catch(error => {
          if (this.#isolationContext && error.code === "ENOENT") return null; throw error;
        });
        const nativeRoot = path.join(layout.root, "native-merges");
        const nativeInfo = await lstat(nativeRoot).catch(error => { if (error.code === "ENOENT") return null; throw error; });
        if (nativeInfo && (!nativeInfo.isDirectory() || nativeInfo.isSymbolicLink())) throw new Error("Forward native staging custody changed");
        const entries = await readdir(nativeRoot, { withFileTypes: true }).catch(error => { if (error.code === "ENOENT") return []; throw error; });
        const native = [];
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
          const folder = path.join(nativeRoot, entry.name), info = await lstat(folder);
          if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Forward native root custody changed");
          const mergeHash = await nativeRecordHash(path.join(folder, "merge.json"));
          const bundle = await lstat(path.join(folder, "source.bundle")).catch(error => { if (error.code === "ENOENT") return null; throw error; });
          if (bundle && (!bundle.isFile() || bundle.isSymbolicLink())) throw new Error("Forward native transport custody changed");
          native.push({ root: entry.name, mergeHash,
            transport: bundle ? { bytes: bundle.size, dev: bundle.dev, ino: bundle.ino, mtimeMs: bundle.mtimeMs } : null });
        }
        const inventory = { schemaVersion: 1, checkpointHash: checkpointBytes === null ? null : sha256(checkpointBytes),
          markerHash: sha256(await readFile(clone.markerFile)),
          journalHash: journalRecord?.sha256 ?? null, native,
          refsHash: sha256(await git(["for-each-ref", "--format=%(refname)%00%(objectname)"])),
          checkoutHead: await git(["rev-parse", "HEAD^{commit}"]),
          checkoutTree: await git(["rev-parse", "HEAD^{tree}"]),
          checkoutIndexHash: sha256(await git(["ls-files", "--stage", "-z"])),
          checkoutDirtyHash: sha256(await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"])) };
        await forwardPreparation.observeEffects(inventory);
        await validateBeforeCommit();
        // A committed candidate with a lost reply is adopted exactly once,
        // without composing, fetching, checking out or creating another body.
        if (checkpoint?.preflightRequestId === preflightRequestId) {
          const source = await this.frozenCandidate(initial.root);
          const manifest = JSON.parse(await readFile(source.manifestFile, "utf8"));
          const p = manifest.preparationIdentity;
          const allowedSources = [forwardPreparation.originalEnvelope, { sourceCommit: preparationGuard.sourceCommit,
            sourceTree: preparationGuard.sourceTree, sourceClosureHash: preparationGuard.sourceClosureHash }];
          if (source.checkpointPhase !== "prepared" || manifest.compositionPolicy !== NATIVE_RELEASE_POLICY
              || source.planRevision !== revision || source.baseCommit !== baseCommit
              || source.tree !== preparationGuard.approvedTree || manifest.workspaceId !== workspaceId
              || stableManifest(normalizedFrozenTasks(manifest.tasks)) !== stableManifest(tasks)
              || stableManifest(manifest.baseProvenance) !== stableManifest(provenance)
              || p?.argumentsHash !== preparationGuard.argumentsHash || p.publicationHash !== preparationGuard.publicationHash
              || ![preparationGuard.checkpointHash, forwardPreparation.originalEnvelope.repositories[0].checkpointHash]
                .includes(p.previousCheckpointHash)
              || !allowedSources.some(s => s.sourceCommit === p.sourceCommit && s.sourceTree === p.sourceTree
                && s.sourceClosureHash === p.sourceClosureHash)
              || !journal || journal.requestId !== preflightRequestId || !["prepared", "completed"].includes(journal.phase)
              || journal.manifestHash !== source.manifestHash || journal.target !== source.preReleaseHead
              || journal.targetTree !== source.tree) throw new Error("Original committed preparation candidate cannot be adopted exactly");
          const authority = await this.#nativeHistoryAuthority({ projectRoot: initial.root, provenance,
            planRevision: revision, tasks });
          await assertNativePreparedComposition({ git, baseCommit, tasks, historyAuthority: authority,
            testRepositoryRoot: initial.root,
            merges: manifest.merges, head: source.preReleaseHead, tree: source.tree,
            identity: { policy: NATIVE_RELEASE_POLICY, workspaceId, planRevision: revision, baseCommit, tasks },
            });
          const current = await primarySnapshot(initial.root);
          const remote = await git(["ls-remote", "origin", "refs/heads/main"]);
          if (current.mainCommit !== preparationGuard.primaryMainCommit || current.headCommit !== initial.headCommit
              || current.branchRef !== initial.branchRef || current.dirty.indexFingerprint !== initial.dirty.indexFingerprint
              || current.dirty.fingerprint !== initial.dirty.fingerprint
              || remote.split(/\s/u)[0] !== preparationGuard.originMainCommit) throw new Error("Forward adoption current main/origin changed");
          if (localSource) await assertInstalledLocalSourceBaseline({ provenance: localSource, git,
            readOwnGitPublication: input => readOwnGitPublicationOrigin({ dataDir: this.#publicationDataDir, ...input }),
            originalAuthority: this.#historicalChangelogOriginal(localSource),
            repositoryRoot: initial.root, adoptionGit: (args, options = {}) => runGit(args, { ...options, cwd: initial.root }),
            primaryMainCommit: current.mainCommit, publishedRevision: published, planRevision: revision,
            tasks, runtimeRoot: defaultRuntimeRoot({ environment: this.#environment }), environment: this.#environment });
          await validateBeforeCommit();
          const result = { ...source, manifest, frozenTasks: tasks, mergedTaskIds: tasks.map(task => task.taskId),
            advisoryBaselineCommit: journal.before?.branch ?? provenance?.publishedBaseCommit ?? published,
            reused: true, forwardAdoptedOriginal: true };
          if (journal.phase !== "completed") await writeJsonAtomic(journalFile, { ...journal, phase: "completed" });
          await commitPrepared(result);
          return result;
        }
        if (journal && !["completed", "rolled_back"].includes(journal.phase)) {
          throw Object.assign(new Error("Original preparation has partial promotion without a complete candidate; preserve its journal"),
            { code: "AWAIT_PREPARATION_UNKNOWN" });
        }
      }
      if (nativeAwaitRecovery?.predecessor && !checkpoint) {
        if (await runGit(["rev-parse", "HEAD^{commit}"], { cwd: clone.releaseRoot }) !== initial.mainCommit
            || await runGit(["symbolic-ref", "HEAD"], { cwd: clone.releaseRoot }) !== "refs/heads/main"
            || await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: clone.releaseRoot })
            || await gitMaybe(["rev-parse", "refs/heads/PreRelease^{commit}"], { cwd: clone.releaseRoot })) {
          throw Object.assign(new Error("Failed Accept successor requires an exact fresh clone"), { code: "AWAIT_PREPARATION_UNKNOWN" });
        }
      }
      if (preserveFrozen && ["freezing", "frozen"].includes(checkpoint?.phase)) throw new ReleaseCandidateFrozenError();
      const validatePreparationMain = async () => {
        if (!preparationGuard) return;
        const current = await primarySnapshot(initial.root);
        const remote = await git(["ls-remote", "origin", "refs/heads/main"]);
        if (current.mainCommit !== preparationGuard.primaryMainCommit
            || current.headCommit !== initial.headCommit || current.branchRef !== initial.branchRef
            || remote.split(/\s/u)[0] !== preparationGuard.originMainCommit) {
          throw new TaskPreparationRejectedError("Preparation current main or remote changed");
        }
      };
      await validatePreparationMain();
      if (this.#isolationContext) {
        if (checkpoint || await gitMaybe(["rev-parse", "refs/heads/PreRelease^{commit}"], { cwd: clone.releaseRoot })
            || await git(["rev-parse", "HEAD^{commit}"]) !== initial.mainCommit
            || await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"])) {
          throw new TaskPreparationRejectedError("Isolated first candidate checkpoint/ref/checkout is not pristine");
        }
      } else await assertPreparationCheckpoint({ guard: preparationGuard, clone, initial, checkpoint, git });
      // The original isolation bundle remains historical evidence. Once its
      // owner completed, ordinary later selections read their exact objects
      // from the registered primary without changing either repository's config.
      const workspace = authority?.phase === "completed" && !forwardPreparation ? initial.root : "workspace";
      const incoming = prefix ? tasks.find(task => task.taskId === appendTaskId) : null;
      if (prefix && !incoming) throw new Error("Confirmed PreRelease append requires its exact result");
      // Operational source objects are verification inputs, not merge bases.
      await measureTaskOperation("native:release-inputs", async () => {
        const commits = [...new Set([baseCommit, ...(localSource ? [localSource.sourceBaseCommit] : []),
          ...(prefix ? [incoming.resultCommit] : tasks.map(task => task.resultCommit))])];
        const trackingMain = "refs/remotes/workspace/main";
        const queries = prefix ? commits : [...commits, trackingMain];
        const available = String(await git(["--no-replace-objects", "cat-file",
          "--batch-check=%(objectname) %(objecttype)"], { input: queries.join("\n") + "\n" })).split(/\r?\n/u);
        if (available.length !== queries.length) throw new Error("Native release input lookup is malformed");
        const missing = commits.filter((commit, index) => available[index] !== commit + " commit");
        if (preparedPromotion) {
          if (missing.length) throw interruptedAwaitRefusal("exact prepared input is missing");
          return;
        }
        if (clone.shared) {
          if (missing.length) throw new Error("An exact PreRelease input is missing from the shared Git repository");
          return;
        }
        const trackingChanged = !prefix && available.at(-1) !== initial.mainCommit + " commit";
        if (!trackingChanged && !missing.length) return;
        const refspecs = [...(trackingChanged ? ["+refs/heads/main:" + trackingMain] : []), ...missing];
        const fetch = prefix
          ? ["fetch", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", initial.root, "--stdin"]
          : ["fetch", "--prune", workspace, "--stdin"];
        await git(["-c", "fetch.unpackLimit=1", ...fetch], { input: refspecs.join("\n") + "\n" });
      });
      const derivedRequest = { projectRoot: initial.root, provenance: baseProvenance, planRevision: revision, tasks };
      const derived = this.#derivedLocalSourceProof(derivedRequest);
      let assertLocalSourceCurrent;
      if (derived) assertLocalSourceCurrent = () => this.assertDerivedInstalledSourceCurrent(derivedRequest);
      const verifiedLocalSource = derived?.verified ?? (localSource ? await measureTaskOperation("native:installed-source-proof",
        async () => assertInstalledLocalSourceBaseline({ provenance: localSource, git,
          onVerified: recheck => { assertLocalSourceCurrent = recheck; },
          readOwnGitPublication: input => readOwnGitPublicationOrigin({ dataDir: this.#publicationDataDir, ...input }),
          originalAuthority: this.#historicalChangelogOriginal(localSource),
          repositoryRoot: initial.root,
          adoptionGit: (args, options = {}) => runGit(args, { ...options, cwd: initial.root }),
          primaryMainCommit: (await primarySnapshot(initial.root)).mainCommit,
          publishedRevision: await durablePublishedRevision(this.#environment, initial.root),
          planRevision: revision, tasks, runtimeRoot: defaultRuntimeRoot({ environment: this.#environment }),
          environment: this.#environment,
        })) : null);
      if (derived) await assertLocalSourceCurrent();
      const historyGit = (args, options) => git(["--no-replace-objects", ...args], options);
      const historyIncoming = prefix && incoming.baseCommit && incoming.baseCommit !== baseCommit
        && await gitMaybe(["--no-replace-objects", "merge-base", "--is-ancestor",
          incoming.resultCommit, prefix.head], { cwd: initial.root }) !== null
        ? { ...incoming, baseCommit: await historicalSelectedBase(historyGit, baseCommit, incoming) } : incoming;
      const incomingPaths = prefix ? await changedReleasePaths(historyGit, historyIncoming.baseCommit || baseCommit, incoming.resultCommit) : null;
      const needsReviewedMain = prefix?.reviewedMain && incoming.baseCommit !== baseCommit
        && await gitMaybe(["--no-replace-objects", "merge-base", "--is-ancestor", incoming.baseCommit, baseCommit],
          { cwd: initial.root }) === null;
      const priorAppend = preparedPromotion?.journal.commonGitAppend;
      const readEvidence = hash => readSharedReleaseEvidence(clone.evidenceRoot, hash);
      const appendEligible = (clone.shared || prefix) && commitPrepared && awaitOperationId && appendTaskId
        && !nativeAwaitRecovery && !forwardPreparation && !preparationGuard;
      const previousAppendManifest = appendEligible && !prefix && !preparedPromotion && checkpoint?.phase === "prepared"
        ? await readEvidence(checkpoint.manifestHash) : null;
      const selectedResults = new Map(tasks.map(task => [task.taskId, task.resultCommit]));
      // A returned result remains in the previous generation. Rebuild the
      // current selection from its published base instead of merging onto it.
      const rebuildSelection = previousAppendManifest?.tasks.some(
        task => selectedResults.get(task.taskId) !== task.resultCommit);
      const canAppend = appendEligible && (prefix || previousAppendManifest && !rebuildSelection);
      let acceptedResolutionSource = sealedManifest?.acceptedResolutionSource ?? null;
      const resolutionScope = { workspaceId, primaryRoot: initial.root, primaryGitCommonDir: initial.commonDir, baseCommit };
      const readOutcome = readAcceptedAwaitOutcome ?? this.#readAcceptedAwaitOutcome;
      const readAcceptedResolution = clone.shared && (rebuildSelection || acceptedResolutionSource) ? async input => {
        if (!acceptedResolutionSource) {
          const confirmed = await this.readConfirmedAwaitPrefix({ projectRoot: initial.root, workspaceId,
            readAcceptedAwaitOutcome: readOutcome, includeAcceptOperationId: true });
          if (!confirmed?.acceptOperationId || confirmed.manifestHash !== checkpoint.manifestHash
              || confirmed.head !== checkpoint.preReleaseHead) return null;
          acceptedResolutionSource = { requestId: confirmed.acceptOperationId, manifestHash: confirmed.manifestHash,
            head: confirmed.head, tree: confirmed.tree };
        }
        return acceptedResolutionReader({ source: acceptedResolutionSource, git: historyGit,
          readEvidence, readOutcome, manifest: resolutionScope })(input);
      } : null;
      const rebuild = !priorAppend && !canAppend && !localSource
        ? await this.#reviewedRebuildHistory({ git: historyGit, projectRoot: initial.root, layout, workspaceId,
          publishedBase: provenance?.publishedBaseCommit, baseCommit, tasks, before: checkpoint?.preReleaseHead,
          captured: sealedManifest ? sealedManifest.reviewedRebuild ?? null : undefined }) : null;
      const reviewedRebuildMain = rebuild?.main;
      const approvedMigrationMain = prefix?.reviewedMain?.agreedMainCommit;
      const legacyReviewMain = priorAppend?.reviewedIntegrate ? priorAppend.reviewedHistoryBase
        : !needsReviewedMain && approvedMigrationMain && incoming.baseCommit !== approvedMigrationMain ? approvedMigrationMain : null;
      const scopedTask = priorAppend?.reviewedIntegrate
        ? tasks.find(task => task.taskId === priorAppend.taskId) : incoming;
      const reviewedIntegrate = legacyReviewMain && await readReviewedIntegrateMain({
        git: historyGit, task: scopedTask, projectRoot: initial.root, dataDir: this.#publicationDataDir, workspaceId,
        reviewedMain: legacyReviewMain, compositionBase: baseCommit, prefixHead: priorAppend?.before ?? prefix.head,
        expected: priorAppend?.reviewedIntegrate,
      });
      if (priorAppend?.reviewedIntegrate && !reviewedIntegrate) {
        throw interruptedAwaitRefusal("original Integrate agreed main evidence changed");
      }
      const reviewedHistoryBase = priorAppend?.reviewedHistoryBase
        ?? (reviewedIntegrate ? legacyReviewMain : needsReviewedMain ? incoming.baseCommit : null);
      const verifyReviewedHistoryBase = async () => {
        const expected = reviewedHistoryBase ?? reviewedRebuildMain;
        if (expected && await this.#reviewedAppendMain(initial.root, await this.#layout(initial.root),
          workspaceId, provenance?.publishedBaseCommit) !== expected) {
          if (reviewedAwaitContinuation) throw interruptedAwaitRefusal("reviewed main or publication changed before the original Accept");
          throw new Error("Confirmed PreRelease reviewed main changed before Accept");
        }
      };
      await verifyReviewedHistoryBase();
      const needsHistoryAuthority = !prefix || incomingPaths.some(file => file !== "CHANGELOG.md"
        && /(?:^|\/)(?:CHANGELOG\.md|package(?:-lock)?\.json)$/iu.test(file));
      const historyTasks = reviewedIntegrate ? [scopedTask] : prefix ? [historyIncoming] : reviewedHistoryBase
        ? tasks.filter(task => task.taskId === appendTaskId)
        : rebuild ? tasks.filter(task => !rebuild.tasks.includes(task)) : tasks;
      const historyRequest = { projectRoot: initial.root, provenance, planRevision: revision, tasks: historyTasks };
      const historyAuthority = reviewedHistoryBase ? { agreedMainMetadataBase: reviewedHistoryBase, adoptions: [] }
        : needsHistoryAuthority ? await this.#nativeHistoryAuthority({
        ...historyRequest, primary: prefix ? undefined : initial, verifiedLocalSource,
      }) : null;
      if (historyAuthority?.publishedMetadata) historyRequest.expectedPublishedMetadata = historyAuthority.publishedMetadata;
      let assertLegacyMetadataCurrent;
      await measureTaskOperation("native:task-histories", async () => {
        await assertNativeTaskHistories({
          git: historyGit, baseCommit: reviewedHistoryBase ?? baseCommit, tasks: historyTasks, historyAuthority,
          testRepositoryRoot: initial.root, onVerified: recheck => { assertLegacyMetadataCurrent = recheck; },
        });
        if (reviewedRebuildMain) await assertNativeTaskHistories({
          git: historyGit, baseCommit: reviewedRebuildMain, tasks: rebuild.tasks,
          historyAuthority: { agreedMainMetadataBase: reviewedRebuildMain, adoptions: [] }, testRepositoryRoot: initial.root,
        });
      });
      // Reading an unchanged Await set must retain an already accepted append.
      // Set changes (including Return) still enter their existing rebuild path.
      if (!appendTaskId && !nativeAwaitRecovery && !forwardPreparation && !preparationGuard
          && !preflightRequestId && checkpoint?.phase === "prepared" && checkpoint.planRevision === revision
          && checkpoint.baseCommit === baseCommit && stableManifest(checkpoint.baseProvenance ?? null) === stableManifest(provenance)
          && /^[a-f0-9]{64}$/u.test(checkpoint.manifestHash ?? "")) {
        const bytes = await readFile(path.join(clone.evidenceRoot, checkpoint.manifestHash + ".json"));
        const manifest = JSON.parse(bytes);
        if (manifest.awaitAppend && sha256(bytes) === checkpoint.manifestHash
            && manifest.workspaceId === workspaceId && sameFrozenSelection(manifest.tasks, tasks)) {
          const retained = await this.frozenCandidate(initial.root);
          await assertAwaitRetainedContent({ git: historyGit, tasks, awaitAppend: manifest.awaitAppend,
            head: retained.preReleaseHead, tree: retained.tree });
          await validateBeforeCommit?.();
          const result = { ...retained, manifest, frozenTasks: tasks, mergedTaskIds: tasks.map(task => task.taskId),
            reused: true, advisoryBaselineCommit: retained.preReleaseHead };
          if (commitPrepared) await commitPrepared(result);
          return result;
        }
      }
      const commonGitAppend = priorAppend ?? (canAppend ? {
        before: await git(["rev-parse", `${PRERELEASE_REF}^{commit}`]), taskId: appendTaskId,
        previousManifestHash: checkpoint.manifestHash, previousHead: checkpoint.preReleaseHead,
        contentReplayBase: baseCommit,
        ...(reviewedHistoryBase ? { reviewedHistoryBase } : {}),
        ...(reviewedIntegrate ? { reviewedIntegrate: reviewedIntegrate.binding } : {}),
      } : null);
      const readReviewedAppend = this.#reviewedAppendReader({ git: historyGit, projectRoot: initial.root, layout });
      const priorManifest = commonGitAppend && (prefix?.manifest ?? previousAppendManifest
        ?? await readEvidence(commonGitAppend.previousManifestHash));
      const prior = commonGitAppend ? releaseContentWitness(historyGit, commonGitAppend.previousHead,
        priorManifest, readEvidence, { readReviewedAppend, readOutcome }) : null;
      if (commonGitAppend && !preparedPromotion) {
        const head = await git(["rev-parse", "HEAD^{commit}"]);
        if (head !== commonGitAppend.before || await git(["symbolic-ref", "HEAD"]) !== PRERELEASE_REF) {
          throw new Error("Shared PreRelease checkout is not attached at the candidate head");
        }
        if (prefix) {
          if (head !== prefix.head || checkpoint.manifestHash !== prefix.manifestHash
              || checkpoint.preReleaseHead !== prefix.head) throw new Error("Confirmed PreRelease advanced during append");
        } else {
          await git(["merge-base", "--is-ancestor", checkpoint.preReleaseHead, head]);
          await git(["merge-base", "--is-ancestor", baseCommit, head]);
        }
        const selected = new Map(tasks.map(task => [task.taskId, task.resultCommit]));
        if (prior.tasks.some(task => selected.get(task.taskId) !== task.resultCommit)) {
          throw new Error("Shared PreRelease prior selection changed before append");
        }
      }
      // A full composition never inherits the previous PreRelease tree.
      const beforeAppend = !rebuildSelection && !commonGitAppend && appendTaskId && awaitOperationId && commitPrepared && !preparedPromotion && !nativeAwaitRecovery
        && !preflightRequestId && !forwardPreparation && !preparationGuard
        ? await git(["rev-parse", "--verify", "--quiet", `${branchRef}^{commit}`], { acceptableExitCodes: [1] }) : null;
      const awaitAppend = preparedPromotion?.journal.awaitAppend
        ?? (beforeAppend ? { before: beforeAppend, taskId: appendTaskId } : null);
      const append = commonGitAppend ?? awaitAppend;
      const mergeBase = append?.before ?? baseCommit;
      const mergeTasks = append ? tasks.filter(task => task.taskId === append.taskId) : tasks;
      if (append && mergeTasks.length !== 1) throw new Error("PreRelease requires one exact Test result");
      const identity = { policy: NATIVE_RELEASE_POLICY, workspaceId, planRevision: revision,
        baseCommit: mergeBase, tasks: mergeTasks, ...(commonGitAppend ? { commonGitAppend } : awaitAppend ? { awaitAppend } : {}),
        ...(rebuild?.binding ? { reviewedRebuild: rebuild.binding } : {}) };
      const retainedTasks = commonGitAppend ? tasks.filter(task => task.taskId !== commonGitAppend.taskId) : [];
      let releasePaths = sealedManifest?.retainedReleasePaths;
      let retainedRechecks = [];
      let retainedMigrationChecks = [];
      const verifyCommonRetained = (git, head, tree) => commonGitAppend ? measureTaskOperation("native:await-retained", async () => {
        retainedRechecks = await retainedAwaitRechecks(priorManifest, retainedTasks,
          { git: historyGit, readEvidence, readOutcome, readReviewedAppend });
        if (prefix) {
          const sameSharedSelection = clone.shared && stableManifest(retainedTasks) === stableManifest(prefix.tasks);
          if (sameSharedSelection) {
            retainedMigrationChecks = await measureTaskOperation("native:await-retained-evidence",
              () => retainedMigrationRechecks({ git: historyGit, manifest: prefix.manifest, head: prefix.head, readEvidence }));
          }
          const { retained, changed } = await measureTaskOperation("native:await-retained-paths", async () => {
            const retained = Array.isArray(prefix.manifest.retainedReleasePaths)
              ? new Set(prefix.manifest.retainedReleasePaths)
              : await retainedReleasePathIndex(historyGit, baseCommit, prefix.tasks, prefix.head);
            const changed = await changedReleasePaths(git, prefix.head, head);
            releasePaths = [...new Set([...retained, ...changed, ...incomingPaths])].sort();
            return { retained, changed };
          });
          // The previous terminal proof already verifies its exact tree. Only
          // changes to that selected path set can invalidate the saved proof.
          if ((!clone.shared || sameSharedSelection) && !changed.some(file => retained.has(file))) return;
          // A legacy manifest can reconstruct the index from the same exact
          // commits. The terminal proof binds the unchanged tree. Replay
          // includes all changed paths, including rename destinations.
          if (sameSharedSelection) {
            return measureTaskOperation("native:await-retained-delta",
              () => assertRetainedReleasePathDelta({ git: historyGit, tasks: retainedTasks, head, tree,
                contentBase: prior.baseCommit, paths: changed, prefix: { head: prefix.head, tree: prefix.tree } }));
          }
        }
        await assertRetainedReleaseResults(git, retainedTasks, head, tree, prior);
      }) : undefined;
      const mergeKey = sha256(stableManifest(identity));
      const captureId = mergeKey.slice(0, 24);
      const legacyMergeRoot = path.join(layout.root, "native-merges", captureId);
      const legacyCapture = appendTaskId && await existingNativeMergeCapture(legacyMergeRoot, identity);
      // Reopen an issued capture in place. New Accept scratch belongs to its
      // incoming Task, even while the authoritative PreRelease is standalone.
      const mergeRoot = appendTaskId && !legacyCapture
        ? path.join(this.dataDir, "task-worktrees", normalizedTaskId(appendTaskId),
          "accept", taskRepositoryKey(initial.root), captureId)
        : legacyMergeRoot;
      const preparedTargetRef = `refs/agent-hub/await-prepared/${mergeKey}`;
      const verifyRetained = (git, head, tree) => awaitAppend
        ? measureTaskOperation("native:await-retained-content", () => assertAwaitRetainedContent({
          git, tasks, awaitAppend, head, tree,
        })) : null;
      const canWitness = typeof readAcceptedAwaitOutcome === "function" && awaitOperationId && commitPrepared
        && !nativeAwaitRecovery && !forwardPreparation && !preparationGuard && !localSource;
      const proofAuthority = sealedManifest ? preparedPromotion.journal.authorityHash : canWitness
        ? taskGitIdentityHash({ repositoryRoot: initial.root, primaryGitCommonDir: initial.commonDir,
          baseProvenance: provenance, historyAuthority }) : null;
      const readAcceptedPrefix = !append && !rebuildSelection && canWitness && checkpoint?.phase === "prepared" ? () =>
        measureTaskOperation("native:accepted-prefix", async () => {
          const bytes = await awaitEvidenceBytes(path.join(layout.root, "native-preparation.json"), { optional: true });
          const previous = bytes && JSON.parse(bytes);
          if (previous?.phase !== "completed" || !previous.requestId
              || previous.manifestHash !== checkpoint.manifestHash || previous.target !== checkpoint.preReleaseHead) return null;
          const outcome = readAcceptedAwaitOutcome(previous.requestId);
          const proof = outcome?.result?.evidence?.nativeAwaitProof;
          const expected = { version: 1, operationId: previous.requestId, workspaceId, repositoryRoot: initial.root,
            planRevision: checkpoint.planRevision, manifestHash: checkpoint.manifestHash,
            head: previous.target, tree: previous.targetTree, authorityHash: proofAuthority };
          if (outcome?.result?.task?.workflowStatus !== "awaiting_implementation"
              || !proof || stableManifest(proof) !== stableManifest(expected)) return null;
          if (!/^[a-f0-9]{64}$/u.test(expected.manifestHash) || !/^[a-f0-9]{40}$/u.test(expected.tree)) return null;
          const manifestFile = path.join(clone.evidenceRoot, expected.manifestHash + ".json");
          if (!samePath(checkpoint.manifestFile, manifestFile)) throw new Error("Accepted PreRelease manifest path changed");
          await assertPlainIsolationPath(clone.evidenceRoot);
          const manifestBytes = await awaitEvidenceBytes(manifestFile);
          if (sha256(manifestBytes) !== expected.manifestHash) throw new Error("Accepted PreRelease manifest changed");
          const old = JSON.parse(manifestBytes);
          const oldTasks = normalizedFrozenTasks(old.tasks);
          // Keep Windows Git argv bounded. Larger prefixes use the existing
          // bundle producer, which sends prerequisite OIDs over stdin.
          if (!oldTasks.length || oldTasks.length >= tasks.length || old.baseCommit !== baseCommit
              || process.platform === "win32" && oldTasks.length > 256
              || old.workspaceId !== workspaceId || old.planRevision !== expected.planRevision
              || old.compositionPolicy !== NATIVE_RELEASE_POLICY
              || stableManifest(oldTasks) !== stableManifest(tasks.slice(0, oldTasks.length))
              || !oldTasks.some(task => task.taskId === outcome.taskId
                && task.resultCommit === outcome.result.evidence.resultCommit)
              || old.merges?.length !== oldTasks.length || old.merges.at(-1)?.commit !== expected.head
              || !old.merges.every((step, index) => !step.resolved && !step.reviewedResolution
                && (!step.resolution || (step.resolution.conflictPaths?.length === 0
                  && !step.resolution.review && !step.resolution.compatibilityReview
                  && step.resolution.binding?.tree === step.resolution.binding?.automaticTree))
                && step.taskId === oldTasks[index].taskId && step.resultCommit === oldTasks[index].resultCommit
                && /^[a-f0-9]{40}$/u.test(step.commit))) return null;
          const current = await git(["--no-replace-objects", "rev-parse", "refs/heads/PreRelease^{commit}", "refs/heads/PreRelease^{tree}"]);
          if (current.split(/\r?\n/u).join(" ") !== expected.head + " " + expected.tree) {
            throw new Error("Accepted PreRelease PreRelease ref changed");
          }
          recordTaskOperationTiming("native:accepted-prefix-size", { count: oldTasks.length });
          return { head: expected.head, tree: expected.tree, merges: old.merges,
            sourceIdentityHash: taskGitIdentityHash({ policy: NATIVE_RELEASE_POLICY, workspaceId,
              planRevision: expected.planRevision, baseCommit, tasks: oldTasks }),
            sourceJournalHash: sha256(bytes) };
        }) : null;
      const readLegacyReuseBinding = async () => measureTaskOperation("native:legacy-prepared-verify", async () => {
        if (append || rebuildSelection || checkpoint?.phase !== "prepared" || checkpoint.baseCommit !== baseCommit
            || stableManifest(checkpoint.baseProvenance ?? null) !== stableManifest(provenance ?? null)) return null;
        const retained = await this.frozenCandidate(initial.root);
        const manifestBytes = await readFile(retained.manifestFile);
        if (sha256(manifestBytes) !== retained.manifestHash) throw new Error("Retained native manifest changed");
        const old = JSON.parse(manifestBytes);
        if (retained.checkpointPhase !== "prepared" || old.compositionPolicy !== NATIVE_RELEASE_POLICY
            || String(old.workspaceId ?? "") !== String(workspaceId ?? "")
            || stableManifest(old.baseProvenance ?? null) !== stableManifest(provenance ?? null)) return null;
        const oldTasks = normalizedFrozenTasks(old.tasks);
        const oldIdentity = { policy: NATIVE_RELEASE_POLICY, workspaceId, planRevision: retained.planRevision, baseCommit, tasks: oldTasks };
        const oldRoot = path.join(layout.root, "native-merges", sha256(stableManifest(oldIdentity)).slice(0, 24));
        const stateFile = path.join(oldRoot, "merge.json");
        const stateInfo = await lstat(stateFile).catch(error => { if (error.code === "ENOENT") return null; throw error; });
        if (!stateInfo?.isFile() || stateInfo.isSymbolicLink()) return null;
        const bytes = await readFile(stateFile), state = JSON.parse(bytes);
        if (taskGitIdentityHash(state.identity) !== taskGitIdentityHash(oldIdentity) || state.head !== retained.preReleaseHead
            || taskGitIdentityHash(state.merges) !== taskGitIdentityHash(old.merges)) return null;
        const oldAuthority = await this.#nativeHistoryAuthority({ projectRoot: initial.root, provenance,
          planRevision: retained.planRevision, tasks: oldTasks });
        if (taskGitIdentityHash(oldAuthority) !== taskGitIdentityHash(historyAuthority)) return null;
        const checkpointBytes = await readFile(clone.checkpointFile);
        if (sha256(await readFile(retained.manifestFile)) !== retained.manifestHash
            || stableManifest(JSON.parse(checkpointBytes)) !== stableManifest(checkpoint)) {
          throw new Error("Retained prepared prefix custody changed");
        }
        return { root: oldRoot, identityHash: taskGitIdentityHash(oldIdentity), head: retained.preReleaseHead,
          tree: retained.tree, journalHash: sha256(bytes), mergesHash: taskGitIdentityHash(old.merges),
          ordinaryGitObjects: state.ordinaryGitObjects === true, merges: old.merges,
          verifyInRepository: retainedGit => assertNativePreparedComposition({ git: retainedGit, baseCommit,
            tasks: oldTasks, merges: old.merges, head: retained.preReleaseHead, tree: retained.tree,
             identity: oldIdentity, historyAuthority: oldAuthority, testRepositoryRoot: initial.root }),
          unchanged: async () => sha256(await readFile(clone.checkpointFile)) === sha256(checkpointBytes)
            && sha256(await readFile(retained.manifestFile)) === retained.manifestHash };
      });
      const readPreparedComposition = async () => {
        await assertPlainIsolationPath(mergeRoot);
        const state = JSON.parse(await awaitEvidenceBytes(path.join(mergeRoot, "merge.json")));
        const { target: head, targetTree: tree } = preparedPromotion.journal;
        if (state.version !== 1 || stableManifest(state.identity) !== stableManifest(identity)
            || state.next !== mergeTasks.length || state.conflict || state.merging || state.provisioningObjects
            || state.head !== head) throw interruptedAwaitRefusal("completed native selection differs");
        if (state.ordinaryGitObjects === true || clone.shared) {
          await assertNativeMergedResults({ git: historyGit, baseCommit: mergeBase, tasks: mergeTasks,
            merges: state.merges, head, tree, identity, readAcceptedResolution });
          await verifyRetained(historyGit, head, tree);
        } else {
          await preparationObjectStore().withInputMath({
            sourceRoot: clone.releaseRoot, inputs: [head, mergeBase, ...mergeTasks.map(task => task.resultCommit)],
          }, async ({ repository }) => {
            const git = (args, options = {}) => runGit(["--no-replace-objects", ...args], { ...options, cwd: repository });
            await assertNativeMergedResults({ git, baseCommit: mergeBase, tasks: mergeTasks, merges: state.merges,
              head, tree, identity, readAcceptedResolution, acceptedResolutionGit: historyGit });
            await verifyRetained(git, head, tree);
          });
        }
        return { head, tree, merges: state.merges,
          ...(state.ordinaryGitObjects === true ? { preparedTargetRef } : {}) };
      };
      let directComposition = null, acceptedPrefix;
      if (!preparedPromotion) {
        const stateFile = path.join(mergeRoot, "merge.json");
        await assertPlainIsolationPath(mergeRoot);
        const saved = await awaitEvidenceBytes(stateFile, { optional: true });
        const state = saved ? JSON.parse(saved) : null;
        if (state?.ordinaryGitObjects === true) {
          if (state.version !== 1 || stableManifest(state.identity) !== stableManifest(identity)
              || state.next !== mergeTasks.length || state.conflict || state.merging || state.provisioningObjects) {
            throw interruptedAwaitRefusal("completed native selection differs");
          }
          const { head, tree, merges } = state;
          await assertNativeMergedResults({ git: historyGit, baseCommit: mergeBase, tasks: mergeTasks, merges, head, tree,
            identity, readAcceptedResolution });
          await verifyRetained(historyGit, head, tree);
          directComposition = { head, tree, merges, preparedTargetRef };
        } else if (!state && awaitOperationId && commitPrepared && !nativeAwaitRecovery
            && !forwardPreparation && !preparationGuard) {
          acceptedPrefix = await readAcceptedPrefix?.();
          if (!awaitAppend && checkpoint && !acceptedPrefix) {
            const legacy = await readLegacyReuseBinding();
            if (legacy?.ordinaryGitObjects) {
              await legacy.verifyInRepository(historyGit);
              if (!await legacy.unchanged()) throw new Error("Retained prepared prefix custody changed");
              acceptedPrefix = { head: legacy.head, tree: legacy.tree, merges: legacy.merges };
              recordTaskOperationTiming("native:prefix-reused", { count: legacy.merges.length });
            }
          }
          if (append || rebuildSelection || !checkpoint || acceptedPrefix) {
            directComposition = await prepareNativeGitObjects({
              git: historyGit, baseCommit: mergeBase, tasks: mergeTasks, identity, prefix: acceptedPrefix,
            });
            if (directComposition) {
              const { head, tree, merges } = directComposition;
              await verifyRetained(historyGit, head, tree);
              await git(["update-ref", preparedTargetRef, head]);
              await mkdir(mergeRoot, { recursive: true });
              await writeJsonAtomic(stateFile, { version: 1, identity, next: mergeTasks.length,
                head, tree, merges, ordinaryGitObjects: true });
              directComposition.preparedTargetRef = preparedTargetRef;
            }
          }
        }
      }
      const conflictWorktree = async ({ repository, identityHash }, provision) => {
        const gitAt = (cwd, args) => runGit(args, { cwd });
        const reason = `Agent Hub PreRelease conflict ${identityHash}`;
        await assertPlainIsolationPath(repository);
        if (provision && !await stat(repository).catch(error => {
          if (error.code === "ENOENT") return null;
          throw error;
        })) await git(["worktree", "add", "--detach", "--lock", "--reason", reason, repository, mergeBase]);
        const gitDir = await assertOwnedLinkedCheckout({ root: repository, primaryRoot: initial.root,
          commonDir: initial.commonDir, reason, gitAt });
        return { kind: RELEASE_WORKTREE_KIND, gitDir };
      };
      const composition = preparedPromotion ? await readPreparedComposition() : directComposition ?? await mergeSelectedResults({
        root: mergeRoot, sourceRoot: clone.releaseRoot, baseCommit: mergeBase, tasks: mergeTasks, identity,
        reuseContext: append || clone.shared ? null : { repositoryRoot: initial.root, primaryGitCommonDir: initial.commonDir,
          baseProvenance: provenance ?? null, historyAuthority: historyAuthority ?? null },
        readLegacyReuseBinding,
        readAcceptedPrefix: acceptedPrefix === undefined ? readAcceptedPrefix : () => acceptedPrefix,
        readAcceptedResolution,
        deliveredHead: append || rebuildSelection ? null : checkpoint?.preReleaseHead ?? null,
        deferEmptyPrefixDiscovery: Boolean(append || awaitOperationId && !checkpoint && !forwardPreparation
          && !preparationGuard && !nativeAwaitRecovery),
        gitAt: (cwd, args, options = {}) => runGit(args, { ...options, cwd, timeoutMs: null }),
        readJson, writeJson: writeJsonAtomic,
        provisionNativeObjects: input => clone.shared ? conflictWorktree(input, true) : preparationObjectStore().provision({ ...input,
          identityHash: taskGitIdentityHash({ repository: input.repository, identityHash: input.identityHash }) }),
        verifyNativeObjects: async input => {
          if (!clone.shared) return preparationObjectStore().assertConsumer({ ...input,
            identityHash: taskGitIdentityHash({ repository: input.repository, identityHash: input.identityHash }) });
          if (stableManifest(await conflictWorktree(input, false)) !== stableManifest(input.storage)) {
            throw new Error("Shared native merge worktree custody changed");
          }
        },
      }).then(async composition => {
        await verifyRetained((args, options) => runGit(["--no-replace-objects", ...args],
          { ...options, cwd: composition.root }), composition.head, composition.tree);
        return composition;
      }).catch(error => {
        // Only private native staging has changed at this boundary. Keep its
        // issued checkout for resolution without making a definite conflict
        // an unrecoverable unknown preparation receipt.
        if (error.code === "RELEASE_SELECTED_CONTENT_MISSING") {
          throw Object.assign(new TaskPreparationRejectedError(error.message, { cause: error }), {
            selectedContentMissing: { taskId: error.taskId, resultCommit: error.resultCommit,
              candidateCommit: error.candidateCommit, missingPaths: error.missingPaths },
          });
        }
        if (preparationGuard && error.code === "RELEASE_NATIVE_MERGE_CONFLICT") {
          throw Object.assign(new TaskPreparationRejectedError(error.message, { cause: error }),
            { conflictRoot: error.conflictRoot, conflicts: error.conflicts });
        }
        throw error;
      });
      if (commonGitAppend) {
        const git = composition.root
          ? (args, options) => runGit(["--no-replace-objects", ...args], { ...options, cwd: composition.root })
          : historyGit;
        await verifyCommonRetained(git, composition.head, composition.tree);
      }
      // The next ordinary append needs the same conservative index after a
      // full shared Accept. A recovery keeps the original sealed bytes.
      if (clone.shared && !append && !sealedManifest && commitPrepared && awaitOperationId && appendTaskId) {
        releasePaths = await measureTaskOperation("native:await-retained-index", async () =>
          [...await retainedReleasePathIndex(historyGit, baseCommit, tasks, composition.head)].sort());
      }
      // Exact approved tree follows the verified native ordered merge history.
      // Legacy per-file owned-union projection is not a native authority.
      if (preparationGuard && (composition.tree !== preparationGuard.approvedTree
          || baseCommit !== preparationGuard.approvedBaseCommit)) {
        throw new TaskPreparationRejectedError("Full selected/joint preparation tree differs from the reviewed tree");
      }
      let cutover;
      if (preparedPromotion && checkpoint) {
        if (!/^[a-f0-9]{64}$/u.test(checkpoint.manifestHash ?? "")) throw interruptedAwaitRefusal("previous manifest digest is invalid");
        const previous = path.join(clone.evidenceRoot, `${checkpoint.manifestHash}.json`);
        if (!samePath(checkpoint.manifestFile, previous)) throw interruptedAwaitRefusal("previous manifest path changed");
        await assertPlainIsolationPath(clone.evidenceRoot);
        const bytes = await awaitEvidenceBytes(previous), manifest = JSON.parse(bytes);
        if (sha256(bytes) !== checkpoint.manifestHash || manifest.compositionPolicy !== NATIVE_RELEASE_POLICY) {
          throw interruptedAwaitRefusal("previous native manifest changed");
        }
        cutover = manifest.cutover ?? null;
      } else {
        cutover = prefix ? prefix.manifest.cutover : archive?.cutover ?? await this.#nativeCutover(clone, checkpoint);
      }
      const acceptedResolutions = composition.merges.flatMap(step => {
        const accepted = step.resolution?.binding?.acceptedResolution;
        return accepted ? [accepted] : [];
      });
      const manifest = {
        schemaVersion: 2, compositionPolicy: NATIVE_RELEASE_POLICY,
        ...(acceptedResolutions.length ? { acceptedResolutionSource } : {}),
        ...(workspaceId ? { workspaceId: String(workspaceId) } : {}),
        ...(preflightRequestId ? { preflightRequestId: String(preflightRequestId) } : {}),
        ...(preparationGuard ? { preparationIdentity: {
          argumentsHash: preparationGuard.argumentsHash, sourceCommit: preparationGuard.sourceCommit,
          sourceTree: preparationGuard.sourceTree, sourceClosureHash: preparationGuard.sourceClosureHash,
          publicationHash: preparationGuard.publicationHash, approvedTree: preparationGuard.approvedTree,
          previousCheckpointHash: preparationGuard.checkpointHash,
        } } : {}),
        planRevision: revision, primaryRoot: initial.root, primaryGitCommonDir: initial.commonDir,
        releaseRoot: clone.releaseRoot, releaseGitCommonDir: clone.releaseGitCommonDir,
        baseCommit, ...(provenance ? { baseProvenance: provenance } : {}),
        tasks, merges: composition.merges,
        ...(rebuild?.binding ? { reviewedRebuild: rebuild.binding } : {}),
        ...(releasePaths ? { retainedReleasePaths: releasePaths } : {}),
        ...(commonGitAppend ? { commonGitAppend } : awaitAppend ? { awaitAppend } : {}),
        ...(cutover ? { cutover } : {}),
      };
      const manifestText = stableManifest(manifest);
      const manifestHash = sha256(manifestText);
      const manifestFile = path.join(clone.evidenceRoot, `${manifestHash}.json`);
      let journal = preparedPromotion?.journal ?? await readJson(journalFile);
      if (preparedPromotion && journal.manifestHash !== manifestHash) {
        throw interruptedAwaitRefusal("original prepared manifest, publication or selected set differs");
      }
      const nextCheckpoint = {
        schemaVersion: 2, phase: "prepared", compositionPolicy: NATIVE_RELEASE_POLICY,
        planRevision: revision, manifestHash, manifestFile, baseCommit,
        ...(provenance ? { baseProvenance: provenance } : {}), preReleaseHead: composition.head,
        ...(canWitness || preparedPromotion?.journal.authorityHash ? { acceptOperationId: awaitOperationId } : {}),
        ...(preflightRequestId ? { preflightRequestId: String(preflightRequestId) } : {}),
        ...(preparationGuard ? { preparationIdentity: manifest.preparationIdentity } : {}),
      };
      let interruptedJournalHash = interrupted?.journalHash;
      const readPromotion = async () => {
        const current = await this.#readInterruptedAwait(layout, initial, original, interruptedJournalHash);
        await assertPlainIsolationPath(clone.evidenceRoot);
        const existingManifest = await awaitEvidenceBytes(manifestFile, { optional: true });
        if ((existingManifest && !existingManifest.equals(Buffer.from(manifestText)))
            || (!current.oldCheckpoint && (!existingManifest
              || !current.checkpointBytes?.equals(Buffer.from(stableManifest(nextCheckpoint)))))) {
          throw interruptedAwaitRefusal("promoted checkpoint or manifest differs");
        }
        await promotionLease.assertOwned();
        await assertPreparationProcessOwned();
        return current;
      };
      const verifyPromotedCheckout = async () => {
        const current = await readPromotion();
        if (current.oldCheckpoint || current.branch !== composition.head || current.checkout !== branchRef) {
          throw interruptedAwaitRefusal("original still requires promotion admission");
        }
      };
      if (archive && journal?.phase === "published-notes-archived") journal = null;
      if (journal && journal.phase !== "completed" && journal.phase !== "rolled_back"
          && journal.manifestHash !== manifestHash) {
        throw Object.assign(new Error("A different native preparation remains unresolved"), { code: "AWAIT_PREPARATION_UNKNOWN" });
      }
      const validate = async ({ final = false } = {}) => measureTaskOperation("native:promotion-authority", async () => {
        if (typeof validateBeforeCommit === "function") {
          await validateBeforeCommit({ final, ...(ordinaryAwait && canWitness ? { deferGitBaseValidation: true } : {}) });
        }
        await validatePreparationMain();
        await verifyReviewedHistoryBase();
        await reviewedIntegrate?.verify();
        for (const recheck of rebuild?.rechecks ?? []) await recheck();
        for (const recheck of retainedRechecks) await recheck();
        for (const accepted of acceptedResolutions) {
          if (stableManifest(await readAcceptedResolution?.(accepted)) !== stableManifest(accepted)) {
            throw interruptedAwaitRefusal("historical PreRelease resolution changed before Accept");
          }
        }
        for (const recheck of retainedMigrationChecks) await recheck();
        if (reviewedAwaitContinuation) {
          await promotionLease.assertOwned();
          await assertPreparationProcessOwned();
          if (assertLegacyMetadataCurrent) await assertLegacyMetadataCurrent();
          return;
        }
        if (prefix) {
          await promotionLease.assertOwned();
          await assertPreparationProcessOwned();
          const expected = final ? sha256(stableManifest(nextCheckpoint)) : prefix.checkpointHash;
          const liveCheckpoint = await awaitEvidenceBytes(clone.checkpointFile, { optional: true });
          if (!liveCheckpoint || sha256(liveCheckpoint) !== expected) {
            throw Object.assign(new Error("Confirmed PreRelease checkpoint changed during append"),
              { code: "AWAIT_PREPARATION_UNKNOWN" });
          }
          if (assertLegacyMetadataCurrent) await assertLegacyMetadataCurrent();
          if (needsHistoryAuthority && !reviewedHistoryBase) {
            const currentAuthority = await this.#nativeHistoryAuthority({ ...historyRequest, expectedPublishedRevision: published });
            if (taskGitIdentityHash(currentAuthority) !== taskGitIdentityHash(historyAuthority)) {
              throw new Error("Native Task history authority changed during release preparation");
            }
          }
          return;
        }
        const current = await primarySnapshot(initial.root, primaryOptions);
        assertPrimarySnapshot(current, "native release promotion");
        if (current.mainCommit !== ((localSource ?? nativeSource)?.agreedMainCommit ?? baseCommit) || current.headCommit !== initial.headCommit
            || current.branchRef !== initial.branchRef || !samePath(current.commonDir, initial.commonDir)
            || (!ordinaryAwait && (current.dirty.indexFingerprint !== initial.dirty.indexFingerprint
              || current.dirty.fingerprint !== initial.dirty.fingerprint))) {
          throw new Error("Registered primary changed during native release preparation");
        }
        if (!localSource && (provenance?.approvedLocalMainCommit || provenance?.approvedOriginMainCommit)) {
          const remote = await git(["ls-remote", "origin", "refs/heads/main"]);
          if (current.mainCommit !== provenance.approvedLocalMainCommit
              || remote.split(/\s/u)[0] !== provenance.approvedOriginMainCommit) {
            throw new Error("reviewed main authority changed during native PreRelease preparation");
          }
        }
        if (assertLegacyMetadataCurrent) await assertLegacyMetadataCurrent();
        if (verifiedLocalSource) await assertLocalSourceCurrent();
        if (nativeAwaitRecovery) {
          const remote = await git(["ls-remote", "origin", "refs/heads/main"]);
          if (remote.split(/\s/u)[0] !== nativeAwaitRecovery.originMainCommit) {
            throw Object.assign(new Error("Original Accept origin pin changed"), { code: "AWAIT_PREPARATION_UNKNOWN" });
          }
        }
        if (verifiedLocalSource) {
          if (await durablePublishedRevision(this.#environment, current.root) !== published) {
            throw new Error("Publication authority changed during native release preparation");
          }
        } else if (!reviewedHistoryBase) {
          const currentAuthority = await this.#nativeHistoryAuthority({ ...historyRequest, primary: current,
            expectedPublishedRevision: published });
          if (taskGitIdentityHash(currentAuthority) !== taskGitIdentityHash(historyAuthority)) {
            throw new Error("Native Task history authority changed during release preparation");
          }
        }
      });
      const checkoutTrees = new Map([[composition.head, composition.tree]]);
      const requireCheckout = async (head, attached = false) => {
        if (!checkoutTrees.has(head)) {
          checkoutTrees.set(head, await git(["--no-replace-objects", "rev-parse", `${head}^{tree}`]));
        }
        const indexTree = await git(["write-tree"]);
        const status = String(await git(["--no-optional-locks", "status", "--porcelain=v2", "--branch",
          "--no-ahead-behind", "-z", "--untracked-files=all", "--ignore-submodules=none"],
        { rawOutput: true })).split("\0").filter(Boolean);
        if (!status.includes("# branch.oid " + head) || status.some(row => !row.startsWith("# branch."))
            || (attached && !status.includes("# branch.head " + RELEASE_BRANCH)) || indexTree !== checkoutTrees.get(head)) {
          throw Object.assign(new Error("Native release checkout changed; foreign bytes retained"), { code: "AWAIT_PREPARATION_UNKNOWN" });
        }
      };
      const reused = !preparedPromotion && checkpoint?.manifestHash === manifestHash
        && checkpoint?.preReleaseHead === composition.head;
      const newOrdinaryPromotion = canWitness && !reused
        && (!journal || ["completed", "rolled_back"].includes(journal.phase));
      // A fetch only imports objects. Check the live inputs after it, just
      // before creating the new journal and changing the checkout.
      if (!newOrdinaryPromotion) await validate();
      if (samePromotedOriginal) {
        // Guard-only recovery may settle the promoted candidate but has no Git promotion permit.
        await verifyPromotedCheckout();
      } else if (reused) {
        if (await git(["rev-parse", `${branchRef}^{commit}`]) !== composition.head) throw new Error("Native candidate ref changed");
        await requireCheckout(composition.head);
      } else {
        if (!preparedPromotion && !directComposition && !clone.shared && append?.before !== composition.head) {
          await git(["-c", "fetch.unpackLimit=1", "fetch", "--no-tags", composition.root, composition.head]);
        }
        if (!journal || ["completed", "rolled_back"].includes(journal.phase)) {
          const before = {
            head: await git(["rev-parse", "HEAD^{commit}"]),
            checkout: await gitMaybe(["symbolic-ref", "-q", "HEAD"], { cwd: clone.releaseRoot }),
            branch: await gitMaybe(["rev-parse", `${branchRef}^{commit}`], { cwd: clone.releaseRoot }),
            checkpoint,
            checkpointBytes: (await readFile(clone.checkpointFile).catch((error) => {
              if (error.code === "ENOENT") return null;
              throw error;
            }))?.toString("base64") ?? null,
          };
          if (append && before.branch !== append.before) throw new Error("PreRelease changed during Accept append");
          await requireCheckout(before.head);
          if (newOrdinaryPromotion) await validate();
          if (canWitness) {
            // The original can read its sealed manifest even if interrupted
            // before the ref and checkpoint write.
            await mkdir(clone.evidenceRoot, { recursive: true });
            if (!await fileExists(manifestFile)) await writeFile(manifestFile, manifestText, { flag: "wx", encoding: "utf8" });
            else if (sha256(await awaitEvidenceBytes(manifestFile)) !== manifestHash) throw new Error("Native manifest changed");
          }
          journal = { version: 1, policy: NATIVE_RELEASE_POLICY, phase: "prepared",
            manifestHash, target: composition.head, targetTree: composition.tree, before,
            ...(commonGitAppend ? { commonGitAppend } : awaitAppend ? { awaitAppend } : {}),
            ...(rebuild?.binding ? { reviewedRebuild: rebuild.binding } : {}),
            ...(canWitness ? { authorityHash: proofAuthority } : {}),
            ...(preflightRequestId || awaitOperationId
              ? { requestId: String(preflightRequestId ?? awaitOperationId) } : {}),
            ...(archive ? { requestId: nativeAwaitRecovery.operationId, publishedNotesArchive: archive.descriptor,
              ...(nativeAwaitRecovery.predecessor ? { awaitSuccessor: Object.fromEntries(
                ["operationId", "taskId", "workspaceId", "argumentsHash", "resultCommit", "originMainCommit", "taskRevision"]
                  .map(key => [key, nativeAwaitRecovery[key]])) } : {}) } : {}) };
          await writeJsonAtomic(journalFile, journal);
        }
        if (journal.version !== 1 || journal.policy !== NATIVE_RELEASE_POLICY
            || journal.manifestHash !== manifestHash || journal.target !== composition.head
            || journal.targetTree !== composition.tree) throw new Error("Native preparation journal identity changed");
        const branch = await gitMaybe(["rev-parse", `${branchRef}^{commit}`], { cwd: clone.releaseRoot });
        const head = await git(["rev-parse", "HEAD^{commit}"]);
        if (![journal.before.branch, composition.head].includes(branch)
            || ![journal.before.head, composition.head].includes(head)) {
          throw Object.assign(new Error("Native preparation ref state is unknown"), { code: "AWAIT_PREPARATION_UNKNOWN" });
        }
        await requireCheckout(head);
        if (!newOrdinaryPromotion) await validate();
        let promotionPhase = "checkout";
        try {
        // Git owns physical checkout and EOL. No reset, clean, force checkout,
        // per-file serializer or hard-link publication enters the ordinary path.
        if (head !== composition.head) await git(["checkout", "--detach", "--no-overwrite-ignore", composition.head]);
        await requireCheckout(composition.head);
        promotionPhase = "post-checkout authority";
        await validate();
        const current = preparedPromotion ? await readPromotion() : null;
        promotionPhase = "ref promotion";
        if (current) {
          if (typeof admitAwaitPromotion !== "function") throw interruptedAwaitRefusal("promotion admission is unavailable");
          const permit = await admitAwaitPromotion();
          if (permit.manifestHash !== manifestHash || permit.head !== composition.head || permit.tree !== composition.tree) {
            throw interruptedAwaitRefusal("promotion permit does not match the verified target");
          }
          await promotionLease.assertOwned();
          await assertPreparationProcessOwned();
          if (current.journal.requestId == null) {
            journal = { ...current.journal, requestId: awaitOperationId };
            await writeJsonAtomic(journalFile, journal);
            interruptedJournalHash = sha256(stableManifest(journal));
          }
        }
        if ((current ? current.branch : branch) !== composition.head) {
          await git(["update-ref", branchRef, composition.head, journal.before.branch || "0".repeat(40)]);
        }
        if (preparedPromotion) await readPromotion();
        if (current?.checkout !== branchRef
            && !(head === composition.head && journal.before.checkout === branchRef)) await git(["symbolic-ref", "HEAD", branchRef]);
        await requireCheckout(composition.head);
        promotionPhase = "checkpoint persistence";
        await mkdir(clone.evidenceRoot, { recursive: true });
        if (!await fileExists(manifestFile)) await writeFile(manifestFile, manifestText, { flag: "wx", encoding: "utf8" });
        else if (sha256(await readFile(manifestFile)) !== manifestHash) throw new Error("Native manifest changed");
        if (!current || current.oldCheckpoint) await writeJsonAtomic(clone.checkpointFile, nextCheckpoint);
        } catch (error) {
          if (preparedPromotion) throw error;
          // A refused checkout is a known no-effect only after both native
          // identities and the complete index/worktree prove the old state.
          // A partial checkout or moved ref stays on the original journal.
          try {
            const actualBranch = await gitMaybe(["rev-parse", `${branchRef}^{commit}`], { cwd: clone.releaseRoot });
            if (actualBranch !== journal.before.branch) throw new Error("Candidate ref moved");
            await requireCheckout(journal.before.head);
            if (journal.before.checkout) await git(["symbolic-ref", "HEAD", journal.before.checkout]);
            journal.phase = "rolled_back";
            await writeJsonAtomic(journalFile, journal);
          } catch (readbackError) {
            throw awaitPromotionFailure(promotionPhase, error, readbackError);
          }
          throw error;
        }
      }
      const result = {
        repositoryRoot: initial.root, releaseRoot: clone.releaseRoot, branch: RELEASE_BRANCH,
        baseCommit, preReleaseHead: composition.head, tree: composition.tree,
        advisoryBaselineCommit: reused ? composition.head : journal.before.branch ?? provenance?.publishedBaseCommit ?? published,
        manifestHash, manifestFile, planRevision: revision, manifest, frozenTasks: tasks,
        mergedTaskIds: tasks.map((task) => task.taskId), reused,
        independentGitCommonDir: !samePath(clone.releaseGitCommonDir, initial.commonDir),
        ...(canWitness || preparedPromotion?.journal.authorityHash ? { nativeAwaitProof: {
          version: 1, operationId: awaitOperationId, workspaceId, repositoryRoot: initial.root, planRevision: revision,
          manifestHash, head: composition.head, tree: composition.tree,
          authorityHash: proofAuthority,
        } } : {}),
        releaseGitCommonDir: clone.releaseGitCommonDir, primaryGitCommonDir: initial.commonDir,
        primaryPreserved: true, legacyLinkedHolders: initial.legacyLinkedHolders,
        ...((preparedPromotion || nativeAwaitRecovery || localSource || reviewedHistoryBase
            || reviewedRebuildMain || retainedRechecks.length || retainedMigrationChecks.length || acceptedResolutions.length) ? {
          verifyNativeAwaitAuthority: async () => {
            await validate({ final: Boolean(acceptedResolutions.length || reviewedRebuildMain
              || prefix && (reviewedHistoryBase || retainedRechecks.length || retainedMigrationChecks.length)) });
            if (preparedPromotion) await verifyPromotedCheckout();
          },
        } : {}),
      };
      const finalInputsChecked = canWitness && typeof validateBeforeCommit === "function";
      try {
        await validate({ final: finalInputsChecked });
        await requireCheckout(composition.head, Boolean(prefix));
        if (preparedPromotion) await verifyPromotedCheckout();
        // Forward completion must not outlive unfinished native bookkeeping.
        // The same in-memory rollback boundary and lease remain live; on an
        // interrupted forward SQL write the exact candidate is adopted later.
        if (forwardPreparation && journal?.manifestHash === manifestHash) {
          journal.phase = "completed";
          await writeJsonAtomic(journalFile, journal);
        }
        if (commitPrepared) await commitPrepared(result, { finalInputsChecked });
      } catch (error) {
        if (AWAIT_UNKNOWN_OUTCOME_CODES.has(error?.code) || reused || preparedPromotion) throw error;
        try {
          await requireCheckout(composition.head);
          if (await git(["rev-parse", `${branchRef}^{commit}`]) !== composition.head) throw new Error("Native rollback ref changed");
          await git(["checkout", "--detach", "--no-overwrite-ignore", journal.before.head]);
          await requireCheckout(journal.before.head);
          if (journal.before.branch) await git(["update-ref", branchRef, journal.before.branch, composition.head]);
          else await git(["update-ref", "-d", branchRef, composition.head]);
          if (journal.before.checkout) await git(["symbolic-ref", "HEAD", journal.before.checkout]);
          if (journal.before.checkpointBytes) {
            await writeFile(clone.checkpointFile, Buffer.from(journal.before.checkpointBytes, "base64"));
          } else if (journal.before.checkpoint) {
            // Reader for the first native journal revision; no inferred bytes.
            await writeJsonAtomic(clone.checkpointFile, journal.before.checkpoint);
          } else await rm(clone.checkpointFile, { force: true });
          journal.phase = "rolled_back";
          await writeJsonAtomic(journalFile, journal);
        } catch (rollbackError) {
          throw awaitPromotionFailure("terminal authority or Task commit", error, rollbackError);
        }
        throw error;
      }
      if (journal?.manifestHash === manifestHash) {
        journal.phase = "completed";
        try { await writeJsonAtomic(journalFile, journal); }
        catch (error) {
          throw Object.assign(new Error("Native terminal journal persistence is unknown"),
            { code: "AWAIT_PREPARATION_UNKNOWN", cause: error });
        }
      }
      if (!reused && composition.preparedTargetRef) {
        // The completed journal and PreRelease branch now own reachability.
        // Cleanup cannot change the outcome of an already committed Accept.
        try { await git(["update-ref", "-d", composition.preparedTargetRef, composition.head]); }
        catch { recordTaskOperationTiming("native:prepared-ref-cleanup", { outcome: "retained" }); }
      }
      return result;
    });
  }

  async initialNativeTestCandidate(projectRoot) {
    const primary = await primarySnapshot(projectRoot);
    const layout = await this.#layout(primary.root);
    const bytes = await readFile(layout.checkpointFile).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (bytes === null) return { checkpointSha256: null, candidate: null };
    return { checkpointSha256: sha256(bytes), candidate: await this.frozenCandidate(projectRoot) };
  }

  async frozenCandidate(projectRoot, { changelogContent = undefined, allowAbsent = false } = {}) {
    return this.#readFrozenCandidate(projectRoot, { changelogContent, allowAbsent });
  }

  async #readFrozenCandidate(projectRoot, {
    changelogContent = undefined, allowAbsent = false, verifySharedContents = true, detachedRetirementDigest = null,
  } = {}) {
    const authority = this.#readPreparationAuthority(canonicalPath(projectRoot));
    if (authority && !preparationGitIsolationActive()) return withPreparationGitIsolation(authority.isolation.dataDir,
      () => this.#readFrozenCandidate(projectRoot, { changelogContent, allowAbsent, verifySharedContents, detachedRetirementDigest }));
    const primary = await primarySnapshot(projectRoot, { includeDirty: false });
    const layout = await this.#layout(primary.root);
    const checkpoint = await readJson(layout.checkpointFile);
    if (allowAbsent && checkpoint === null) return null;
    if (!checkpoint?.planRevision || !checkpoint?.manifestHash
        || !checkpoint?.baseCommit || !checkpoint?.preReleaseHead) {
      throw new Error(`release checkpoint is incomplete: ${layout.checkpointFile}`);
    }
    const manifestFile = path.join(layout.evidenceRoot, `${checkpoint.manifestHash}.json`);
    if (checkpoint.manifestFile && !samePath(checkpoint.manifestFile, manifestFile)) {
      throw new Error("release checkpoint manifest path does not match its digest");
    }
    const manifestBytes = await readFile(manifestFile);
    if (sha256(manifestBytes) !== checkpoint.manifestHash) {
      throw new Error("release checkpoint manifest digest changed");
    }
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    const manifestBaseProvenance = normalizedBaseProvenance(manifest.baseProvenance, manifest.baseCommit);
    const checkpointBaseProvenance = normalizedBaseProvenance(checkpoint.baseProvenance, checkpoint.baseCommit);
    if (stableManifest(manifestBaseProvenance) !== stableManifest(checkpointBaseProvenance)) {
      throw new Error("release checkpoint reviewed-main provenance disagrees with its immutable manifest");
    }
    const marker = await this.#assertManagedReleaseCheckout(layout);
    if (authority || this.#isolationContext) await this.#assertIsolationClone({ ...layout, ...marker },
      authority?.isolation ?? this.#isolationContext);
    for (const operation of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer", "index.lock"]) {
      const pending = await lstat(path.join(marker.releaseGitDir, operation)).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (pending) {
        throw new Error(`release checkpoint has an unfinished Git operation: ${operation}`);
      }
    }
    const retirement = layout.shared
      ? await readReleaseWorktreeRecord(path.join(layout.legacyRoot, "dev-activation.json")) : null;
    const liveLegacy = await gitMaybe(["rev-parse", "--verify", `${PRERELEASE_REF}^{commit}`], { cwd: marker.releaseRoot });
    const retirementMatches = retirement?.plan && migrationDigest(retirement.plan) === retirement.digest
      && samePath(retirement.plan.projectRoot, primary.root) && retirement.plan.legacyCommit === checkpoint.preReleaseHead
      && retirement.plan.archiveRef === `refs/agent-hub/legacy-prerelease/${checkpoint.preReleaseHead}`;
    const archived = !liveLegacy && retirementMatches;
    const resumingRetirement = liveLegacy === checkpoint.preReleaseHead && retirementMatches
      && detachedRetirementDigest === retirement.digest;
    const [branchHead, mainHead] = await Promise.all([
      runGit(["rev-parse", `${archived ? retirement.plan.archiveRef : PRERELEASE_REF}^{commit}`], { cwd: marker.releaseRoot }),
      runGit(["rev-parse", "refs/heads/main^{commit}"], { cwd: marker.releaseRoot }),
    ]);
    if (branchHead !== String(checkpoint.preReleaseHead)) {
      throw new Error("release checkpoint PreRelease branch no longer matches its prepared head");
    }
    const checkpointPhase = String(checkpoint.phase ?? "");
    const expectedCheckout = checkpointPhase === "prepared"
      ? RELEASE_BRANCH
      : checkpointPhase === "frozen" ? "main" : null;
    if (!expectedCheckout) {
      throw new Error(`release checkpoint phase is not readable as a candidate: ${checkpointPhase || "missing"}`);
    }
    if (checkpointPhase === "frozen" && mainHead !== String(checkpoint.preReleaseHead)) {
      throw new Error("frozen release checkpoint main branch no longer matches its prepared head");
    }
    const primaryFailure = primaryInvariantFailure(primary, "preflight frozen candidate readback");
    if (primaryFailure) throw new Error(primaryFailure);
    const [releaseBranch, releaseHead, releaseTree, releaseDirty] = await Promise.all([
      gitMaybe(["symbolic-ref", "--short", "HEAD"], { cwd: marker.releaseRoot }),
      runGit(["rev-parse", "HEAD^{commit}"], { cwd: marker.releaseRoot }),
      runGit(["rev-parse", "HEAD^{tree}"], { cwd: marker.releaseRoot }),
      runGit(["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: marker.releaseRoot, rawOutput: true })
        .then(bytes => Buffer.from(bytes).toString("utf8")),
    ]);
    let authorizedNotes = false;
    if (checkpointPhase === "prepared" && releaseDirty && changelogContent != null
        && releaseDirty.split("\0").filter(Boolean).every(line => line.slice(3) === "CHANGELOG.md")) {
      const file = path.join(marker.releaseRoot, "CHANGELOG.md");
      const info = await lstat(file).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      authorizedNotes = Boolean(info?.isFile() && !info.isSymbolicLink()
        && (await readFile(file)).equals(Buffer.from(changelogContent)));
    }
    const pendingMetadata = [];
    if (releaseBranch !== (archived || resumingRetirement ? null : expectedCheckout) || releaseHead !== branchHead
        || (releaseDirty && !authorizedNotes && !pendingMetadata.length)) {
      throw new Error(`release checkpoint clone is not an exact clean ${expectedCheckout} checkout for phase ${checkpointPhase}`);
    }
    if (manifest.schemaVersion !== 2
        || manifest.planRevision !== checkpoint.planRevision
        || manifest.baseCommit !== checkpoint.baseCommit
        || !samePath(manifest.primaryRoot, primary.root)
        || !samePath(manifest.releaseRoot, marker.releaseRoot)
        || !samePath(manifest.primaryGitCommonDir, primary.commonDir)
        || !samePath(manifest.releaseGitCommonDir, marker.releaseGitCommonDir)) {
      throw new Error("release checkpoint manifest identity does not match the managed repository");
    }
    const checkpointRequestId = String(checkpoint.preflightRequestId ?? "");
    const manifestRequestId = String(manifest.preflightRequestId ?? "");
    if (checkpointRequestId && !manifestRequestId) {
      throw new Error("release checkpoint request identity is missing from the immutable manifest");
    }
    if (checkpointRequestId && manifestRequestId && checkpointRequestId !== manifestRequestId) {
      throw new Error("release checkpoint request identity disagrees with the immutable manifest");
    }
    const checkpointWorkspaceId = String(checkpoint.workspaceId ?? "");
    const manifestWorkspaceId = String(manifest.workspaceId ?? "");
    if (checkpointWorkspaceId && manifestWorkspaceId && checkpointWorkspaceId !== manifestWorkspaceId) {
      throw new Error("release checkpoint Workspace identity disagrees with the immutable manifest");
    }
    const manifestTasks = normalizedFrozenTasks(manifest.tasks ?? []);
    if (verifySharedContents && (manifest.worktreeMigration || manifest.commonGitAppend
        || manifest.acceptedResolutionSource || manifest.reviewedRebuild)) {
      const git = (args, options) => runGit(["--no-replace-objects", ...args], { ...options, cwd: layout.releaseRoot });
      await assertSharedPreparedResults({ git,
        manifest, tasks: manifestTasks, head: releaseHead, tree: releaseTree,
        readEvidence: hash => readSharedReleaseEvidence(layout.evidenceRoot, hash),
        readOutcome: this.#readAcceptedAwaitOutcome,
        readReviewedAppend: this.#reviewedAppendReader({ git, projectRoot: primary.root, layout }) });
    }
    if (manifestBaseProvenance?.historicalChangelog) {
      await assertHistoricalChangelog({ provenance: manifestBaseProvenance, tasks: manifestTasks,
        repositoryRoot: primary.root, originalAuthority: this.#historicalChangelogOriginal(manifestBaseProvenance),
        runtimeRoot: defaultRuntimeRoot({ environment: this.#environment }),
        git: (args, options = {}) => runGit(args, { ...options, cwd: primary.root }),
      });
    }
    const selectedTasks = manifestTasks.filter((task) => task.selectedCompositionRequired);
    if (manifest.compositionPolicy !== NATIVE_RELEASE_POLICY
        && (String(manifest.projectionPolicy ?? "").includes("mandatory-selected-v1") !== Boolean(selectedTasks.length)
          || selectedTasks.some((task) => !checkpoint.netProjectedTaskIds?.includes(task.taskId)))) {
      throw new Error("release checkpoint mandatory selected proof identity is incomplete");
    }
    return {
      repositoryRoot: primary.root,
      releaseRoot: layout.releaseRoot,
      checkpointFile: layout.checkpointFile,
      checkpointPhase,
      ...(pendingMetadata.length ? { pendingMetadata } : {}),
      planRevision: String(checkpoint.planRevision),
      manifestHash: String(checkpoint.manifestHash),
      manifestFile,
      manifest: {
        manifestHash: String(checkpoint.manifestHash),
        schemaVersion: manifest.schemaVersion,
        workspaceId: manifest.workspaceId ?? null,
        preflightRequestId: manifest.preflightRequestId ?? null,
        planRevision: String(manifest.planRevision ?? ""),
        primaryRoot: manifest.primaryRoot,
        releaseRoot: manifest.releaseRoot,
        baseCommit: String(manifest.baseCommit ?? ""),
        ...(manifestBaseProvenance ? { baseProvenance: manifestBaseProvenance } : {}),
        ...(manifest.compositionPolicy ? { compositionPolicy: manifest.compositionPolicy } : {}),
        ...(manifest.merges ? { merges: manifest.merges } : {}),
        ...(manifest.awaitAppend ? { awaitAppend: { ...manifest.awaitAppend } } : {}),
        ...(manifest.commonGitAppend ? { commonGitAppend: manifest.commonGitAppend } : {}),
        ...(manifest.cutover ? { cutover: manifest.cutover } : {}),
        ...(manifest.preparedCandidate ? { preparedCandidate: manifest.preparedCandidate } : {}),
        ...(manifest.publication ? { publication: structuredClone(manifest.publication) } : {}),
        tasks: manifestTasks.map((task) => ({
          taskId: task.taskId,
          taskRevision: task.taskRevision,
          ...(task.resultReleaseRevision != null
            ? { resultReleaseRevision: task.resultReleaseRevision }
            : {}),
          ...(task.baseCommit ? { baseCommit: task.baseCommit } : {}),
          resultCommit: task.resultCommit,
          ...(task.integrations.length ? { integrations: task.integrations.map(integration => ({ ...integration })) } : {}),
          ...(task.squashTransfer ? { squashTransfer: task.squashTransfer } : {}),
          ...selectedCompositionFields(task),
        })),
        taskIds: manifestTasks.map((task) => task.taskId).sort(),
      },
      preflightRequestId: manifestRequestId,
      baseCommit: String(checkpoint.baseCommit),
      preReleaseHead: String(checkpoint.preReleaseHead),
      tree: releaseTree,
    };
  }

  async reconcile({ projectRoots = [] } = {}) {
    const entries = await readdir(this.releaseRepositoriesRoot, { withFileTypes: true }).catch((error) => {
      if (error?.code === "ENOENT") return [];
      throw error;
    });
    const checkpoints = [];
    const repositories = [];
    for (const entry of entries.filter((item) => item.isDirectory())) {
      const checkpointFile = path.join(this.releaseRepositoriesRoot, entry.name, "checkpoint.json");
      try {
      const checkpoint = await readJson(checkpointFile);
      const manifest = checkpoint?.manifestFile ? await readJson(checkpoint.manifestFile) : null;
      if (manifest?.primaryRoot) checkpoints.push({
        repositoryKey: entry.name, checkpointFile, checkpoint, manifest,
      });
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        const diagnostic = { source: "checkpoint", repositoryKey: entry.name,
          status: "manual_required", reason: error.message, code: "INVALID_HISTORICAL_JSON" };
        repositories.push(diagnostic);
        console.warn("Historical release entry unavailable", diagnostic);
      }
    }

    const auditedRoots = [];
    const attemptedRegisteredRoots = [];
    const registeredRoots = projectRoots.map((item) => ({
      workspaceId: typeof item === "object" ? String(item?.workspaceId ?? "").trim() || null : null,
      registrationSource: typeof item === "object"
        ? String(item?.registrationSource ?? "").trim() || null
        : null,
      projectRoot: String(typeof item === "object" ? item?.projectRoot ?? "" : item ?? "").trim(),
    })).filter((item) => item.projectRoot);
    for (const registeredRoot of registeredRoots) {
      const requestedRoot = registeredRoot.projectRoot;
      if (attemptedRegisteredRoots.some((item) => samePath(item, requestedRoot))) continue;
      attemptedRegisteredRoots.push(requestedRoot);
      try {
        const snapshot = await primarySnapshot(requestedRoot);
        if (auditedRoots.some((item) => samePath(item, snapshot.root))) continue;
        auditedRoots.push(snapshot.root);
        const layout = await this.#layout(snapshot.root);
        let checkpoint = checkpoints.find((item) => samePath(item.manifest.primaryRoot, snapshot.root)) ?? null;
        if (layout.shared || this.#readPreparationAuthority(snapshot.root)) {
          const selected = await readJson(layout.checkpointFile);
          const selectedManifest = selected?.manifestFile ? await readJson(selected.manifestFile) : null;
          checkpoint = selectedManifest ? { repositoryKey: layout.repositoryKey, checkpointFile: layout.checkpointFile,
            checkpoint: selected, manifest: selectedManifest } : null;
        }
        const failure = primaryInvariantFailure(snapshot, "startup reconciliation");
        const legacyFailure = snapshot.legacyLinkedHolders.some(holder => !layout.shared || !samePath(holder.path, layout.releaseRoot))
          ? `legacy linked release holder detected for registered primary Workspace (${snapshot.root})`
          : null;
        if (failure || legacyFailure) {
          repositories.push({
            source: "registered_workspace",
            workspaceId: registeredRoot.workspaceId,
            registrationSource: registeredRoot.registrationSource,
            repositoryKey: layout.repositoryKey,
            status: "manual_required",
            reason: failure ?? legacyFailure,
            primary: publicPrimaryEvidence(snapshot),
            releaseRoot: layout.releaseRoot,
            checkpointPresent: checkpoint != null,
          });
          continue;
        }
        const releaseRootExists = await lstat(layout.releaseRoot).then(() => true).catch((error) => {
          if (error?.code === "ENOENT") return false;
          throw error;
        });
        if (releaseRootExists && !checkpoint) {
          repositories.push({
            source: "registered_workspace",
            workspaceId: registeredRoot.workspaceId,
            registrationSource: registeredRoot.registrationSource,
            repositoryKey: layout.repositoryKey,
            status: "manual_required",
            reason: `orphan managed release repository exists without a valid checkpoint (${layout.releaseRoot})`,
            primary: publicPrimaryEvidence(snapshot),
            releaseRoot: layout.releaseRoot,
            checkpointPresent: false,
          });
          continue;
        }
        let releaseRoot = null;
        if (checkpoint) {
          if (checkpoint.repositoryKey !== layout.repositoryKey
            || !samePath(checkpoint.checkpointFile, layout.checkpointFile)
            || !samePath(checkpoint.manifest.releaseRoot, layout.releaseRoot)) {
            throw new Error(`release checkpoint does not match the expected managed layout (${layout.releaseRoot})`);
          }
          const marker = await this.#assertManagedReleaseCheckout(layout);
          if (!samePath(marker.primaryRoot, snapshot.root)
            || !samePath(marker.primaryGitCommonDir, snapshot.commonDir)) {
            throw new Error(`managed release clone ownership does not match the registered primary Workspace (${snapshot.root})`);
          }
          releaseRoot = marker.releaseRoot;
        }
        repositories.push({
          source: "registered_workspace",
          workspaceId: registeredRoot.workspaceId,
          registrationSource: registeredRoot.registrationSource,
          repositoryKey: layout.repositoryKey,
          status: "ready",
          primary: publicPrimaryEvidence(snapshot),
          releaseRoot,
          checkpointPresent: checkpoint != null,
        });
      } catch (error) {
        repositories.push({
          source: "registered_workspace",
          workspaceId: registeredRoot.workspaceId,
          registrationSource: registeredRoot.registrationSource,
          projectRoot: requestedRoot,
          repositoryKey: taskRepositoryKey(requestedRoot),
          status: "manual_required",
          reason: error.message,
          checkpointPresent: false,
        });
      }
    }

    for (const checkpoint of checkpoints) {
      if (this.#readPreparationAuthority(canonicalPath(checkpoint.manifest.primaryRoot))) continue;
      if (auditedRoots.some((item) => samePath(item, checkpoint.manifest.primaryRoot))) continue;
      try {
        const primary = await this.assertPrimaryInvariant(checkpoint.manifest.primaryRoot, {
          phase: "startup reconciliation",
        });
        const marker = await assertReleaseCloneForPublication({
          repositoryRoot: checkpoint.manifest.releaseRoot,
        });
        repositories.push({
          source: "checkpoint",
          repositoryKey: checkpoint.repositoryKey,
          status: "ready",
          primary,
          releaseRoot: marker.releaseRoot,
          checkpointPresent: true,
        });
      } catch (error) {
        repositories.push({
          source: "checkpoint",
          repositoryKey: checkpoint.repositoryKey,
          status: "manual_required",
          reason: error.message,
          checkpointPresent: true,
        });
      }
    }
    this.lastReconciliation = {
      checked: repositories.length,
      registeredWorkspaceRoots: attemptedRegisteredRoots.length,
      checkpointCount: checkpoints.length,
      repositories,
    };
    return this.lastReconciliation;
  }

  diagnostics() {
    return structuredClone(this.lastReconciliation);
  }
}
