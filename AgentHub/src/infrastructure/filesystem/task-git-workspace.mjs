import { assertTaskOperationExecuting, interruptibleTaskLease, taskOperationExecution } from "../process/task-operation-interruption-context.mjs";
import { assertPlainIsolationPath, ownedGitArguments, withPreparationGitIsolation } from "./preparation-git-isolation.mjs";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access, appendFile, chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, rename, rm, rmdir,
  stat, symlink, unlink, writeFile, realpath,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import process from "node:process";

import { normalizePublishedResolution } from "./selected-composition-proof.mjs";
import { verifyCleanupPreservation } from "./cleanup-preservation.mjs";
import { selectedCompositionFields, selectedCompositionIdentity, selectedCompositionRequiredError,
  normalizedSelectedAbsorption, selectedAbsorptionHandoff, nativeAbsorptionInputs } from "../../domain/task-selected-composition.mjs";
import { readSelectedCheckoutAuthority, verifySelectedCompositionFiles, verifySelectedCompositionRecord }
  from "./selected-composition-materializer.mjs";
import { canonicalPath } from "./config.mjs";
import { withPublicationLock } from "../process/publication-lock.mjs";
import { taskWorkingTreeDiff } from "./task-git-diff.mjs";
import * as legacySelectedV1 from "./legacy-selected-composition-materializer-v1.mjs";
import { projectTaskSource, taskSourceProjection } from "./task-source-projection.mjs";
import {
  devCommit, devResultEffects, devTree, removeDevResult, restoreDevResult, verifyDevIntegrationReceipt, verifyDevResult,
} from "./task-dev-result.mjs";
import { effectiveRebasedTaskBase, runManagedTaskRebase, taskRebaseRefPrefix } from "./managed-task-rebase.mjs";
import { mergeSelectedResults, prepareNativeGitObjects, assertNativeTaskHistories, assertNativePreparedComposition, assertNativeMergeGraph, assertNativeMergedResults, nativeMergeBaseFields, nativeIntegrationRecordFile, existingNativeMergeCapture, readRepeatedNativeTest } from "./native-release-merge.mjs";
import { completedAgreedMainSyncTarget, readConfirmedManualDelivery, synchronizePublishedDev } from "./published-dev-sync.mjs";
import { readManualTaskDelivery, readManualPublishedRepository } from "./manual-task-delivery.mjs";
import { sharedReleaseLayout } from "./release-worktree.mjs";
import { manualDeliveryReferenceSourceBinding } from "../../domain/task-checklist.mjs";
import { NativeMergeTransportRetention } from "./native-merge-transport-retention.mjs";
import { OwnedNativeObjectStore, nativeObjectStorageDescriptor } from "./owned-native-object-store.mjs";
import { MaintenanceOperationStore } from "../persistence/maintenance-operation-store.mjs";
import { nativeCaptureRetirementEvidence } from "../persistence/native-capture-retirement-evidence.mjs";
import { TaskGitArtifactRetention } from "./task-git-artifact-retention.mjs";
import { TechnicalArtifactDisposal } from "./technical-artifact-disposal.mjs";
import { readAutomaticNativeCapture } from "./native-automatic-disposal.mjs";
import { nativePhysicalIdentity } from "./native-capture-inventory.mjs";
import { assertDisposalUnreachable } from "./technical-disposal-live-set.mjs";
import { assertTechnicalGroupProcessQuiescent } from "../process/technical-disposal-processes.mjs";
import { assertNativeCaptureNotSourcePinned } from "./native-capture-source-pins.mjs";
import { withRuntimeInstallationLease } from "./runtime-installation-custody.mjs";
import { installedNativeHistoryBaseline, assertInstalledLocalSourceBaseline,
  assertInstalledAgreedMainOrigin, assertOwnGitPublicationOrigin, publishedMetadataContext } from "./local-source-baseline.mjs";
import { readNativeUpstreamAdoptions, assertNativeUpstreamOrigin } from "./native-upstream-adoption.mjs";
import {
  applySelectedCompositionFiles, prepareSelectedCompositionFiles, readSelectedCompositionFiles,
  selectedCompositionFilePlan,
} from "./selected-composition-materializer.mjs";
import { TaskDependencyPendingError, TaskClaimLockAdmissionError, TaskClaimSourceAdmissionError } from "../../domain/task-board-task.mjs";
import { prepareTaskWorktreeDependencies } from "./task-worktree-dependencies.mjs";
import { readClaimCustodyWip, copyClaimCustodyWip } from "./claim-source-custody.mjs";
import { claimCustodyHash } from "../../domain/claim-forward-custody.mjs";
import { readDirectTaskPublication } from "./direct-task-publication.mjs";
import { withInterprocessLocks as acquireInterprocessLocks, assertInterprocessLeasesOwned,
  interprocessLockAdmissionTimeoutPath } from "../process/interprocess-lock.mjs";
import {
  measureTaskOperation, measureTaskOperationAwait, recordTaskOperationTiming, taskOperationTimingIdentity, withTaskOperationTiming,
} from "../process/task-operation-timing.mjs";
import {
  isTrustedWindowsPowerShellPath,
  readTrustedSystemBootIdentity,
} from "../process/system-boot-identity.mjs";
import {
  discardOwnedWindowsTaskProcessProof, fenceOwnedWindowsTaskLaunch, ownsWindowsTaskLaunchPermit,
  NAMED_WINDOWS_TASK_JOB, ownsNamedWindowsTaskRetirement, retireNamedWindowsTaskJob,
  ownsWindowsTaskProcessProof, prepareOwnedWindowsTaskProcess, readOwnedWindowsTaskProcessProof, requestOwnedWindowsTaskProcessStop,
  stopLegacyWindowsTaskJob,
} from "../process/windows-task-process-owner.mjs";
import { publicationStateRepositories, readPublicationState } from "../persistence/publication-state.mjs";
import { verifyManualDevResolutionReview } from "../persistence/manual-dev-resolution-review.mjs";
import { parseGitHubRemote, sourceOnlyGitPublication } from "../persistence/github-publication-baseline.mjs";
import { readNativePublishedSelectedComposition, readOwnGitPublicationOrigin, readPublishedReleaseServiceGeneration, readAbandonedReleaseServiceGeneration, assertHistoricalReleaseInactive } from "../persistence/task-publication-history.mjs";
import {
  normalizedTaskId,
  repositoryGitGuardOwner,
  TASK_BRANCH_PREFIX,
  TaskGitHistoryRejectedError,
  taskBranchName,
  taskRepositoryKey,
  taskGitIdentityHash,
} from "../../domain/task-git-reference.mjs";
import {
  exactCrLfToLfNormalization,
  LF_NORMALIZATION_ALREADY_PRESENT,
  normalizedTaskSquashTransfer,
} from "../../domain/task-squash-transfer.mjs";
import { normalizedTaskSquashCutover } from "../../domain/task-squash-cutover.mjs";

export const TASK_DEV_BRANCH = "dev";
const TASK_BASE_REF_PREFIX = "refs/agent-hub/task-bases/";
const TASK_LEGACY_ADOPTION_REF_PREFIX = "refs/agent-hub/legacy-adoptions/";
const TASK_RESULT_REF_PREFIX = "refs/agent-hub/task-results/";
const TASK_UPSTREAM_ADOPTION_REF_PREFIX = "refs/agent-hub/upstream-adoptions/";
const MAX_UPSTREAM_ADOPTION_PROOFS = 512;
const HISTORICAL_ADOPTION_RECOVERY_KIND = "missing-provenance-recovery-v1";
const HISTORICAL_ADOPTION_VALIDATION = "historical-immutable-v1";
const LEGACY_CLAIM_REPOSITORY_GUARD_NO_EFFECT_VERSION = "task-git-repository-guard-before-dev-lock-v1";
const CLAIM_REPOSITORY_GUARD_NO_EFFECT_VERSION = "task-git-repository-guard-under-dev-lock-v2";
const commandGuardOwnership = Symbol("commandGuardOwnership");
const nativeRepositoryGuards = new WeakSet();
const CLAIM_REPOSITORY_GUARD_ERROR_PREFIX = "Task Git repository blocked: unresolved process-tree guard requires operator proof";
const nativeGuardId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;

function nativeGuardRecoveryProofMatches(guard, proof) {
  const { guardId } = guard;
  if (proof?.kind === "windows-owned-job-retired") return ownsWindowsTaskProcessProof(guardId, proof.completion);
  if (proof?.kind === "windows-owned-job-fenced-before-execution") return ownsWindowsTaskLaunchPermit(guardId, proof.permit);
  return proof?.kind === "windows-owned-job-retired-without-result" && guard.jobProtocol === NAMED_WINDOWS_TASK_JOB
    && ownsNamedWindowsTaskRetirement(guardId, proof.retirement);
}

async function writeSelectedRecord(pathname, value) {
  const temporary = `${pathname}.tmp-${randomUUID()}`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    // The final name is published only after complete, synced JSON exists.
    // A crash before link leaves an ignorable private temp, never partial
    // intent/completion authority. link() also refuses an existing final name.
    await link(temporary, pathname);
  } finally {
    await unlink(temporary).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
}

export function stopTaskProcessTree(child, { spawnProcess = spawn, timeoutMs = 5_000 } = {}) {
  if (!child?.pid || process.platform !== "win32") {
    child?.kill?.("SIGKILL");
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (!value) child.kill?.("SIGKILL");
      resolve(value);
    };
    let killer;
    try {
      killer = spawnProcess("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true, stdio: "ignore",
      });
    } catch {
      finish(false);
      return;
    }
    timer = setTimeout(() => {
      killer.kill?.("SIGKILL");
      finish(false);
    }, timeoutMs);
    killer.once("error", () => finish(false));
    killer.once("close", (code) => finish(code === 0));
  });
}

function taskGitTerminationError(args, timeoutMs, processTreeStopped, cause = "timed out", commandLabel = "git") {
  const command = commandLabel === "git" ? `git ${args[0]}` : commandLabel;
  const error = new Error(processTreeStopped
    ? `${command} ${cause} after ${timeoutMs} ms; process tree stopped`
    : `${command} ${cause} after ${timeoutMs} ms; process tree stop is unproven`);
  error.processTreeStopped = processTreeStopped;
  const codePrefix = commandLabel === "git" ? "TASK_GIT" : "TASK_EXTERNAL_PROCESS";
  error.code = processTreeStopped ? `${codePrefix}_TERMINATED` : `${codePrefix}_TREE_UNPROVEN`;
  return error;
}

async function sameMaterializedPath(source, destination) {
  const [sourceStat, destinationStat] = await Promise.all([lstat(source), lstat(destination)]);
  if (sourceStat.isSymbolicLink() || destinationStat.isSymbolicLink()) {
    return sourceStat.isSymbolicLink() && destinationStat.isSymbolicLink()
      && await readlink(source) === await readlink(destination);
  }
  if (!sourceStat.isFile() || !destinationStat.isFile() || sourceStat.size !== destinationStat.size) return false;
  return (await readFile(source)).equals(await readFile(destination));
}

async function pathUsesExactCase(root, relativePath) {
  let current = root;
  for (const part of relativePath.split("/").filter(Boolean)) {
    if (!(await readdir(current)).includes(part)) return false;
    current = path.join(current, part);
  }
  return true;
}

async function materializePathWithoutOverwrite(sourceRoot, worktreeRoot, relativePath) {
  const source = path.resolve(sourceRoot, relativePath);
  const destination = path.resolve(worktreeRoot, relativePath);
  const parent = path.dirname(destination);
  await mkdir(parent, { recursive: true });
  const relativeParent = path.posix.dirname(relativePath);
  if (relativeParent !== "." && !await pathUsesExactCase(worktreeRoot, relativeParent)) {
    throw new Error(`Squash cutover target collides with unknown path casing: ${relativePath}`);
  }
  const sourceStat = await lstat(source);
  try {
    if (sourceStat.isSymbolicLink()) await symlink(await readlink(source), destination);
    else if (sourceStat.isFile()) {
      await copyFile(source, destination, fsConstants.COPYFILE_EXCL);
      await chmod(destination, sourceStat.mode & 0o777);
    } else {
      throw new Error(`Squash cutover cannot materialize unsupported Git entry: ${relativePath}`);
    }
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    if (!await pathUsesExactCase(worktreeRoot, relativePath)
        || !await sameMaterializedPath(source, destination)) {
      throw new Error(`Squash cutover target collides with unknown bytes: ${relativePath}`);
    }
  }
}

function gitCommandKind(args, commandLabel) {
  if (commandLabel !== "git") return "external";
  const verbs = new Set(["rev-parse", "status", "log", "show", "diff", "merge-base", "merge",
    "worktree", "sparse-checkout", "config", "symbolic-ref", "update-ref", "for-each-ref",
    "cat-file", "rev-list", "add", "commit", "reset", "read-tree", "checkout", "ls-files",
    "ls-tree", "merge-tree", "diff-files", "init", "fetch", "clone", "bundle", "ls-remote",
    "fsck", "pack-objects", "index-pack", "show-index", "verify-pack", "hash-object"]);
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "-c" || args[index] === "-C") { index += 1; continue; }
    if (verbs.has(args[index])) return args[index] === "merge" && args[index + 1] === "--abort"
      ? "merge-abort" : args[index];
  }
  return "other";
}

function withInterprocessLocks(paths, operation, options = {}) {
  const lockKind = paths.some(value => path.basename(value).startsWith("task-git-dev-"))
    ? "repository" : paths.some(value => path.basename(value).startsWith("task-dependencies-"))
      ? "dependencies" : paths.some(value => path.basename(value).startsWith("repository-deps-"))
        ? "shared-dependencies" : "task";
  return measureTaskOperation("lock", () => acquireInterprocessLocks(paths, operation, {
    ...options,
    onAcquired: (event) => {
      recordTaskOperationTiming("lock-acquired", { lockKind, waitMs: event.waitMs, lockCount: event.lockCount,
        owners: event.owners });
      options.onAcquired?.(event);
    },
  }), { lockKind });
}

export function runTaskGitCommand(args, options = {}) {
  return measureTaskOperation("git-child", () => runTaskGitCommandUntraced(args, options), {
    detail: true, command: gitCommandKind(args, options.commandLabel ?? "git"),
    cwdKey: options.cwd ? taskRepositoryKey(options.cwd) : null,
  });
}

async function runTaskGitCommandUntraced(args, {
  cwd, timeoutMs = 60_000, executable = "git", spawnProcess = spawn, signal = taskOperationExecution()?.signal ?? null, input = null,
  commandLabel = "git", env = null, rawOutput = false, acceptableExitCodes = [],
  stdoutFd = null, nativeJob = null, assertOwned = null,
} = {}) {
  assertTaskOperationExecuting();
  if (stdoutFd !== null && (!Number.isSafeInteger(stdoutFd) || stdoutFd < 3)) throw new TypeError("Invalid owned Git output descriptor");
  const commandArgs = ownedGitArguments(args, { executable });
  const launch = nativeJob
    ? await prepareOwnedWindowsTaskProcess(nativeJob, executable, commandArgs, { timeoutMs, env })
    : { executable, args: commandArgs };
  if (nativeJob) await assertOwned();
  assertTaskOperationExecuting();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Task Git lease ownership was lost"));
      return;
    }
    const child = spawnProcess(launch.executable, launch.args, {
      cwd,
      // libuv's ordinary child Job ends when Node ends. The native witness
      // must survive that boundary and independently retire its own Job.
      detached: Boolean(nativeJob),
      windowsHide: true,
      stdio: [input == null ? "ignore" : "pipe", stdoutFd ?? "pipe", "pipe"],
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    const stdout = [];
    const stderr = [];
    let termination = null;
    let terminationOutcome = null;
    let childClosed = false;
    let settled = false;
    const settle = (callback) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.("abort", abort);
      callback();
    };
    let stopTimer = null;
    const terminate = (cause) => {
      if (termination) return;
      termination = cause;
      if (nativeJob) {
        // The supervisor retains the exact kernel handles and drains the Job.
        // Never fall back to terminating its numeric PID.
        try { requestOwnedWindowsTaskProcessStop(nativeJob); } catch { /* Native timeout and proof still apply. */ }
        return;
      }
      void stopTaskProcessTree(child, { spawnProcess }).then((stopped) => {
        terminationOutcome = stopped;
        if (!stopped) {
          settle(() => reject(taskGitTerminationError(args, timeoutMs, false, cause, commandLabel)));
          return;
        }
        if (settled) return;
        if (childClosed) {
          settle(() => reject(taskGitTerminationError(args, timeoutMs, true, cause, commandLabel)));
          return;
        }
        stopTimer = setTimeout(() => settle(() => reject(
          taskGitTerminationError(args, timeoutMs, true, cause, commandLabel),
        )), 5_000);
        stopTimer.unref?.();
      });
    };
    const abort = () => terminate("was fenced");
    signal?.addEventListener?.("abort", abort, { once: true });
    const timer = nativeJob || timeoutMs == null ? null : setTimeout(() => terminate("timed out"), timeoutMs);
    child.on("spawn", () => recordTaskOperationTiming("child-spawn", {
      processId: Number.isSafeInteger(child.pid) ? child.pid : null,
      command: gitCommandKind(args, commandLabel),
    }, { detail: true }));
    child.stdout?.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      if (stopTimer) clearTimeout(stopTimer);
      if (nativeJob && child.pid) return; // After creation, only the joined native proof settles the tree.
      settle(() => reject(error));
    });
    child.on("close", (code) => {
      childClosed = true;
      recordTaskOperationTiming("child-close", {
        processId: Number.isSafeInteger(child.pid) ? child.pid : null,
        exitCode: Number.isInteger(code) ? code : null, terminated: Boolean(termination),
        command: gitCommandKind(args, commandLabel),
      }, { detail: true });
      clearTimeout(timer);
      if (stopTimer) clearTimeout(stopTimer);
      const stdoutBytes = Buffer.concat(stdout);
      const output = rawOutput ? stdoutBytes : stdoutBytes.toString("utf8").trim();
      const errorText = Buffer.concat(stderr).toString("utf8").trim();
      if (nativeJob) {
        settle(() => {
          void readOwnedWindowsTaskProcessProof(nativeJob).then(proof => {
            if (!proof) throw taskGitTerminationError(args, timeoutMs, false, "ended without Job proof", commandLabel);
            recordTaskOperationTiming("child-job-retired", {
              processId: proof.rootPid, outcome: proof.reason, exitCode: proof.exitCode,
            }, { detail: true });
            if (termination || signal?.aborted || proof.reason !== "completed") {
              const reason = termination ?? (proof.reason === "timed-out" ? "timed out" : "was fenced");
              throw taskGitTerminationError(args, timeoutMs, true, reason, commandLabel);
            }
            if (proof.exitCode === 0 || acceptableExitCodes.includes(proof.exitCode)) resolve(output);
            else reject(new Error(errorText || (commandLabel + " exited with " + proof.exitCode)));
          }, () => { throw taskGitTerminationError(args, timeoutMs, false, "ended without Job proof", commandLabel); }).catch(reject);
        });
        return;
      }
      if (termination && terminationOutcome == null) return;
      if (termination) settle(() => reject(
        taskGitTerminationError(args, timeoutMs, terminationOutcome, termination, commandLabel),
      ));
      else if (code === 0 || acceptableExitCodes.includes(code)) settle(() => resolve(output));
      else {
        const command = commandLabel === "git" ? `git ${args[0]}` : commandLabel;
        settle(() => reject(new Error(errorText || `${command} exited with ${code}`)));
      }
    });
    if (input != null) {
      // A child may legitimately stop without consuming all pipe input.
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
    if (signal?.aborted) abort();
  });
}

const runGit = runTaskGitCommand;

function runGitWithInput(args, input, options = {}) {
  return runGit(args, { ...options, input });
}

async function publishedSyncDirectoryIdentity(root) {
  const entry = await lstat(root, { bigint: true });
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("Published sync directory custody changed");
  return `${await realpath(root)}:${entry.dev}:${entry.ino}`;
}

function requiredGuardLease(lease) {
  if (typeof lease?.assertOwned !== "function" || typeof lease?.beginProcessTreeGuard !== "function") {
    throw new Error("Task Git mutation requires an owned process-tree guard lease");
  }
  return lease;
}

function combinedLease(primary, secondary, { repositoryKey = null } = {}) {
  requiredGuardLease(primary);
  if (typeof secondary?.assertOwned !== "function") throw new Error("Task Git dev lock lease is required");
  const signals = [primary.signal, secondary.signal].filter(Boolean);
  const repositoryLockKeys = new Set(primary.repositoryLockKeys ?? []);
  if (repositoryKey) repositoryLockKeys.add(repositoryKey);
  return {
    ...primary,
    ownerId: `${primary.ownerId}|${secondary.ownerId}`,
    repositoryLockKeys,
    signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] ?? null,
    assertOwned: () => assertInterprocessLeasesOwned(primary, secondary),
  };
}

export async function runOwnedGit(args, { lease = null, ...options } = {}) {
  const native = process.platform === "win32" && !options.spawnProcess;
  // Only the native launcher checks ownership again after preparing the job.
  const joinGuardFence = native && nativeRepositoryGuards.has(lease?.beginProcessTreeGuard);
  const owner = interruptibleTaskLease(requiredGuardLease(lease));
  if (!joinGuardFence) await owner.assertOwned();
  const guard = await owner.beginProcessTreeGuard({ args, cwd: options.cwd,
    ...(joinGuardFence ? { [commandGuardOwnership]: owner } : {}),
    native });
  try {
    const result = await runGit(args, { ...options, signal: owner.signal ?? null,
      nativeJob: guard.nativeJob, assertOwned: () => owner.assertOwned() });
    await guard.clear({ proof: "natural-process-tree-completion" });
    await owner.assertOwned();
    return result;
  } catch (error) {
    if (error?.processTreeStopped !== false) {
      await guard.clear({ proof: error?.processTreeStopped === true
        ? "bounded-process-tree-stop"
        : "process-never-started-or-natural-exit" });
    } else {
      guard.markUnresolved(error);
    }
    throw error;
  }
}

async function repositoryIdentityFromPath(value) {
  let current = canonicalPath(value);
  for (;;) {
    const marker = path.join(current, ".git");
    const markerStat = await stat(marker).catch(() => null);
    if (markerStat?.isDirectory()) return current;
    if (markerStat?.isFile()) {
      const text = await readFile(marker, "utf8");
      const match = /^gitdir:\s*(.+)$/imu.exec(text);
      if (!match) return current;
      const gitDir = path.resolve(current, match[1].trim());
      const common = await readFile(path.join(gitDir, "commondir"), "utf8").catch(() => "");
      const commonDir = common.trim() ? path.resolve(gitDir, common.trim()) : gitDir;
      return canonicalPath(path.basename(commonDir).toLowerCase() === ".git"
        ? path.dirname(commonDir)
        : commonDir);
    }
    const parent = path.dirname(current);
    if (parent === current) return canonicalPath(value);
    current = parent;
  }
}

async function gitMaybe(args, options) {
  try {
    return await runGit(args, options);
  } catch {
    return null;
  }
}

async function cleanBranchHead(git, branch) {
  const status = await git(["--no-optional-locks", "status", "--porcelain=v2", "--branch",
    "--no-ahead-behind", "--no-show-stash", "-z", "--untracked-files=all"], { rawOutput: true });
  const [oidHeader, branchHeader, ...entries] = String(status).split("\0");
  const head = /^# branch\.oid ([a-f0-9]{40}|[a-f0-9]{64})$/u.exec(oidHeader)?.[1];
  if (head && branchHeader === `# branch.head ${branch}` && entries.pop() === ""
      && entries.every(entry => /^# branch\.(?:upstream|ab) /u.test(entry))) return head;
  return null;
}

function taskBaseRef(taskId, repoKey) {
  return `${TASK_BASE_REF_PREFIX}${normalizedTaskId(taskId)}/${repoKey}`;
}

function taskLegacyAdoptionRef(taskId, repoKey) {
  return `${TASK_LEGACY_ADOPTION_REF_PREFIX}${normalizedTaskId(taskId)}/${repoKey}`;
}

function exactCommitId(value, label) {
  const commit = String(value ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/u.test(commit)) throw new Error(`${label} must be a full Git commit id`);
  return commit;
}

function exactTreeEntry(value, label) {
  const match = /^(\d{6})\s+(\w+)\s+([0-9a-f]{40})\t([\s\S]+)$/u.exec(String(value ?? ""));
  if (!match) throw new Error(`${label} must be one exact Git tree entry`);
  return { mode: match[1], type: match[2], object: match[3], path: match[4] };
}

function sameTreeEntry(left, right) {
  return left?.mode === right?.mode && left?.type === right?.type && left?.object === right?.object;
}

function isChangelogPath(value) {
  return String(value ?? "").replaceAll("\\", "/").split("/").at(-1) === "CHANGELOG.md";
}

function taskResultRef(taskId, repoKey) {
  return `${TASK_RESULT_REF_PREFIX}${normalizedTaskId(taskId)}/${repoKey}`;
}

function taskUpstreamAdoptionTaskKey(taskId) {
  return createHash("sha256").update(normalizedTaskId(taskId), "utf8").digest("hex").slice(0, 16);
}

function taskUpstreamAdoptionPrefix(taskId, repoKey) {
  return `${TASK_UPSTREAM_ADOPTION_REF_PREFIX}t-${taskUpstreamAdoptionTaskKey(taskId)}/${repoKey}/`;
}

function taskUpstreamAdoptionLegacyPrefix(taskId, repoKey) {
  return `${TASK_UPSTREAM_ADOPTION_REF_PREFIX}${normalizedTaskId(taskId)}/${repoKey}/`;
}

function taskUpstreamAdoptionPrefixes(taskId, repoKey) {
  return [taskUpstreamAdoptionPrefix(taskId, repoKey), taskUpstreamAdoptionLegacyPrefix(taskId, repoKey)];
}

function taskUpstreamAdoptionRef(taskId, repoKey, snapshotCommit, adoptedCommit) {
  return `${taskUpstreamAdoptionPrefix(taskId, repoKey)}${snapshotCommit}/${adoptedCommit}`;
}

function taskUpstreamAdoptionIdentityRefs(taskId, repoKey, snapshotCommit, adoptedCommit) {
  return taskUpstreamAdoptionPrefixes(taskId, repoKey)
    .map((prefix) => `${prefix}${snapshotCommit}/${adoptedCommit}`);
}

async function taskUpstreamAdoptionRefs(repoRoot, taskId, repoKey) {
  const refs = [];
  for (const prefix of taskUpstreamAdoptionPrefixes(taskId, repoKey)) {
    refs.push(...String(await runGit([
      "for-each-ref", "--format=%(refname)", prefix,
    ], { cwd: repoRoot })).split(/\r?\n/u).filter(Boolean));
  }
  return [...new Set(refs)];
}

function exactRequestId(value) {
  const requestId = String(value ?? "").trim();
  if (!requestId || requestId.length > 128 || /[\r\n\0]/u.test(requestId)) {
    throw new Error("explicit upstream adoption request id is invalid");
  }
  return requestId;
}

function parseWorktrees(value) {
  const records = [];
  let current = null;
  const output = String(value ?? "");
  for (const line of output.split(output.includes("\0") ? "\0" : /\r?\n/u)) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice(9), branchRef: null };
      records.push(current);
    } else if (current && line.startsWith("branch ")) {
      current.branchRef = line.slice(7);
    } else if (current && line.startsWith("HEAD ")) {
      current.headCommit = line.slice(5);
    } else if (current && (line === "locked" || line.startsWith("locked "))) {
      current.locked = true;
    } else if (!line) {
      current = null;
    }
  }
  return records;
}

function pathInside(root, candidate) {
  const relative = path.relative(canonicalPath(root), canonicalPath(candidate));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export function taskSparseCheckoutSelection(repositoryWorktreeRoot, projectRoot) {
  const root = canonicalPath(repositoryWorktreeRoot);
  const candidate = canonicalPath(projectRoot);
  if (!pathInside(root, candidate)) {
    throw new Error(`Task project root is outside its Git worktree: ${candidate}`);
  }
  const relativePath = path.relative(root, candidate);
  const components = relativePath ? relativePath.split(path.sep) : [];
  const patterns = ["/*"];
  let parent = "";
  for (const component of components) {
    patterns.push(`!${parent}/*/`);
    parent += `/${component.replaceAll(/([\\*?\[\]])/gu, "\\$1")}`;
    patterns.push(`${parent}/`);
  }
  patterns.push("!CHANGELOG.md");
  return {
    relativePath,
    cone: false,
    scope: relativePath ? relativePath.split(path.sep).join("/") : "/*",
    patterns,
  };
}

function samePath(left, right) {
  const first = canonicalPath(left);
  const second = canonicalPath(right);
  return process.platform === "win32" ? first.toLowerCase() === second.toLowerCase() : first === second;
}

function isTaskNumberBranch(value) {
  return /^[\p{L}\p{N}](?:[\p{L}\p{N}._-]{0,68}[\p{L}\p{N}])?-\d{1,9}$/u.test(String(value ?? ""));
}

function changedFilesFromNameStatus(value, projectRoot) {
  return String(value ?? "").split(/\r?\n/u).flatMap((line) => {
    const fields = line.split("\t");
    const status = String(fields[0] ?? "").trim().toUpperCase();
    if (!status || !fields[1]) return [];
    if (status.startsWith("R") && fields[2]) {
      return [
        { projectRoot, path: fields[1], operation: "deleted" },
        { projectRoot, path: fields[2], operation: "added" },
      ];
    }
    const operation = status.startsWith("A") ? "added" : status.startsWith("D") ? "deleted" : "modified";
    return [{ projectRoot, path: fields.at(-1), operation }];
  });
}

async function repositoryRoot(projectRoot) {
  const commonDir = path.resolve(await runGit([
    "rev-parse", "--path-format=absolute", "--git-common-dir",
  ], { cwd: path.resolve(projectRoot) }));
  return canonicalPath(path.basename(commonDir).toLowerCase() === ".git"
    ? path.dirname(commonDir)
    : commonDir);
}

async function worktreeRoot(projectRoot) {
  return canonicalPath(await runGit([
    "rev-parse", "--path-format=absolute", "--show-toplevel",
  ], { cwd: path.resolve(projectRoot) }));
}

async function plainGitRepositoryIdentity(repository) {
  const gitDir = path.join(repository, ".git");
  try {
    const [root, admin, physicalRoot, physicalAdmin] = await Promise.all([
      lstat(repository, { bigint: true }), lstat(gitDir, { bigint: true }), realpath(repository), realpath(gitDir),
    ]);
    if (!root.isDirectory() || !admin.isDirectory() || root.ino === 0n || admin.ino === 0n
        || path.relative(repository, physicalRoot) !== "" || path.relative(gitDir, physicalAdmin) !== "") return null;
    return { root: nativePhysicalIdentity(root), admin: nativePhysicalIdentity(admin) };
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  }
}

async function trackedNpmLockfiles(repositoryWorktreeRoot, projectRoot) {
  const output = await runGit([
    "ls-files", "-z", "--", "package-lock.json", ":(glob)**/package-lock.json",
  ], { cwd: repositoryWorktreeRoot });
  return [...new Set(output.split("\0")
    .filter(Boolean)
    .map((lockfile) => canonicalPath(path.resolve(repositoryWorktreeRoot, lockfile)))
    .filter((lockfile) => pathInside(projectRoot, lockfile)))].sort();
}

async function branchExists(repositoryRootValue, branch) {
  return await gitMaybe(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: repositoryRootValue,
  }) !== null;
}

async function localMainCommit(repositoryRootValue) {
  try {
    return await runGit(["rev-parse", "--verify", "refs/heads/main^{commit}"], { cwd: repositoryRootValue });
  } catch {
    throw new Error(`accepted local refs/heads/main is missing in ${repositoryRootValue}`);
  }
}

async function singleParentCommit(repositoryRootValue, commit) {
  const line = await runGit(["rev-list", "--parents", "-n", "1", commit], { cwd: repositoryRootValue });
  const parts = line.split(/\s+/u).filter(Boolean);
  if (parts.length !== 2) throw new Error(`Legacy result ${commit} must be a single-parent commit`);
  return parts[1];
}

async function commitPatchEvidence(repositoryRootValue, parentCommit, commit) {
  const pathspecs = ["--", ".", ":(exclude,glob)**/CHANGELOG.md"];
  const nameStatus = await runGit([
    "-c", "core.quotePath=false", "diff", "--name-status", "--find-renames",
    parentCommit, commit, ...pathspecs,
  ], { cwd: repositoryRootValue });
  if (!nameStatus) throw new Error(`Legacy result ${commit} has no non-changelog changes`);
  const patch = await runGit([
    "diff", "--binary", "--full-index", parentCommit, commit, ...pathspecs,
  ], { cwd: repositoryRootValue });
  const patchIdOutput = await runGitWithInput(["patch-id", "--stable"], `${patch}\n`, {
    cwd: repositoryRootValue,
  });
  const patchId = patchIdOutput.split(/\s+/u)[0] ?? "";
  if (!/^[0-9a-f]{40}$/u.test(patchId)) throw new Error(`Cannot derive patch id for ${commit}`);
  return { nameStatus, patchId };
}

async function worktreeForBranch(repositoryRootValue, branch) {
  const branchRef = `refs/heads/${branch}`;
  return parseWorktrees(await runGit(["worktree", "list", "--porcelain", "-z"], { cwd: repositoryRootValue }))
    .find((item) => item.branchRef === branchRef)?.path ?? null;
}

async function assertMissingDeleteWorktree(directory) {
  await assertPlainIsolationPath(path.dirname(directory));
  const present = await lstat(directory).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (present) throw new Error("Task Delete worktree path still exists");
}

async function deleteDirectoryIdentity(directory) {
  await assertPlainIsolationPath(directory);
  const info = await lstat(directory, { bigint: true }).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isDirectory() || info.isSymbolicLink() || info.ino === 0n
      || !samePath(await realpath(directory), directory)) throw Error("Task Delete directory identity changed");
  return nativePhysicalIdentity(info);
}

async function assertDeleteRegistration(workspace) {
  const registrations = parseWorktrees(await runGit(["worktree", "list", "--porcelain", "-z"], { cwd: workspace.repositoryRoot }));
  const registered = registrations.find(item => samePath(item.path, workspace.projectRoot));
  if (!registered || registered.branchRef !== `refs/heads/${workspace.branch}` || registered.headCommit !== workspace.headCommit) {
    throw Error("Task Delete worktree registration changed");
  }
  if (registered.locked) throw Error("Task Delete worktree is locked");
}

async function assertDeleteAdmin(pin) {
  const adminIdentity = await deleteDirectoryIdentity(pin.adminPath);
  if (!adminIdentity || JSON.stringify(adminIdentity) !== JSON.stringify(pin.adminIdentity)) {
    throw Error("Task Delete Git administration directory changed");
  }
  const backPointer = path.join(pin.adminPath, "gitdir");
  if (!(await lstat(backPointer)).isFile()
      || !samePath(path.resolve(pin.adminPath, (await readFile(backPointer, "utf8")).trim()), path.join(pin.projectRoot, ".git"))) {
    throw Error("Task Delete Git registration back-pointer changed");
  }
}

async function commitDirtyWorktree(worktreeRoot, message, { lease = null } = {}) {
  const dirty = await runOwnedGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: worktreeRoot, lease });
  if (!dirty) return false;
  await assertNoTaskChangelogChanges(worktreeRoot);
  await runOwnedGit(["add", "--sparse", "-A", "--", "."], { cwd: worktreeRoot, lease });
  if (await gitMaybe(["diff", "--cached", "--quiet"], { cwd: worktreeRoot }) !== null) return false;
  await runOwnedGit([
    "-c", "user.name=Agent Hub",
    "-c", "user.email=agent-hub@local.invalid",
    "commit", "--no-gpg-sign", "-m", message,
  ], { cwd: worktreeRoot, timeoutMs: 120_000, lease });
  return true;
}

async function assertNoTaskChangelogChanges(root) {
  const dirty = await runGit([
    "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ":(glob)**/CHANGELOG.md",
  ], { cwd: root });
  if (dirty) throw new Error("Task worktrees exclude CHANGELOG.md; preserve these local changes outside the Task before continuing");
}

const staleOrdinaryTestStage = Symbol("stale ordinary Test stage");
const ordinaryTestPreparation = Symbol("ordinary Test preparation");
const ordinaryTestSnapshot = Symbol("ordinary Test snapshot");
const ordinaryTestCutover = Symbol("ordinary Test cutover");

export class TaskGitWorkspaceService {
  #claimLockAdmissionErrors = new WeakMap();
  #claimSourceAdmissionErrors = new WeakMap();
  #publishedDeliveryProofs = new WeakMap();
  #manualCleanupProofs = new WeakMap();

  constructor({
    dataDir,
    devBranch = TASK_DEV_BRANCH,
    prepareDependencies = prepareTaskWorktreeDependencies,
    readPublication = readPublicationState,
    withPublication = withPublicationLock,
    runtimeRoot = null, readManualDelivery = readManualTaskDelivery,
    runCommand = runTaskGitCommand,
    readSystemBootIdentity = readTrustedSystemBootIdentity,
    removeProcessGuard = unlink,

    readClaimCustodyNamespace = () => null,
    recordTiming = (event) => console.info(`[task-operation-timing] ${JSON.stringify(event)}`),
  } = {}) {
    this.dataDir = canonicalPath(String(dataDir ?? ""));
    this.taskWorktreesRoot = path.join(this.dataDir, "task-worktrees");
    this.devWorktreesRoot = path.join(this.dataDir, "dev-worktrees");
    this.devBranch = String(devBranch ?? TASK_DEV_BRANCH).trim() || TASK_DEV_BRANCH;
    this.prepareDependencies = prepareDependencies;
    this.readPublication = readPublication;
    this.withPublication = withPublication;
    this.runtimeRoot = runtimeRoot;
    this.readManualDelivery = readManualDelivery;
    this.runCommand = runCommand;
    this.readSystemBootIdentity = readSystemBootIdentity;
    this.removeProcessGuard = removeProcessGuard;
    this.recordTiming = recordTiming;

    this.readClaimCustodyNamespace = readClaimCustodyNamespace;
  }

  withOperationTrace(identity, operation) {
    return withTaskOperationTiming({ ...identity, record: this.recordTiming }, operation);
  }

  readOperationProgress(identity) {
    return this.recordTiming.readProgress?.(identity) ?? null;
  }

  measureOperation(stage, operation) {
    return measureTaskOperation(stage, operation);
  }

  #claimNamespace(taskId) {
    const state = this.readClaimCustodyNamespace(taskId);
    if (!state) return null;
    const expected = this.planIndependentClaimNamespace({ taskId, source: state.source,
      requestId: state.planRequestId, originalHash: state.originalHash });
    const { workspace, ...identity } = state.namespace;
    if (!workspace || claimCustodyHash(identity) !== claimCustodyHash(expected)) {
      throw new Error("This data root does not own the isolated Task source capability");
    }
    return state;
  }

  #custodyBaseRef(taskId, repositoryKey) {
    const state = this.#claimNamespace(normalizedTaskId(taskId));
    if (!state) return taskBaseRef(taskId, repositoryKey);
    if (repositoryKey !== state.namespace.repositoryKey) throw new Error("Custody logical repository key changed");
    return `${state.namespace.refPrefix}/base`;
  }

  #custodyResultRef(taskId, repositoryKey) {
    const state = this.#claimNamespace(normalizedTaskId(taskId));
    if (!state) return taskResultRef(taskId, repositoryKey);
    if (repositoryKey !== state.namespace.repositoryKey) throw new Error("Custody logical repository key changed");
    return `${state.namespace.refPrefix}/result`;
  }

  async #importCustodySnapshotOwned(snapshot, lease) {
    const state = this.#claimNamespace(normalizedTaskId(snapshot.taskId));
    if (!state) {
      if (snapshot.custodyEpoch) throw new Error("Snapshot custody authority disappeared");
      return;
    }
    if (snapshot.custodyEpoch !== state.namespace.epoch
        || !samePath(snapshot.repositoryRoot, state.source.repositoryRoot)
        || !samePath(snapshot.projectRoot, state.namespace.workspace.projectRoot)) throw new Error("Snapshot is outside current Task custody");
    await this.readIndependentClaimNamespaceOwned({ state, lease });
    for (const [suffix, commit] of [[`objects/${snapshot.headCommit}`, snapshot.headCommit], ["base", snapshot.baseCommit]]) {
      const ref = `${state.namespace.refPrefix}/${suffix}`;
      const old = await gitMaybe(["rev-parse", "--verify", ref], { cwd: snapshot.repositoryRoot });
      if (old && old !== commit) throw new Error("Immutable custody import reference changed");
      if (!old) await this.#runOwned(["fetch", "--no-tags", "--no-write-fetch-head",
        state.namespace.root, `${commit}:${ref}`], { cwd: snapshot.repositoryRoot, lease });
      if (await runGit(["rev-parse", `${ref}^{commit}`], { cwd: snapshot.repositoryRoot }) !== commit) throw new Error("Canonical custody import readback differs");
    }
  }

  async #runOwned(args, { lease = null, guardCommand = null, guardScope = lease?.guardScope ?? "repository", ...options } = {}) {
    return measureTaskOperation("owned-command", () => this.#runOwnedTraced(args, {
      lease, guardCommand, guardScope, ...options,
    }), { detail: true, command: gitCommandKind(args, options.commandLabel ?? "git") });
  }

  async #runOwnedTraced(args, { lease, guardCommand, guardScope, guardRepositoryRoot, ...options }) {
    const owner = interruptibleTaskLease(requiredGuardLease(lease));
    await owner.assertOwned();
    const guard = await owner.beginProcessTreeGuard({ args: guardCommand ?? args, cwd: options.cwd,
      [commandGuardOwnership]: true,
      scope: guardScope, repositoryRoot: guardRepositoryRoot,
      native: process.platform === "win32" && this.runCommand === runTaskGitCommand
        && (options.commandLabel ?? "git") === "git" && !options.spawnProcess });
    try {
      const result = await this.runCommand(args, { ...options, signal: owner.signal ?? null,
        nativeJob: guard.nativeJob, assertOwned: () => owner.assertOwned() });
      await guard.clear({ proof: "natural-process-tree-completion" });
      await owner.assertOwned();
      return result;
    } catch (error) {
      if (error?.processTreeStopped !== false) {
        await guard.clear({ proof: error?.processTreeStopped === true
          ? "bounded-process-tree-stop"
          : "process-never-started-or-natural-exit" });
      } else {
        guard.markUnresolved(error);
      }
      throw error;
    }
  }

  async #runOwnedNpm(args, { cwd, lease = null, timeoutMs = 10 * 60_000 } = {}) {
    const windows = process.platform === "win32";
    const executable = windows ? process.env.ComSpec || "cmd.exe" : "npm";
    const commandArgs = windows ? ["/d", "/s", "/c", "npm.cmd", ...args] : args;
    return this.#runOwned(commandArgs, {
      cwd,
      lease,
      timeoutMs,
      executable,
      commandLabel: "npm",
      guardCommand: ["npm", ...args],
      guardScope: "task",
    });
  }

  #taskLock(taskId) {
    return path.join(this.dataDir, "locks", `task-lifecycle-${normalizedTaskId(taskId)}`);
  }

  #processGuardDirectory(taskId) {
    return path.join(this.dataDir, "task-process-tree-guards", normalizedTaskId(taskId));
  }

  #processRecoveryFile(taskId, guardId) {
    const key = createHash("sha256").update(String(guardId ?? ""), "utf8").digest("hex");
    return path.join(this.dataDir, "task-process-tree-recoveries", normalizedTaskId(taskId), `${key}.json`);
  }

  #devBootstrapRecoveryFile(repositoryRootValue) {
    return path.join(
      this.dataDir,
      "task-dev-bootstrap-recoveries",
      `${taskRepositoryKey(repositoryRootValue)}.json`,
    );
  }

  #acceptedMainBootstrapReceiptFile(repoRoot, requestId) {
    const key = createHash("sha256").update(requestId, "utf8").digest("hex");
    return path.join(this.dataDir, "task-accepted-main-bootstraps", taskRepositoryKey(repoRoot), `${key}.json`);
  }

  async #acceptedMainBootstrapPublication(repoRoot, expectedRevision, expectedGeneration) {
    const publication = await this.readPublication();
    const revision = publicationStateRepositories(publication ?? {})
      .find((entry) => samePath(entry.root, repoRoot))?.revision;
    if (publication?.generation !== expectedGeneration || revision !== expectedRevision) {
      throw new Error("Accepted-main bootstrap publication provenance changed");
    }
  }

  async #acceptedMainBootstrapMain(repoRoot, expectedCommit) {
    const branch = await runGit(["symbolic-ref", "--quiet", "HEAD"], { cwd: repoRoot });
    const main = await localMainCommit(repoRoot);
    const head = await runGit(["rev-parse", "HEAD^{commit}"], { cwd: repoRoot });
    if (branch !== "refs/heads/main" || main !== expectedCommit || head !== expectedCommit) {
      throw new Error("Accepted-main bootstrap local main identity changed");
    }
  }

  async #acceptedMainBootstrapPublishedAncestry(repoRoot, published, main, base, lease) {
    const publishedBase = await this.#runOwned([
      "merge-base", "--all", published, main,
    ], { cwd: repoRoot, lease });
    if (publishedBase === base) return true;
    // Both branches may already contain accepted upstream newer than the last
    // publication. Admit only an exact published ancestor of that shared base;
    // an older divergent publication branch grants no additional ancestry.
    if (publishedBase !== published) return false;
    return await this.#runOwned([
      "merge-base", "--all", published, base,
    ], { cwd: repoRoot, lease }) === published;
  }

  async #readAcceptedMainBootstrapReceipt(repoRoot, requestId) {
    const file = this.#acceptedMainBootstrapReceiptFile(repoRoot, requestId);
    return readFile(file, "utf8").then(JSON.parse, (error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
  }

  async #writeAcceptedMainBootstrapReceipt(record) {
    const file = this.#acceptedMainBootstrapReceiptFile(record.repositoryRoot, record.requestId);
    const receipt = { ...record, phase: "completed" };
    await mkdir(path.dirname(file), { recursive: true });
    try {
      await writeFile(file, `${JSON.stringify(receipt, null, 2)}\n`, {
        encoding: "utf8", flag: "wx", mode: 0o600,
      });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const existing = await this.#readAcceptedMainBootstrapReceipt(record.repositoryRoot, record.requestId);
      if (JSON.stringify(existing) !== JSON.stringify(receipt)) {
        throw new Error("Accepted-main bootstrap receipt identity changed");
      }
    }
  }

  async #assertAcceptedMainBootstrapModificationsOnly(devRoot, oldCommit, nextCommit, lease,
    requiredTrackedCommit = null) {
    // This bounded owner path cannot make Git materialization atomic against a
    // newly appearing ignored file at an added path. Permit only content edits
    // to already tracked regular files; no path graph or file-type changes.
    const raw = await this.#runOwned([
      "diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--raw", "--abbrev=40", "-z",
      oldCommit, nextCommit, "--",
    ], { cwd: devRoot, lease });
    const entries = raw.split("\0").filter(Boolean);
    if (entries.length % 2 !== 0) {
      throw new Error("Accepted-main bootstrap modifications-only proof is malformed");
    }
    for (let index = 0; index < entries.length; index += 2) {
      const match = /^:(\d{6}) (\d{6}) [0-9a-f]{40,64} [0-9a-f]{40,64} ([A-Z])$/u.exec(entries[index]);
      const relative = entries[index + 1];
      if (!match || !relative) {
        throw new Error("Accepted-main bootstrap modifications-only proof is malformed");
      }
      const [, beforeMode, afterMode, status] = match;
      if (status !== "M" || beforeMode !== afterMode
        || !["100644", "100755"].includes(beforeMode)) {
        throw new Error(`Accepted-main bootstrap supports only existing regular-file content edits: ${relative}`);
      }
      if (requiredTrackedCommit) {
        const tracked = await this.#treeEntryAt(devRoot, requiredTrackedCommit, relative, lease);
        if (tracked?.path !== relative || tracked.mode !== beforeMode || tracked.type !== "blob") {
          throw new Error(`Accepted-main bootstrap supports only existing regular-file content edits: ${relative}`);
        }
      }
    }
  }

  async #recoverAcceptedMainBootstrapTransaction(record, repoRoot, devRoot, lease) {
    const exact = record.version === 2
      && record.kind === "accepted-local-main-bootstrap-v1"
      && samePath(record.repositoryRoot, repoRoot)
      && samePath(record.devRoot, devRoot)
      && record.devBranch === this.devBranch
      && typeof record.publicationGeneration === "string" && record.publicationGeneration.length > 0
      && typeof record.requestId === "string" && record.requestId.length > 0
      && record.requestId.length <= 200
      && (record.reviewedResolvedTree == null
        || (/^[0-9a-f]{40}$/u.test(record.reviewedResolvedTree)
          && record.reviewedResolvedTree === record.resultTree))
      && (record.expectedResultTree == null
        || (typeof record.expectedResultTree === "string" && record.expectedResultTree === record.resultTree))
      && [record.oldDevCommit, record.mainCommit, record.publishedRevision,
        record.mergeBaseCommit, record.integrationCommit, record.resultTree]
        .every((value) => /^[0-9a-f]{40}$/u.test(String(value ?? "")));
    if (!exact) throw new Error("Accepted-main bootstrap recovery identity is invalid");
    // The record was written before the atomic main-verify/dev-CAS transaction.
    // Once that exact CAS is observable, newer publication or main state must
    // not prevent materializing and receipting the already-admitted effect.
    const parents = await this.#runOwned(["rev-list", "--parents", "-n", "1", record.integrationCommit], { cwd: repoRoot, lease });
    const tree = await this.#runOwned(["rev-parse", `${record.integrationCommit}^{tree}`], { cwd: repoRoot, lease });
    const bases = await this.#runOwned(["merge-base", "--all", record.oldDevCommit, record.mainCommit], { cwd: repoRoot, lease });
    const publishedAncestry = await this.#acceptedMainBootstrapPublishedAncestry(
      repoRoot, record.publishedRevision, record.mainCommit, record.mergeBaseCommit, lease,
    );
    const branch = await this.#runOwned(["symbolic-ref", "--quiet", "HEAD"], { cwd: devRoot, lease });
    const current = await this.#runOwned(["rev-parse", `refs/heads/${this.devBranch}^{commit}`], { cwd: repoRoot, lease });
    const indexTree = await this.#runOwned(["write-tree"], { cwd: devRoot, lease });
    const worktreeDiff = await this.#runOwned(["diff-files", "--name-only", "-z"], { cwd: devRoot, lease });
    const otherFiles = await this.#runOwned([
      "ls-files", "--others", "--exclude-standard", "-z",
    ], { cwd: devRoot, lease });
    const oldTree = await this.#runOwned(["rev-parse", `${record.oldDevCommit}^{tree}`], { cwd: repoRoot, lease });
    if (parents !== `${record.integrationCommit} ${record.oldDevCommit} ${record.mainCommit}`
      || tree !== record.resultTree || bases !== record.mergeBaseCommit
      || !publishedAncestry
      || branch !== `refs/heads/${this.devBranch}` || worktreeDiff || otherFiles
      || ![oldTree, record.resultTree].includes(indexTree)) {
      throw new Error("Accepted-main bootstrap recovery proof changed");
    }
    const file = this.#devBootstrapRecoveryFile(repoRoot);
    if (current === record.oldDevCommit) {
      if (indexTree !== oldTree) throw new Error("Accepted-main bootstrap changed index before dev CAS");
      await unlink(file);
      return { recovered: false, record };
    }
    if (current !== record.integrationCommit) {
      throw new Error(`Accepted-main bootstrap found unexpected dev ${current}`);
    }
    if (indexTree === oldTree) {
      await this.#assertAcceptedMainBootstrapModificationsOnly(
        devRoot, record.oldDevCommit, record.integrationCommit, lease,
      );
    }
    // The exact tree-shape proof above excludes added paths before read-tree
    // updates only already tracked regular files. Do not use reset --hard here.
    await this.#runOwned([
      "read-tree", "-m", "-u", record.oldDevCommit, record.integrationCommit,
    ], { cwd: devRoot, lease });
    const status = await this.#runOwned([
      "status", "--porcelain=v1", "-z", "--untracked-files=all",
    ], { cwd: devRoot, lease });
    if (status) throw new Error("Accepted-main bootstrap did not restore a clean worktree");
    await this.#writeAcceptedMainBootstrapReceipt(record);
    await unlink(file);
    return { recovered: true, record };
  }

  async #treeEntryAt(repoRoot, commit, relativePath, lease) {
    const output = await this.#runOwned([
      "ls-tree", "-z", exactCommitId(commit, "tree entry commit"), "--", relativePath,
    ], { cwd: repoRoot, lease });
    if (!output) return null;
    return exactTreeEntry(output.replace(/\0$/u, ""), `tree entry for ${relativePath}`);
  }

  async #blobBytes(repoRoot, entry, lease) {
    if (!entry) return null;
    return this.#runOwned(["cat-file", "blob", entry.object], {
      cwd: repoRoot, lease, rawOutput: true,
    });
  }

  async #isExactLfNormalizationWitness(repoRoot, witness, lease) {
    if (witness.disposition !== LF_NORMALIZATION_ALREADY_PRESENT) return false;
    return exactCrLfToLfNormalization({
      baseline: await this.#blobBytes(repoRoot, witness.baseline, lease),
      newResult: await this.#blobBytes(repoRoot, witness.newResult, lease),
      dev: await this.#blobBytes(repoRoot, witness.beforeDev, lease),
    });
  }

  async #verifySquashNormalizationWitnesses(repoRoot, proof, lease) {
    for (const witness of proof.ownerWitnesses) {
      if (witness.disposition === LF_NORMALIZATION_ALREADY_PRESENT
          && !await this.#isExactLfNormalizationWitness(repoRoot, witness, lease)) {
        throw new Error(`Squash LF normalization evidence changed for ${witness.path}`);
      }
    }
  }

  async #unmergedEntries(devRoot, relativePath, lease) {
    const output = await this.#runOwned(["ls-files", "-u", "-z", "--", relativePath], {
      cwd: devRoot, lease,
    });
    const entries = new Map();
    for (const record of output.split("\0").filter(Boolean)) {
      const match = /^(\d{6})\s+([0-9a-f]{40})\s+([123])\t([\s\S]+)$/u.exec(record);
      if (!match || match[4] !== relativePath) {
        throw new Error(`Task dev bootstrap has invalid conflict identity for ${relativePath}`);
      }
      const type = await this.#runOwned(["cat-file", "-t", match[2]], { cwd: devRoot, lease });
      entries.set(Number(match[3]), { mode: match[1], type, object: match[2], path: match[4] });
    }
    return entries;
  }

  async #resolveSnapshotBootstrapConflicts({ repoRoot, devRoot, snapshot, mainCommit, conflicts, lease }) {
    const baseCommit = exactCommitId(snapshot.baseCommit, "Task snapshot base");
    const snapshotCommit = exactCommitId(snapshot.headCommit, "Task snapshot result");
    const candidates = String(await this.#runOwned([
      "rev-list", "--first-parent", "--merges", "--max-count=513", snapshotCommit, `^${baseCommit}`,
    ], { cwd: repoRoot, lease })).split(/\r?\n/u).filter(Boolean);
    if (candidates.length > 512) {
      throw new Error("Task dev bootstrap proof exceeds the bounded first-parent history");
    }
    const conflictEntries = new Map();
    for (const relativePath of conflicts) {
      const stages = await this.#unmergedEntries(devRoot, relativePath, lease);
      if (!stages.get(2) || !stages.get(3)) {
        throw new Error(`Task dev bootstrap requires exact two-sided conflict entries for ${relativePath}`);
      }
      conflictEntries.set(relativePath, stages);
    }
    const proofs = [];
    for (const candidate of candidates) {
      const parts = String(await this.#runOwned([
        "rev-list", "--parents", "-n", "1", candidate,
      ], { cwd: repoRoot, lease })).split(/\s+/u).filter(Boolean);
      if (parts.length !== 3 || parts[2] !== mainCommit) continue;
      let exact = true;
      for (const relativePath of conflicts) {
        const stages = conflictEntries.get(relativePath);
        const firstParentEntry = await this.#treeEntryAt(repoRoot, parts[1], relativePath, lease);
        const mainEntry = await this.#treeEntryAt(repoRoot, mainCommit, relativePath, lease);
        const proofEntry = await this.#treeEntryAt(repoRoot, candidate, relativePath, lease);
        const snapshotEntry = await this.#treeEntryAt(repoRoot, snapshotCommit, relativePath, lease);
        const changelog = isChangelogPath(relativePath);
        const acceptedEntry = changelog || (
          proofEntry?.type === "blob" && sameTreeEntry(proofEntry, snapshotEntry)
        );
        const parentsProved = changelog || (
          sameTreeEntry(stages.get(2), firstParentEntry)
          && sameTreeEntry(stages.get(3), mainEntry)
        );
        if (!acceptedEntry || !parentsProved) {
          exact = false;
          break;
        }
      }
      if (exact) proofs.push({ commit: candidate, firstParent: parts[1] });
    }
    if (proofs.length !== 1) {
      throw new Error(`Task dev bootstrap requires one exact first-parent main proof; found ${proofs.length}`);
    }
    const proof = proofs[0];
    for (const relativePath of conflicts) {
      const source = isChangelogPath(relativePath) ? snapshotCommit : proof.commit;
      await this.#runOwned(["checkout", source, "--", relativePath], { cwd: devRoot, lease });
      await this.#runOwned(["add", "--", relativePath], { cwd: devRoot, lease });
    }
    const unresolved = String(await this.#runOwned([
      "diff", "--name-only", "--diff-filter=U",
    ], { cwd: devRoot, lease })).split(/\r?\n/u).filter(Boolean);
    if (unresolved.length) {
      throw new Error(`Task dev bootstrap left unresolved conflicts: ${unresolved.join(", ")}`);
    }
    return proof;
  }

  async #recoverDevBootstrapTransaction(repoRoot, devRoot, lease) {
    const file = this.#devBootstrapRecoveryFile(repoRoot);
    const record = await readFile(file, "utf8").then(JSON.parse, (error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    if (!record) return null;
    if (record.version === 2) {
      return this.#recoverAcceptedMainBootstrapTransaction(record, repoRoot, devRoot, lease);
    }
    const exact = record.version === 1
      && samePath(record.repositoryRoot, repoRoot)
      && samePath(record.devRoot, devRoot)
      && record.devBranch === this.devBranch
      && [record.oldDevCommit, record.mainCommit, record.snapshotCommit,
        record.bootstrapProofCommit, record.bootstrapCommit, record.bootstrapTree,
        record.integrationCommit, record.resultTree]
        .every((value) => /^[0-9a-f]{40}$/u.test(String(value ?? "")));
    if (!exact) throw new Error("Task dev bootstrap recovery identity is invalid");
    const [bootstrapLine, integrationLine, bootstrapTree, integrationTree, snapshotTree, proofLine] = [
      await this.#runOwned(["rev-list", "--parents", "-n", "1", record.bootstrapCommit], {
        cwd: repoRoot, lease,
      }),
      await this.#runOwned(["rev-list", "--parents", "-n", "1", record.integrationCommit], {
        cwd: repoRoot, lease,
      }),
      await this.#runOwned(["rev-parse", `${record.bootstrapCommit}^{tree}`], { cwd: repoRoot, lease }),
      await this.#runOwned(["rev-parse", `${record.integrationCommit}^{tree}`], { cwd: repoRoot, lease }),
      await this.#runOwned(["rev-parse", `${record.snapshotCommit}^{tree}`], { cwd: repoRoot, lease }),
      await this.#runOwned(["rev-list", "--parents", "-n", "1", record.bootstrapProofCommit], {
        cwd: repoRoot, lease,
      }),
    ];
    const bootstrapParents = bootstrapLine.split(/\s+/u).filter(Boolean);
    const integrationParents = integrationLine.split(/\s+/u).filter(Boolean);
    const proofParents = proofLine.split(/\s+/u).filter(Boolean);
    const proofFirstParentLine = String(await this.#runOwned([
      "rev-list", "--first-parent", record.snapshotCommit,
    ], { cwd: repoRoot, lease })).split(/\r?\n/u).filter(Boolean);
    if (bootstrapParents.length !== 3
      || bootstrapParents[1] !== record.oldDevCommit
      || bootstrapParents[2] !== record.mainCommit
      || integrationParents.length !== 3
      || integrationParents[1] !== record.bootstrapCommit
      || integrationParents[2] !== record.snapshotCommit
      || proofParents.length !== 3
      || proofParents[2] !== record.mainCommit
      || !proofFirstParentLine.includes(record.bootstrapProofCommit)
      || bootstrapTree !== record.bootstrapTree
      || integrationTree !== record.resultTree
      || snapshotTree !== record.resultTree) {
      throw new Error("Task dev bootstrap recovery commit identity changed");
    }
    const current = await this.#runOwned([
      "rev-parse", `refs/heads/${this.devBranch}^{commit}`,
    ], { cwd: repoRoot, lease });
    if (current === record.oldDevCommit) {
      await unlink(file);
      return { recovered: false, record };
    }
    if (current !== record.integrationCommit) {
      throw new Error(`Task dev bootstrap recovery found unexpected dev ${current}`);
    }
    await this.#runOwned(["reset", "--hard", record.integrationCommit], { cwd: devRoot, lease });
    const status = await this.#runOwned([
      "status", "--porcelain=v1", "-z", "--untracked-files=all",
    ], { cwd: devRoot, lease });
    if (status) throw new Error("Task dev bootstrap recovery did not restore a clean worktree");
    await unlink(file);
    return { recovered: true, record };
  }

  async #bootstrapSnapshotIntoDevOwned({
    repoRoot, devRoot, devHeadBefore, mainCommit, snapshot, statusBefore,
    adoptionReceipt = null, lease,
  }) {
    let mergeActive = false;
    let conflicts = [];
    const restore = async () => {
      if (mergeActive) {
        await this.#runOwned(["merge", "--abort"], { cwd: devRoot, lease });
        mergeActive = false;
      }
      await this.#recoverDevBootstrapTransaction(repoRoot, devRoot, lease);
      const [headCommit, status] = await Promise.all([
        runGit(["rev-parse", "HEAD^{commit}"], { cwd: devRoot }),
        runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: devRoot }),
      ]);
      if (headCommit !== devHeadBefore || status !== statusBefore) {
        throw new Error(`Task dev bootstrap could not restore managed dev ${devHeadBefore}`);
      }
    };
    try {
      try {
        await this.#runOwned([
          "-c", "user.name=Agent Hub",
          "-c", "user.email=agent-hub@local.invalid",
          "merge", "--no-ff", "--no-commit", mainCommit,
        ], { cwd: devRoot, timeoutMs: 300_000, lease });
        mergeActive = true;
      } catch (error) {
        if (error?.processTreeStopped === false) throw error;
        const mergeHead = path.resolve(await runGit(["rev-parse", "--git-path", "MERGE_HEAD"], { cwd: devRoot }));
        mergeActive = await access(mergeHead).then(() => true, () => false);
        if (!mergeActive) throw error;
        conflicts = String(await this.#runOwned([
          "diff", "--name-only", "--diff-filter=U", "-z",
        ], { cwd: devRoot, lease })).split("\0").filter(Boolean);
        if (!conflicts.length) throw error;
      }
      const proof = await this.#resolveSnapshotBootstrapConflicts({
        repoRoot, devRoot, snapshot, mainCommit, conflicts, lease,
      });
      const bootstrapTree = await this.#runOwned(["write-tree"], { cwd: devRoot, lease });
      const bootstrapCommit = await this.#runOwned([
        "-c", "user.name=Agent Hub",
        "-c", "user.email=agent-hub@local.invalid",
        "commit-tree", bootstrapTree, "-p", devHeadBefore, "-p", mainCommit,
      ], {
        cwd: devRoot,
        lease,
        input: "merge(agent-hub): incorporate reviewed main ancestry\n",
      });
      await this.#runOwned(["merge", "--abort"], { cwd: devRoot, lease });
      mergeActive = false;
      const mergeTreeOutput = await this.#runOwned([
        "merge-tree", "--write-tree", bootstrapCommit, snapshot.headCommit,
      ], { cwd: repoRoot, timeoutMs: 300_000, lease });
      const resultTree = exactCommitId(mergeTreeOutput.split(/\s+/u)[0], "Task integration tree");
      const snapshotTree = await this.#runOwned(["rev-parse", `${snapshot.headCommit}^{tree}`], {
        cwd: repoRoot, lease,
      });
      if (resultTree !== snapshotTree) {
        throw new Error("Task dev bootstrap result does not match the accepted Task snapshot tree");
      }
      const integrationCommit = await this.#runOwned([
        "-c", "user.name=Agent Hub",
        "-c", "user.email=agent-hub@local.invalid",
        "commit-tree", resultTree, "-p", bootstrapCommit, "-p", snapshot.headCommit,
      ], {
        cwd: repoRoot,
        lease,
        input: "merge(agent-hub): integrate reviewed Task snapshot\n",
      });
      const currentDevCommit = await this.#runOwned(["rev-parse", `refs/heads/${this.devBranch}^{commit}`], {
        cwd: repoRoot, lease,
      });
      if (currentDevCommit !== devHeadBefore) {
        throw new Error(`Task dev bootstrap dev changed from ${devHeadBefore} to ${currentDevCommit}`);
      }
      await this.#revalidateExplicitUpstreamAdoption(adoptionReceipt, lease);
      const recoveryFile = this.#devBootstrapRecoveryFile(repoRoot);
      const recovery = {
        version: 1,
        repositoryRoot: repoRoot,
        devRoot,
        devBranch: this.devBranch,
        oldDevCommit: devHeadBefore,
        mainCommit,
        snapshotCommit: snapshot.headCommit,
        bootstrapProofCommit: proof.commit,
        bootstrapCommit,
        bootstrapTree,
        integrationCommit,
        resultTree,
        createdAt: new Date().toISOString(),
      };
      await mkdir(path.dirname(recoveryFile), { recursive: true });
      await writeFile(recoveryFile, `${JSON.stringify(recovery, null, 2)}\n`, {
        encoding: "utf8", flag: "wx", mode: 0o600,
      });
      await this.#runOwned([
        "update-ref", `refs/heads/${this.devBranch}`, integrationCommit, devHeadBefore,
      ], { cwd: repoRoot, lease });
      await this.#runOwned(["reset", "--hard", integrationCommit], { cwd: devRoot, lease });
      const finalStatus = await this.#runOwned([
        "status", "--porcelain=v1", "-z", "--untracked-files=all",
      ], { cwd: devRoot, lease });
      if (finalStatus) throw new Error("Task dev bootstrap published a dirty managed dev worktree");
      await unlink(recoveryFile);
      return {
        status: "bootstrap_merged",
        integrated: true,
        snapshotIntegrated: true,
        repositoryRoot: repoRoot,
        projectRoot: devRoot,
        branch: this.devBranch,
        mainCommit,
        devHeadBefore,
        bootstrapCommit,
        headCommit: integrationCommit,
        conflicts,
      };
    } catch (error) {
      if (error?.processTreeStopped === false) throw error;
      if (mergeActive) {
        await this.#runOwned(["merge", "--abort"], { cwd: devRoot, lease });
        mergeActive = false;
      }
      const recovered = await this.#recoverDevBootstrapTransaction(repoRoot, devRoot, lease);
      if (recovered?.recovered) {
        return {
          status: "bootstrap_merged",
          integrated: true,
          snapshotIntegrated: true,
          recovered: true,
          repositoryRoot: repoRoot,
          projectRoot: devRoot,
          branch: this.devBranch,
          mainCommit,
          devHeadBefore,
          bootstrapCommit: recovered.record.bootstrapCommit,
          headCommit: recovered.record.integrationCommit,
          conflicts,
        };
      }
      await restore();
      return {
        status: conflicts.length ? "conflict" : "manual_required",
        integrated: false,
        repositoryRoot: repoRoot,
        projectRoot: devRoot,
        branch: this.devBranch,
        mainCommit,
        devHeadBefore,
        headCommit: devHeadBefore,
        conflicts,
        reason: error.message,
      };
    }
  }

  async #processGuards(taskId) {
    const directory = this.#processGuardDirectory(taskId);
    const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
      if (error?.code === "ENOENT") return [];
      throw error;
    });
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => path.join(directory, entry.name));
  }

  async #assertNoProcessTreeGuard(taskId) {
    const guards = await this.#processGuards(taskId);
    if (guards.length) {
      throw new Error(`Task Git admission blocked: unresolved process-tree guard requires operator proof (${guards[0]})`);
    }
  }

  async operationProcessGuard(taskId, operationId) {
    const guards = await Promise.all((await this.#processGuards(taskId))
      .map(file => readFile(file, "utf8").then(JSON.parse, error => {
        if (error?.code === "ENOENT") return null;
        throw error;
      })));
    const exact = guards.filter(guard => guard?.operationTaskId === taskId && guard.operationId === operationId
      && guard.guardId && guard.repositoryRoot);
    if (exact.length !== 1) return null;
    return { guardId: exact[0].guardId, repositoryRoot: exact[0].repositoryRoot };
  }

  async #assertRepositoryProcessTreeClear(repositoryRootValue) {
    return measureTaskOperation("repository-guards", () => this.#assertRepositoryProcessTreeClearTraced(repositoryRootValue));
  }

  async #assertRepositoryProcessTreeClearTraced(repositoryRootValue) {
    const root = path.join(this.dataDir, "task-process-tree-guards");
    const taskDirectories = await readdir(root, { withFileTypes: true }).catch((error) => {
      if (error?.code === "ENOENT") return [];
      throw error;
    });
    const directories = taskDirectories.filter(entry => entry.isDirectory());
    const batchSize = 16;
    for (let offset = 0; offset < directories.length; offset += batchSize) {
      const batch = directories.slice(offset, offset + batchSize);
      const candidates = await Promise.allSettled(batch.map(async directory => {
        for (const file of await this.#processGuards(directory.name)) {
          const guard = await readFile(file, "utf8").then(JSON.parse, () => null);
          if (guard?.scope !== "task" && guard?.repositoryRoot && samePath(guard.repositoryRoot, repositoryRootValue)) {
            return file;
          }
        }
        return null;
      }));
      // Join all reads under the lease and preserve the existing guard order.
      for (const candidate of candidates) {
        if (candidate.status === "rejected") throw candidate.reason;
        const file = candidate.value;
        if (!file) continue;
        const error = new Error(`${CLAIM_REPOSITORY_GUARD_ERROR_PREFIX} (${file})`);
        error.code = "TASK_GIT_REPOSITORY_GUARD_ADMISSION_NO_EFFECT";
        error.taskGitAdmission = {
          version: CLAIM_REPOSITORY_GUARD_NO_EFFECT_VERSION,
          repositoryRoot: canonicalPath(repositoryRootValue),
          guardPath: canonicalPath(file),
        };
        throw error;
      }
    }
  }

  async #beginProcessTreeGuard(taskId, lease, { args, cwd, scope = "repository",
    repositoryRoot: guardRepositoryRoot, native = false, [commandGuardOwnership]: commandOwner = false } = {}, state) {
    if (typeof lease?.assertOwned !== "function") throw new Error("Task Git guard owner lease is required");
    // The public native repository runner and this guard can join the same
    // fresh leaf observation. The launch and completion have their own fences.
    if (commandOwner !== true) await measureTaskOperationAwait("process-guard-lease-await",
      () => commandOwner ? assertInterprocessLeasesOwned(commandOwner, lease) : lease.assertOwned());
    if (state.unresolved) throw state.unresolved;
    const repositoryRoot = await measureTaskOperationAwait("process-guard-identity-await",
      () => repositoryIdentityFromPath(guardRepositoryRoot ?? cwd));
    const guardId = randomUUID();
    const file = path.join(
      this.#processGuardDirectory(taskId),
      `${taskRepositoryKey(repositoryRoot)}.json`,
    );
    await measureTaskOperationAwait("process-guard-mkdir-await",
      () => mkdir(path.dirname(file), { recursive: true }));
    const nativeJob = native ? { ...this.#nativeProcessJob(taskId, guardId), protocol: NAMED_WINDOWS_TASK_JOB } : null;
    if (nativeJob) {
      await mkdir(path.dirname(nativeJob.recordBase), { recursive: true });
      await writeSelectedRecord(nativeJob.recordBase + ".permit", { version: 1, guardId });
    }
    const execution = taskOperationExecution() ?? taskOperationTimingIdentity();
    const record = {
      version: nativeJob ? 2 : 1,
      ...(nativeJob ? { operationId: execution?.operationId ?? null, operationTaskId: execution?.taskId || null,
        jobProtocol: nativeJob.protocol } : {}),
      taskId: normalizedTaskId(taskId),
      guardId,
      ownerId: String(lease.ownerId ?? "unknown"),
      command: nativeJob ? [gitCommandKind(args, args?.[0] === "npm" ? "npm" : "git")]
        : Array.isArray(args) ? args.map(String) : [],
      scope,
      cwd: canonicalPath(cwd),
      repositoryRoot,
      createdAt: new Date().toISOString(),
    };
    try {
      await measureTaskOperationAwait("process-guard-write-await",
        () => nativeJob ? writeSelectedRecord(file, record)
          : writeFile(file, JSON.stringify(record, null, 2) + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 }));
    } catch (error) {
      if (nativeJob) await discardOwnedWindowsTaskProcessProof(nativeJob);
      if (error?.code === "EEXIST") {
        throw new Error(`Task Git admission blocked: unresolved process-tree guard requires operator proof (${file})`);
      }
      throw error;
    }
    let cleared = false;
    return {
      nativeJob,
      clear: async ({ proof } = {}) => {
        if (cleared) return;
        const current = await measureTaskOperationAwait("process-guard-clear-read-await",
          () => readFile(file, "utf8").then(JSON.parse, () => null));
        if (current?.guardId !== guardId) {
          state.unresolved = new Error(`Task Git process-tree guard ownership changed (${file})`);
          throw state.unresolved;
        }
        await measureTaskOperationAwait("process-guard-clear-unlink-await", () => unlink(file));
        cleared = true;
        if (nativeJob) await discardOwnedWindowsTaskProcessProof(nativeJob);
        state.active = null;
        state.lastProof = String(proof ?? "");
      },
      markUnresolved: (error) => {
        state.unresolved = new Error(
          `Task Git process-tree completion is unproven; operator proof required: ${error?.message ?? error}`,
        );
      },
    };
  }

  async withTaskLock(taskId, operation, options = {}) {
    return withInterprocessLocks([this.#taskLock(taskId)], async (lease) => {
      await this.#assertNoProcessTreeGuard(taskId);
      assertTaskOperationExecuting();
      return operation(interruptibleTaskLease(this.#guardedLease(taskId, lease)));
    }, { ...options, signal: taskOperationExecution()?.signal });
  }

  // The existing Git process-tree journal owns both repository computation and
  // the one shared immutable-object writer. A dead lease is not child retirement.
  createNativeObjectStore(input) {
    return this.#createNativeObjectStore(input);
  }

  #createNativeObjectStore(input, guardScope = "repository") {
    const { sourceRoot, lease, store, assertCurrent = async () => {} } = input;
    requiredGuardLease(lease);
    const repositoryRoot = canonicalPath(sourceRoot);
    const poolScope = "repository-native-object-store-sha1";
    let poolOwner = null;
    const objects = new OwnedNativeObjectStore({ dataDir: this.dataDir, ...(store ? { store } : {}),
      assertCurrent: async () => { await (poolOwner ?? lease).assertOwned(); await assertCurrent(); },
      gitAt: (cwd, args, options = {}) => this.#runOwned(args, { ...options, cwd,
        lease: poolOwner ?? lease, guardRepositoryRoot: repositoryRoot, guardScope }),
      withLease: operation => withInterprocessLocks([path.join(this.dataDir, "native-git-objects")], async poolLease => {
        await this.#assertNoProcessTreeGuard(poolScope);
        poolOwner = this.#guardedLease(poolScope, combinedLease(lease, poolLease));
        try { return await withPreparationGitIsolation(this.dataDir, operation, poolOwner, objects, lease); }
        finally { poolOwner = null; }
      }, { signal: taskOperationExecution()?.signal }),
    });
    return objects;
  }

  async recoverDependencyInput({ taskId, taskNumber, registeredProjectRoot, projectRoot, lockfile,
    fingerprint, markerSha256, original }) {
    const id = normalizedTaskId(taskId);
    return this.withTaskLock(id, async lease => {
      const taskRoot = await worktreeRoot(projectRoot);
      const repoRoot = await this.managedRepositoryRoot(projectRoot, { taskId: id, taskNumber });
      if (!repoRoot || !registeredProjectRoot || !samePath(repoRoot, await repositoryRoot(registeredProjectRoot))
          || !samePath(projectRoot, path.join(taskRoot, path.relative(repoRoot, registeredProjectRoot)))) {
        throw new Error("Dependency input recovery requires the original managed project scope");
      }
      const selected = path.resolve(projectRoot, lockfile);
      if (path.isAbsolute(lockfile) || !(await trackedNpmLockfiles(taskRoot, projectRoot)).some(file => samePath(file, selected))) {
        throw new Error("Dependency input recovery requires an exact tracked package-lock.json");
      }
      const dependencyLock = path.join(this.dataDir, "locks", `task-dependencies-${id}-${taskRepositoryKey(repoRoot)}`);
      return withInterprocessLocks([dependencyLock], async dependencyLease => {
        const owner = combinedLease(lease, dependencyLease);
        const [result] = await this.prepareDependencies({ projectRoot, lockfiles: [selected], lease: owner,
          sharedDependencies: this.#sharedDependencies(projectRoot, owner),
          recovery: { fingerprint, markerSha256, original } });
        return result;
      }, { signal: lease.signal });
    });
  }

  #sharedDependencies(sourceRoot, outerLease) {
    return (fingerprint, operation) => {
      if (!/^[a-f0-9]{64}$/u.test(fingerprint)) throw new Error("Exact dependency compatibility required");
      const scope = `repository-deps-${fingerprint}`;
      const root = path.join(this.dataDir, "task-dependency-inputs", fingerprint);
      return withInterprocessLocks([path.join(this.dataDir, "locks", scope)], async lockLease => {
        await this.#assertNoProcessTreeGuard(scope);
        const owner = this.#guardedLease(scope, combinedLease(outerLease, lockLease));
        const lease = { ...owner, beginProcessTreeGuard: context => owner.beginProcessTreeGuard({
          ...context, repositoryRoot: canonicalPath(sourceRoot),
        }) };
        return operation({ root, lease, coveredLease: outerLease });
      }, { signal: taskOperationExecution()?.signal });
    };
  }

  async withNativeRepositoryOwner(input, operation) {
    const { sourceRoot, repositoryRoot, timeoutMs, localWaitTimeoutMs } = input;
    if (typeof operation !== "function") throw new TypeError("Native repository operation is required");
    const source = canonicalPath(sourceRoot), target = canonicalPath(repositoryRoot);
    if (samePath(source, target)) throw new Error("Native consumer must own an independent repository");
    const key = taskRepositoryKey(target), scope = `repository-native-${key}`;
    return withInterprocessLocks([path.join(this.dataDir, "locks", `native-repository-${key}`)], async lockLease => {
      await this.#assertNoProcessTreeGuard(scope);
      // The consumer only reads the source object database. Its writes and
      // interrupted subprocesses belong to its independently locked target.
      const owner = this.#guardedLease(scope, lockLease);
      const lease = { ...owner, guardScope: "task",
        beginProcessTreeGuard: context => owner.beginProcessTreeGuard({
          ...context, repositoryRoot: target,
        }) };
      nativeRepositoryGuards.add(lease.beginProcessTreeGuard);
      return operation({ lease,
        objects: this.#createNativeObjectStore({ sourceRoot: source, lease }, "task"),
        gitAt: (cwd, args, options = {}) => this.#runOwned(args, { ...options, cwd,
          lease, guardRepositoryRoot: target }),
      });
    }, { timeoutMs, localWaitTimeoutMs, signal: taskOperationExecution()?.signal });
  }

  storageRetentionOwner({ taskBoard, isStopping, readGeneration } = {}) {
    const runtimeRoot = path.dirname(this.dataDir);
    const assertSourceUnpinned = root => assertNativeCaptureNotSourcePinned(runtimeRoot, root, { readGeneration });
    const readClaimCustodyNamespace = id => this.readClaimCustodyNamespace(id);
    const tasks = { list: () => taskBoard.retentionTasks() };
    const automaticOwner = (candidate, capture, action) =>
      this.#withAutomaticNativeDisposal(candidate, capture, { taskBoard, tasks, runtimeRoot,
        readClaimCustodyNamespace, isStopping, assertSourceUnpinned }, action);
    return new NativeMergeTransportRetention({ dataDir: this.dataDir, taskBoard, taskGitWorkspaces: this,
      automaticOwner, disposalPorts: { taskBoard: tasks, assertSourceUnpinned, readClaimCustodyNamespace, recordTiming: this.recordTiming },
      isStopping, readGeneration, gitAt: (cwd, args, options = {}) => this.#runOwned(args, {
        ...options, cwd, guardRepositoryRoot: cwd, timeoutMs: 60_000,
      }) });
  }

  async #withAutomaticNativeDisposal(candidate, capture, ports, action) {
    const { taskBoard, tasks, runtimeRoot, isStopping, assertSourceUnpinned, readClaimCustodyNamespace } = ports;
    const repository = path.join(capture.root, "repository");
    const missing = error => { if (error.code === "ENOENT") return null; throw error; };
    const consume = (projectRoot, taskLease, prove) => this.#withClearDevLock(projectRoot, taskLease, devLease =>
      this.withNativeRepositoryOwner({ sourceRoot: projectRoot, repositoryRoot: repository, timeoutMs: 250 }, scope =>
        withRuntimeInstallationLease(runtimeRoot, async installation => {
          const assertOwned = async () => {
            await devLease.assertOwned();
            await scope.lease.assertOwned();
            await installation.assertOwned();
            if (isStopping?.()) throw Error("Automatic native disposal owner stopping");
          };
          await assertOwned();
          await this.#assertRepositoryProcessTreeClear(repository);
          await assertTechnicalGroupProcessQuiescent(capture.root);
          const block = await this.#integrationBlockFile(projectRoot);
          if (await lstat(block).catch(missing)) throw Error("Native dev recovery is still present");
          const saved = await prove(devLease);
          const current = async () => {
            await assertOwned();
            const latest = await readAutomaticNativeCapture(this.dataDir, candidate);
            if (latest.sha256 !== capture.sha256 || await lstat(block).catch(missing)
                || !capture.sync && taskBoard.task(capture.identity.taskId)?.revision !== saved.taskRevision) {
              throw Error("Automatic native source authority changed");
            }
            const graph = await assertDisposalUnreachable({ target: capture.target, dataDir: this.dataDir,
              runtimeRoot, taskBoard: tasks, owningRepository: projectRoot, readClaimCustodyNamespace,
              localUserRoot: process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "AgentHub") : null });
            await assertSourceUnpinned(capture.target);
            await assertOwned();
            return { ...graph, capture: { sha256: latest.sha256, open: false }, original: saved };
          };
          const deadDependencyTarget = process.platform === "win32" && !capture.sync
            ? path.join(this.dataDir, "task-worktrees", capture.identity.taskId, taskRepositoryKey(projectRoot), "AgentHub", "node_modules")
            : null;
          return action({ current, deadDependencyTarget, withSharedGitLease: effect => scope.objects.withLease(async () => {
            await assertOwned();
            return effect();
          }) });
        }, { timeoutMs: 250 })), { timeoutMs: 250 });
    if (capture.sync) {
      const { identity, state } = capture;
      if (!path.isAbsolute(identity.repositoryRoot ?? "") || identity.devBranch !== this.devBranch
          || typeof identity.operationId !== "string" || !identity.operationId) throw Error("Sync original repository unavailable");
      const projectRoot = canonicalPath(identity.repositoryRoot);
      return consume(projectRoot, null, async lease => {
        const target = completedAgreedMainSyncTarget(state, identity, this.devBranch);
        const git = args => this.#runOwned(["--no-lazy-fetch", "--no-replace-objects", ...args], { cwd: projectRoot, lease });
        if (await git(["rev-parse", `${target.commit}^{tree}`]) !== target.tree) throw Error("Sync result tree differs");
        await git(["merge-base", "--is-ancestor", target.commit, `refs/heads/${this.devBranch}`]);
        await git(["merge-base", "--is-ancestor", identity.publishedRevision, target.commit]);
        return { operationId: identity.operationId, result: target.readback };
      });
    }
    return this.withTaskLock(capture.identity.taskId, async taskLease => {
      const task = taskBoard.task(capture.identity.taskId);
      if (task?.status !== "done" || task.workflowStatus !== "done" || !task.completedAt || !task.gitReferences?.length) {
        throw Error("Conflicted capture still belongs to open Task work");
      }
      const roots = [...new Set(task.gitReferences.map(ref => canonicalPath(ref.projectRoot)))];
      let projectRoot;
      for (const root of roots) {
        if ((await this.#legacyCloseIntegrateCaptures(task.id, [root])).includes(candidate.captureId)) {
          if (projectRoot) throw Error("Conflicted capture has ambiguous Task ownership");
          projectRoot = root;
        }
      }
      if (!projectRoot) throw Error("Conflicted capture has no canonical Integrate original");
      return consume(projectRoot, taskLease, async () => {
        const publication = await this.cleanupPreview(task.id, {
          gitReferences: task.gitReferences, squashAbsorbedBy: task.squashAbsorbedBy,
        });
        if (publication.dirty || publication.unpublished.length || !publication.gitReferences.length
            || publication.gitReferences.some(ref => !ref.published || !ref.publishedRevision || !ref.publicationGeneration)) {
          throw Error("Conflicted capture lacks published Task result");
        }
        return { taskId: task.id, taskRevision: task.revision,
          results: publication.gitReferences.map(({ projectRoot, resultCommit }) => ({ projectRoot, resultCommit })) };
      });
    }, { timeoutMs: 250 });
  }

  artifactRetentionOwner({ taskBoard, isStopping, readGeneration, store } = {}) {
    const runtimeRoot = path.dirname(this.dataDir);
    const owner = new TaskGitArtifactRetention({ dataDir: this.dataDir, taskBoard, store, isStopping,
      recordTiming: this.recordTiming, readClaimCustodyNamespace: id => this.readClaimCustodyNamespace(id),
      assertSourceUnpinned: repository => assertNativeCaptureNotSourcePinned(runtimeRoot, repository, { readGeneration }),
      withOwnedArtifact: (candidate, action) => this.withTaskLocks([candidate.taskId], taskLease => {
        const artifact = path.join(this.taskWorktreesRoot, candidate.taskId, candidate.repositoryKey, ...candidate.relativePath.split("/"));
        return this.withNativeRepositoryOwner({ sourceRoot: candidate.repositoryRoot, repositoryRoot: artifact }, scope =>
          withRuntimeInstallationLease(runtimeRoot, installation => {
            const lease = { ...scope.lease, assertOwned: async () => {
              await taskLease.assertOwned(); await scope.lease.assertOwned(); await installation.assertOwned();
            } };
            return action({ lease, objects: this.createNativeObjectStore({ sourceRoot: candidate.repositoryRoot, lease, store }),
              assertArtifactQuiescent: () => this.#assertRepositoryProcessTreeClear(artifact),
              git: (args, options = {}) => scope.gitAt(artifact,
                ["--no-optional-locks", "--no-lazy-fetch", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args], options),
              readSourceReference: branch => scope.gitAt(candidate.repositoryRoot,
                ["--no-optional-locks", "rev-parse", "--verify", `refs/heads/${branch}^{commit}`]),
            });
          }));
      }, { timeoutMs: 250 }),
    });
    owner.disposal = new TechnicalArtifactDisposal({ dataDir: this.dataDir,
      taskBoard: { list: () => taskBoard.retentionTasks() }, store: owner.store, isStopping,
      recordTiming: this.recordTiming, readClaimCustodyNamespace: id => this.readClaimCustodyNamespace(id),
      assertSourceUnpinned: (root, preparedRuntimeSources) =>
        assertNativeCaptureNotSourcePinned(runtimeRoot, root, { readGeneration, preparedRuntimeSources }),
      withOwnedGroup: (candidate, target, action) => {
        const consume = taskLease => this.withNativeRepositoryOwner({ sourceRoot: candidate.repositoryRoot, repositoryRoot: target }, scope =>
          withRuntimeInstallationLease(runtimeRoot, installation => action({
            lease: { assertOwned: async () => {
              await taskLease?.assertOwned(); await scope.lease.assertOwned(); await installation.assertOwned();
            } },
            assertQuiescent: async () => {
              await this.#assertRepositoryProcessTreeClear(target);
              await assertTechnicalGroupProcessQuiescent(target);
            },
            withSharedGitLease: effect => scope.objects.withLease(async () => {
              await scope.lease.assertOwned(); await installation.assertOwned();
              return effect();
            }),
            assertOpenCaptureClean: async () => {
              if (await scope.gitAt(target, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain", "--untracked-files=normal"])) {
                throw Error("Open Task native copy has uncommitted work");
              }
            },
          })));
        const relative = path.relative(this.taskWorktreesRoot, target).split(path.sep);
        return candidate.category === "task-ignored-wip"
          ? this.withTaskLocks([relative[0]], consume, { timeoutMs: 250 }) : consume(null);
      },
    });
    return owner;
  }

  async withTaskLocks(taskIds, operation, { guardTaskId = null, ...options } = {}) {
    const ids = [...new Set((taskIds ?? []).map(normalizedTaskId))].sort();
    if (!ids.length) throw new Error("Task Git lock set is required");
    const guardedTaskId = normalizedTaskId(guardTaskId ?? ids[0]);
    if (!ids.includes(guardedTaskId)) throw new Error("Task Git guard owner must be in the lock set");
    return withInterprocessLocks(ids.map((taskId) => this.#taskLock(taskId)), async (lease) => {
      for (const taskId of ids) await this.#assertNoProcessTreeGuard(taskId);
      assertTaskOperationExecuting();
      return operation(interruptibleTaskLease(this.#guardedLease(guardedTaskId, lease)));
    }, { ...options, signal: taskOperationExecution()?.signal });
  }

  async withTaskRecoveryLock(taskId, operation, options = {}) {
    return withInterprocessLocks(
      [this.#taskLock(taskId)],
      (lease) => operation(this.#guardedLease(taskId, lease)),
      options,
    );
  }

  async withTaskRepositoryRecoveryLock(taskId, projectRoot, taskLease, operation) {
    await requiredGuardLease(taskLease).assertOwned();
    return this.#withDevLock(await repositoryRoot(projectRoot), taskLease, operation);
  }

  async withOrdinaryTestRepository(params, operation) {
    const { taskId, projectRoot, lease, operationId } = params;
    await requiredGuardLease(lease).assertOwned();
    const root = this.#claimNamespace(normalizedTaskId(taskId))?.source.repositoryRoot ?? await repositoryRoot(projectRoot);
    const finish = (snapshot = null, stage = null) => this.#withDevLock(root, lease, owner => {
      const cutoverLease = { ...owner, [ordinaryTestCutover]: stage?.composition ? stage : {} };
      return measureTaskOperation("test-dev-owned", () => operation(cutoverLease, () =>
        this.snapshotAndMergeOwned({ ...params, lease: cutoverLease, [ordinaryTestPreparation]: { snapshot, stage } })));
    });
    if (params.expectedResultReferences?.length || params.deferredResult
        || await this.pendingNativeIntegrationOwned({ taskId, projectRoot: root, operationId, lease })) {
      // Prior result reuse and original recovery keep their exact owner path.
      return finish();
    }

    await this.#assertTaskReleaseWait(taskId, root, { allowIntegratedDependency: true });
    const snapshot = await this.snapshotOwned({ ...params, [ordinaryTestSnapshot]: true });
    if (!snapshot.changedFiles.length) return finish(snapshot);
    const file = this.#nativeIntegrationFile(taskId, root, operationId);
    let recorded = false;
    for (;;) {
      assertTaskOperationExecuting();
      const reader = { ...lease, guardScope: "task" };
      const proof = {};
      const record = await measureTaskOperation("test-dev-inputs", async () => {
        params.validateOrdinaryTask?.();
        const devRoot = await worktreeForBranch(root, this.devBranch);
        const headCommit = await gitMaybe(["rev-parse", "--verify", `refs/heads/${this.devBranch}^{commit}`], { cwd: root });
        const dev = devRoot && pathInside(this.devWorktreesRoot, devRoot) && headCommit
          ? { projectRoot: devRoot, headCommit, mainCommit: await localMainCommit(root) }
          : await this.prepareDev(root, { lease });
        if (await gitMaybe(["merge-base", "--is-ancestor", dev.mainCommit, dev.headCommit], { cwd: root }) === null) {
          throw new TaskGitHistoryRejectedError(
            `managed dev ${dev.headCommit} does not contain accepted local main ${dev.mainCommit}; continue its original main synchronization`,
          );
        }
        await this.#importCustodySnapshotOwned(snapshot, reader);
        const captured = await this.#prepareNativeIntegrationRecord(snapshot, dev, { operationId, lease: reader, proof });
        // Stop or restart before cutover keeps the original bound to its private stage.
        await lease.assertOwned();
        await mkdir(path.dirname(file), { recursive: true });
        const intent = { ...captured, detachedOrdinaryTest: true };
        if (recorded) await this.#replaceNativeIntegrationRecord(file, intent);
        else await writeSelectedRecord(file, intent);
        recorded = true;
        return captured;
      });
      const stageRoot = this.#nativeIntegrationStaging(record).root;
      const stage = await measureTaskOperation("test-detached-stage", async () => {
        try {
          const direct = await prepareNativeGitObjects({
            git: (args, options = {}) => this.#runOwned(args, { ...options, cwd: root, lease: reader,
              guardRepositoryRoot: root, timeoutMs: 300_000 }),
            baseCommit: record.before,
            tasks: [{ taskId, baseCommit: snapshot.baseCommit, resultCommit: snapshot.headCommit }],
            identity: this.#nativeIntegrationStaging(record).identity,
          });
          if (direct) {
            return { root, record, composition: { ...direct, root }, proof, direct: true };
          }
          const composition = await this.#nativeIntegrationComposition(record, lease, { ordinaryStage: "detached" });
          const journal = await readFile(path.join(stageRoot, "merge.json"));
          // Import only immutable objects. Fetch does not write FETCH_HEAD or any branch.
          await this.#runOwned(["fetch", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance",
            composition.root, composition.head], { cwd: root, lease: reader, timeoutMs: 300_000 });
          const stage = { root: stageRoot, record, composition, journal, proof };
          await this.#assertOrdinaryTestStage(record, stage);
          return stage;
        } catch (error) {
          // Only the current dev owner can admit this capture as a Task conflict.
          if (error.code !== "RELEASE_NATIVE_MERGE_CONFLICT") throw error;
          proof.detachedConflict = true;
          return { root: stageRoot, record, proof };
        }
      });
      try {
        return await finish(snapshot, stage);
      } catch (error) {
        if (error !== staleOrdinaryTestStage) throw error;
        recordTaskOperationTiming("test-detached-stage-stale");
      }
    }
  }

  async #integrateBaseAdvisory(snapshot, lease) {
    const root = snapshot.repositoryRoot;
    const git = (args, options = {}) => this.#runOwned(args, { ...options, cwd: root, lease });
    const publication = await this.readPublication();
    const baseline = publicationStateRepositories(publication ?? {}).find(entry => samePath(entry.root, root));
    const published = baseline?.revision ?? await localMainCommit(root);
    if (snapshot.baseCommit === published) return null;
    const currentBase = await projectTaskSource(git, published) ?? published;
    if (snapshot.baseCommit === currentBase) return null;
    return {
      code: "TASK_INTEGRATE_BASE_BEHIND",
      taskBaseCommit: snapshot.baseCommit,
      publishedMainCommit: published,
      message: "Published main has advanced since this Task's base. Review the base changes and use Task Rebase (hub_task_rebase) if needed.",
    };
  }

  #guardedLease(scopeId, lease) {
    const id = normalizedTaskId(scopeId);
    const state = { unresolved: null, active: null, lastProof: null };
    return {
      ...lease,
      taskId: id,
      assertOwned: () => measureTaskOperation("lease-assert", async () => {
        await lease.assertOwned();
        if (state.unresolved) throw state.unresolved;
      }, { detail: true }),
      beginProcessTreeGuard: (context) => measureTaskOperation("process-guard", () => this.#beginProcessTreeGuard(id, lease, context, state), { detail: true }),
    };
  }

  async #withDevLock(repoRoot, outerLease, operation, { timeoutMs, localWaitTimeoutMs } = {}) {
    const repoKey = taskRepositoryKey(repoRoot);
    if (outerLease?.repositoryLockKeys?.has?.(repoKey)) {
      await outerLease.assertOwned();
      return operation(outerLease);
    }
    const devLock = path.join(this.dataDir, "locks", `task-git-dev-${repoKey}`);
    return withInterprocessLocks([devLock], async (devLease) => {
      const lease = outerLease
        ? combinedLease(outerLease, devLease, { repositoryKey: repoKey })
        : this.#guardedLease(`repository-${repoKey}`, devLease);
      if (!outerLease) lease.repositoryLockKeys = new Set([repoKey]);
      return operation(lease);
    }, { timeoutMs, localWaitTimeoutMs, signal: taskOperationExecution()?.signal });
  }

  async assertNoProcessTreeGuardOwned(taskId, { lease } = {}) {
    await requiredGuardLease(lease).assertOwned();
    await this.#assertNoProcessTreeGuard(taskId);
  }

  async withTaskRecoveryLocks(taskIds, operation, { guardTaskId = null, ...options } = {}) {
    const ids = [...new Set((taskIds ?? []).map(normalizedTaskId))].sort();
    if (!ids.length) throw new Error("Task Git recovery lock set is required");
    const guardedTaskId = normalizedTaskId(guardTaskId ?? ids[0]);
    if (!ids.includes(guardedTaskId)) throw new Error("Task Git recovery guard owner must be in the lock set");
    return withInterprocessLocks(
      ids.map((taskId) => this.#taskLock(taskId)),
      (lease) => operation(this.#guardedLease(guardedTaskId, lease)),
      options,
    );
  }

  async #withClearDevLock(repoRoot, outerLease, operation, { publishedSyncRecovery = false, timeoutMs } = {}) {
    const repositoryRootValue = canonicalPath(repoRoot);
    return this.#withDevLock(repositoryRootValue, outerLease, async (lease) => {
      await this.#assertRepositoryProcessTreeClear(repositoryRootValue);
      const block = await readFile(await this.#integrationBlockFile(repositoryRootValue), "utf8")
        .then(JSON.parse, error => { if (error.code === "ENOENT") return null; throw error; });
      if (block?.publishedDevSync && !publishedSyncRecovery) {
        throw new Error("Published dev synchronization requires its original native effect readback");
      }
      return operation(lease);
    }, { timeoutMs });
  }

  async claimAdmissionNoEffectEvidence(params = {}) {
    const { taskId, projectRoot, operationId = null, error } = params;
    const id = normalizedTaskId(taskId);
    // Only this invocation's live read-only discovery boundary issues the proof.
    // Do not rerun discovery on the invalid root or infer it from error text.
    const sourceAdmission = this.#claimSourceAdmissionErrors.get(error);
    if (sourceAdmission && sourceAdmission.taskId === id && sourceAdmission.operationId === operationId
        && samePath(sourceAdmission.projectRoot, projectRoot)) return sourceAdmission;
    const repositoryRootValue = await repositoryIdentityFromPath(projectRoot);
    const lockAdmission = this.#claimLockAdmissionErrors.get(error);
    if (lockAdmission && lockAdmission.taskId === id && lockAdmission.operationId === operationId
        && samePath(lockAdmission.repositoryRoot, repositoryRootValue)) return lockAdmission;
    const message = String(error?.message ?? error ?? "");
    const currentPrefix = `${CLAIM_REPOSITORY_GUARD_ERROR_PREFIX} (`;
    const legacyPrefix = `mutation effect is not authoritatively disproved: ${currentPrefix}`;
    const prefix = message.startsWith(legacyPrefix) ? legacyPrefix : currentPrefix;
    if (!message.startsWith(prefix) || !message.endsWith(")")) return null;
    const guardPath = canonicalPath(message.slice(prefix.length, -1));
    const guardsRoot = canonicalPath(path.join(this.dataDir, "task-process-tree-guards"));
    if (!pathInside(guardsRoot, guardPath)) return null;
    const relative = path.relative(guardsRoot, guardPath);
    const segments = relative.split(path.sep);
    const repositoryKey = taskRepositoryKey(repositoryRootValue);
    const repositoryKeys = new Set([repositoryKey, taskRepositoryKey(projectRoot)]);
    if (segments.length !== 2
      || normalizedTaskId(segments[0]) === id
      || !repositoryKeys.has(segments[1].replace(/\.json$/u, ""))) return null;
    if (error instanceof Error) {
      if (error.code !== "TASK_GIT_REPOSITORY_GUARD_ADMISSION_NO_EFFECT") return null;
      const admission = error.taskGitAdmission;
      if (admission?.version !== CLAIM_REPOSITORY_GUARD_NO_EFFECT_VERSION
        || !samePath(admission.repositoryRoot, repositoryRootValue)
        || !samePath(admission.guardPath, guardPath)) return null;
    } else if (prefix !== legacyPrefix) {
      return null;
    }
    return {
      version: prefix === legacyPrefix
        ? LEGACY_CLAIM_REPOSITORY_GUARD_NO_EFFECT_VERSION
        : CLAIM_REPOSITORY_GUARD_NO_EFFECT_VERSION,
      taskId: id,
      repositoryRoot: repositoryRootValue,
      repositoryKey,
      guardTaskId: normalizedTaskId(segments[0]),
      guardPath,
    };
  }

  #nativeProcessJob(taskId, guardId) {
    return { guardId, recordBase: this.#processRecoveryFile(taskId, "native-" + guardId) };
  }

  async #cancelledNativeRecoveryReceipts(taskId, operationId) {
    const root = path.join(this.dataDir, "task-process-tree-recoveries");
    const entries = await readdir(root, { withFileTypes: true })
      .catch(error => { if (error.code === "ENOENT") return []; throw error; });
    const receipts = [];
    for (const entry of entries) {
      const scope = entry.name;
      if (!entry.isDirectory() || (scope !== taskId && !scope.startsWith("repository-"))) continue;
      const dir = path.join(root, scope);
      const files = await readdir(dir, { withFileTypes: true }).catch(error => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      for (const file of files) {
        if (!file.isFile() || !/^[a-f0-9]{64}\.json$/u.test(file.name)) continue;
        const receipt = await readFile(path.join(dir, file.name), "utf8").then(JSON.parse).catch(error => {
          if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
          throw error;
        });
        const guard = receipt?.guard;
        if (receipt?.version !== 2 || guard?.version !== 2 || guard.operationId !== operationId
          || (scope === taskId ? (guard.operationTaskId ?? taskId) !== taskId : guard.operationTaskId !== taskId)) continue;
        if (guard.taskId !== scope || receipt.taskId !== scope || guard.guardId !== receipt.guardId
          || typeof guard.guardId !== "string" || !nativeGuardId.test(guard.guardId)
          || typeof guard.repositoryRoot !== "string" || !path.isAbsolute(guard.repositoryRoot)
          || !samePath(guard.repositoryRoot, receipt.repositoryRoot)
          || (scope !== taskId && !repositoryGitGuardOwner(scope, guard.repositoryRoot))
          || file.name !== path.basename(this.#processRecoveryFile(scope, guard.guardId))
          || !nativeGuardRecoveryProofMatches(guard, receipt.proof)) {
          throw new Error("Task Git process-tree recovery evidence identity changed");
        }
        receipts.push({ recovered: true, reused: true, guard, proof: receipt.proof });
      }
    }
    return receipts;
  }

  async recoverCancelledProcessTreeGuardsOwned(taskId, { operationId, lease } = {}) {
    await requiredGuardLease(lease).assertOwned();
    const directories = await readdir(path.join(this.dataDir, "task-process-tree-guards"), { withFileTypes: true })
      .catch(error => { if (error.code === "ENOENT") return []; throw error; });
    const id = normalizedTaskId(taskId);
    for (const directory of directories.filter(entry => entry.isDirectory())) {
      for (const file of await this.#processGuards(directory.name)) {
        const guard = await readFile(file, "utf8").then(JSON.parse).catch(error => {
          if (error.code === "ENOENT" || (directory.name !== id && error instanceof SyntaxError)) return null;
          throw error;
        });
        if (guard?.version !== 2 || guard.operationId !== operationId || !guard.repositoryRoot
          || (directory.name !== id && guard.operationTaskId !== id)) continue;
        await this.recoverProcessTreeGuard(taskId, {
          repositoryRoot: guard.repositoryRoot, guardId: guard.guardId, operationId,
          guardOwner: directory.name, lease,
        });
      }
    }
    const receipts = await this.#cancelledNativeRecoveryReceipts(id, operationId);
    await lease.assertOwned();
    return receipts;
  }

  async readCancelledNativeTestOwned(taskId, { projectRoot, operationId, lease } = {}) {
    const root = await repositoryRoot(projectRoot).catch(error => {
      if (/not a git repository/iu.test(String(error.message))) return null;
      throw error;
    });
    if (!root) return null;
    return this.#withDevLock(root, lease, async owned => {
      const intent = await this.pendingNativeIntegrationOwned({ taskId, projectRoot: root, operationId, lease: owned });
      if (!intent?.target) return null;
      const resultRef = this.#custodyResultRef(taskId, taskRepositoryKey(root));
      const [dev, result] = await Promise.all([
        gitMaybe(["rev-parse", "--verify", "refs/heads/" + this.devBranch + "^{commit}"], { cwd: root }),
        gitMaybe(["rev-parse", "--verify", resultRef + "^{commit}"], { cwd: root }),
      ]);
      await owned.assertOwned();
      return { operationId, dev, result, expectedDev: intent.target, expectedResult: intent.snapshot.headCommit,
        matchesIntent: dev === intent.target && result === intent.snapshot.headCommit };
    });
  }

  async recoverSelectedRepositoryGitGuard(original, { idleOnly = false, readbackOnly = false } = {}) {
    const { taskId, repositoryRoot, guardId, guardOwner, operationId = null, selection } = original ?? {};
    if (taskId != null) throw new TypeError("Select a repository Git guard without a Task");
    const result = await this.recoverProcessTreeGuard(null, {
      repositoryRoot, guardId, guardOwner, operationId, selection, idleOnly, readbackOnly,
    });
    if (!result) return null;
    return { state: "git-guard-released", operationId, guardId, retirement: result.proof.kind, reused: result.reused };
  }

  async recoverProcessTreeGuard(taskId, {
    repositoryRoot: root, guardId, proof, operationId = null, guardOwner = normalizedTaskId(taskId), lease = null,
    selection = null, idleOnly = false, readbackOnly = false,
  } = {}) {
    const repositoryOnly = taskId === null;
    if (readbackOnly && !repositoryOnly) throw new TypeError("Select a repository Git guard without a Task");
    if (repositoryOnly && (!path.isAbsolute(root ?? "") || !/^[a-f0-9]{64}$/u.test(selection ?? ""))) {
      throw new Error("Git recovery requires the exact repository and selected guard");
    }
    const repositoryRoot = canonicalPath(root);
    const task = repositoryOnly ? null : normalizedTaskId(taskId);
    const shared = guardOwner !== task;
    if (shared && !repositoryOnly && !operationId) throw new Error("Task Git recovery requires exact original operation");
    const sharedOwner = shared ? repositoryGitGuardOwner(guardOwner, repositoryRoot) : null;
    if (shared && !sharedOwner) throw new Error("Task Git recovery has no exact guarded scope owner");
    const dev = sharedOwner?.startsWith("task-git-dev-");
    const scopeLock = shared && !dev ? path.join(this.dataDir,
      sharedOwner === "native-git-objects" ? "" : "locks", sharedOwner) : null;
    const recoverUnderOwner = async (combined) => {
      if (!readbackOnly) await combined.assertOwned();
      const file = path.join(
        this.#processGuardDirectory(guardOwner),
        `${taskRepositoryKey(repositoryRoot)}.json`,
      );
      const recoveryFile = this.#processRecoveryFile(guardOwner, guardId);
      if (repositoryOnly) {
        await assertPlainIsolationPath(path.dirname(file));
        await assertPlainIsolationPath(path.dirname(recoveryFile));
        const info = await lstat(file).catch(error => {
          if (error?.code === "ENOENT") return null;
          throw error;
        });
        if (info && (!info.isFile() || info.isSymbolicLink())) throw new Error("Selected Git guard is not a regular file");
      }
      const priorRecovery = await readFile(recoveryFile, "utf8").then(JSON.parse, (error) => {
        if (error?.code === "ENOENT") return null;
        throw error;
      });
      if (readbackOnly && !priorRecovery) return null;
      const guardBytes = await readFile(file).catch(error => {
        if (error?.code === "ENOENT") return null;
        throw error;
      });
      const changed = repositoryOnly && guardBytes && createHash("sha256").update(guardBytes).digest("hex") !== selection;
      const guard = guardBytes && !changed ? JSON.parse(guardBytes) : null;
      const guardIdentity = value => value?.taskId === guardOwner
        && samePath(value.repositoryRoot, repositoryRoot)
        && (!shared || (value.operationTaskId ?? null) === task)
        && typeof guardId === "string" && nativeGuardId.test(guardId)
        && value.guardId === guardId && (repositoryOnly
          ? (value.operationId ?? null) === operationId : !operationId || value.operationId === operationId);
      const nativeGuardIdentity = value => value?.version === 2 && guardIdentity(value);
      const repositoryGuardIdentity = value => (value?.version === 2 || (value?.version === 1 && operationId === null))
        && guardIdentity(value);
      const exactPriorRecovery = () => {
        const guardCreatedAtMs = Date.parse(String(priorRecovery?.proof?.guardCreatedAt ?? ""));
        const storedGuardCreatedAtMs = Date.parse(String(priorRecovery?.guard?.createdAt ?? ""));
        const bootTimeMs = Date.parse(String(priorRecovery?.proof?.systemBootTime ?? ""));
        const verifiedAtMs = Date.parse(String(priorRecovery?.proof?.verifiedAt ?? ""));
        const executablePath = String(priorRecovery?.proof?.executablePath ?? "").trim();
        const summary = String(priorRecovery?.proof?.summary ?? "").trim();
        const exactGuard = priorRecovery?.guard && (
          !guard || JSON.stringify(priorRecovery.guard) === JSON.stringify(guard)
        );
        return priorRecovery?.version === 1
          && priorRecovery.guardId === String(guardId ?? "").trim()
          && priorRecovery.taskId === (repositoryOnly ? guardOwner : task)
          && (!repositoryOnly || (priorRecovery.selection === selection && repositoryGuardIdentity(priorRecovery.guard)))
          && samePath(priorRecovery.repositoryRoot, repositoryRoot)
          && exactGuard
          && priorRecovery.proof?.kind === "system-restart-after-guard"
          && priorRecovery.proof?.source === "Win32_OperatingSystem.LastBootUpTime"
          && Number.isFinite(guardCreatedAtMs)
          && Number.isFinite(storedGuardCreatedAtMs)
          && guardCreatedAtMs === storedGuardCreatedAtMs
          && Number.isFinite(bootTimeMs)
          && bootTimeMs > guardCreatedAtMs
          && Number.isFinite(verifiedAtMs)
          && summary.length > 0
          && summary.length <= 1_000
          && !summary.includes("\0")
          && isTrustedWindowsPowerShellPath(executablePath);
      };
      const finish = (recovery, reused) => ({
          recovered: true,
          reused,
          guard: recovery.guard,
          proof: recovery.proof,
      });
      const exactNativeRecovery = priorRecovery?.version === 2
        && nativeGuardIdentity(priorRecovery.guard)
        && (!repositoryOnly || priorRecovery.selection === selection)
        && (!guard || JSON.stringify(guard) === JSON.stringify(priorRecovery.guard))
        && priorRecovery.taskId === guardOwner && priorRecovery.guardId === guardId
        && samePath(priorRecovery.repositoryRoot, repositoryRoot)
        && nativeGuardRecoveryProofMatches(priorRecovery.guard, priorRecovery.proof);
      if (readbackOnly) {
        if (!exactPriorRecovery() && !exactNativeRecovery) return null;
        // A recovery receipt is written before unlink. The original guard must
        // already be gone. A successor at the same path belongs to its own command.
        const currentId = guardBytes ? (guard ?? JSON.parse(guardBytes))?.guardId : null;
        return !guardBytes || (nativeGuardId.test(currentId ?? "") && currentId !== guardId)
          ? finish(priorRecovery, true) : null;
      }
      if (!guard) {
        if (!exactPriorRecovery() && !exactNativeRecovery) {
          if (changed) throw new Error("Git recovery selection changed");
          throw new Error("Task Git process-tree recovery evidence does not match the recovery request");
        }
        return finish(priorRecovery, true);
      }
      if (
        !guard?.guardId
        || (repositoryOnly ? !repositoryGuardIdentity(guard) : guard.version === 2 && !nativeGuardIdentity(guard))
        || guard.guardId !== String(guardId ?? "").trim()
        || guard.taskId !== guardOwner
        || !samePath(guard.repositoryRoot, repositoryRoot)
      ) {
        throw new Error("Task Git process-tree guard identity does not match the recovery request");
      }
      if (priorRecovery) {
        if (!exactPriorRecovery() && !exactNativeRecovery) {
          throw new Error("Task Git process-tree recovery evidence identity changed");
        }
        await combined.assertOwned();
        await this.removeProcessGuard(file);
        if (exactNativeRecovery) await discardOwnedWindowsTaskProcessProof(this.#nativeProcessJob(guardOwner, guardId));
        return finish(priorRecovery, true);
      }
      const pendingRetirement = cause => Object.assign(new Error(
        "Task Git guard retained: exact Windows Job retirement evidence is missing or incomplete", { cause }), {
        code: "TASK_GIT_WINDOWS_JOB_RETIREMENT_PENDING",
      });
      if (nativeGuardIdentity(guard) && (repositoryOnly || proof?.kind !== "system-restart-after-guard")) {
        const job = { ...this.#nativeProcessJob(guardOwner, guardId), protocol: guard.jobProtocol };
        let completion = await readOwnedWindowsTaskProcessProof(job);
        await combined.assertOwned();
        const permit = completion ? null : await fenceOwnedWindowsTaskLaunch(job);
        if (!completion && !permit && !idleOnly) {
          completion = await stopLegacyWindowsTaskJob(job, () => combined.assertOwned());
        }
        const retirement = completion || permit ? null : await retireNamedWindowsTaskJob(job, { idleOnly });
        if (completion || permit || retirement) {
          const recovery = { version: 2, taskId: guard.taskId, guardId, repositoryRoot, guard,
            ...(repositoryOnly ? { selection } : {}),
            proof: { ...(completion ? { kind: "windows-owned-job-retired", completion }
              : permit ? { kind: "windows-owned-job-fenced-before-execution", permit }
                : { kind: "windows-owned-job-retired-without-result", retirement }), verifiedAt: new Date().toISOString() } };
          await combined.assertOwned();
          await writeSelectedRecord(recoveryFile, recovery);
          await combined.assertOwned();
          await this.removeProcessGuard(file);
          await discardOwnedWindowsTaskProcessProof(job);
          return finish(recovery, false);
        }
        if (!repositoryOnly || guard.jobProtocol != null) throw pendingRetirement();
      }
      if (!repositoryOnly && (proof?.kind !== "system-restart-after-guard" || proof?.confirmed !== true)) {
        throw new Error("Task Git guard recovery requires a trusted system restart after guard creation");
      }
      const summary = repositoryOnly ? "Windows boot postdates the selected repository Git guard"
        : String(proof?.summary ?? "").trim();
      if (!summary || summary.length > 1_000 || summary.includes("\0")) {
        throw new Error("Task Git guard recovery requires bounded operator evidence");
      }
      const guardCreatedAtMs = Date.parse(String(guard.createdAt ?? ""));
      if (repositoryOnly && !Number.isFinite(guardCreatedAtMs)) throw pendingRetirement();
      let bootIdentity;
      try {
        bootIdentity = await this.readSystemBootIdentity();
      } catch (error) {
        throw repositoryOnly ? pendingRetirement(error) : error;
      }
      const bootTimeMs = Date.parse(String(bootIdentity?.bootTime ?? ""));
      if (!Number.isFinite(guardCreatedAtMs) || !Number.isFinite(bootTimeMs) || bootTimeMs <= guardCreatedAtMs) {
        if (repositoryOnly) throw pendingRetirement();
        throw new Error("Task Git guard recovery rejected: system boot does not postdate the guarded process tree");
      }
      if (bootIdentity?.source !== "Win32_OperatingSystem.LastBootUpTime") {
        if (repositoryOnly) throw pendingRetirement();
        throw new Error("Task Git guard recovery rejected: trusted Windows boot identity is unavailable");
      }
      const executablePath = String(bootIdentity?.executablePath ?? "").trim();
      if (!isTrustedWindowsPowerShellPath(executablePath)) {
        if (repositoryOnly) throw pendingRetirement();
        throw new Error("Task Git guard recovery rejected: trusted Windows boot executable identity is unavailable");
      }
      await combined.assertOwned();
      const recovery = {
        version: 1,
        taskId: repositoryOnly ? guardOwner : task,
        guardId: guard.guardId,
        repositoryRoot,
        guard,
        ...(repositoryOnly ? { selection } : {}),
        proof: {
          kind: "system-restart-after-guard",
          source: bootIdentity.source,
          executablePath,
          summary,
          guardCreatedAt: new Date(guardCreatedAtMs).toISOString(),
          systemBootTime: new Date(bootTimeMs).toISOString(),
          verifiedAt: new Date().toISOString(),
        },
      };
      await mkdir(path.dirname(recoveryFile), { recursive: true });
      await writeSelectedRecord(recoveryFile, recovery);
      await combined.assertOwned();
      await this.removeProcessGuard(file);
      return finish(recovery, false);
    };
    if (readbackOnly) return recoverUnderOwner(null);
    const lockOptions = repositoryOnly ? { timeoutMs: 0, localWaitTimeoutMs: 0 } : {};
    const withScope = (outer) => scopeLock ? withInterprocessLocks([scopeLock], owner =>
      recoverUnderOwner(outer ? combinedLease(outer, owner) : owner), lockOptions)
      : recoverUnderOwner(outer);
    if (repositoryOnly) {
      return dev ? this.#withDevLock(repositoryRoot, null, withScope, lockOptions) : withScope(null);
    }
    const recover = (ownedLease) => this.#withDevLock(repositoryRoot, ownedLease, withScope);
    return lease
      ? recover(lease)
      : this.withTaskRecoveryLock(taskId, recover);
  }

  async #integrationBlockFile(repoRoot) {
    return path.join(this.dataDir, "integration-blocks", `${taskRepositoryKey(repoRoot)}.json`);
  }

  async recheckDevIndexBlock({ projectRoot, selection, operationId }) {
    if (!/^[a-f0-9]{64}$/u.test(selection ?? "") || !/^[a-f0-9-]{36}$/u.test(operationId ?? "")) {
      throw new TypeError("Exact dev index block selection is required");
    }
    const root = await repositoryRoot(projectRoot);
    return this.#withDevLock(root, null, async lease => {
      await this.#assertRepositoryProcessTreeClear(root);
      const file = await this.#integrationBlockFile(root);
      const readRecord = pathname => readFile(pathname).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      const retired = `${file}.retired-${operationId}`;
      const digest = bytes => createHash("sha256").update(bytes).digest("hex");
      const bytes = await readRecord(file);
      const previous = await readRecord(retired);
      const reused = previous !== null && digest(previous) === selection;
      if (previous && !reused) throw new Error("Dev index block original changed");
      if (!reused && (!bytes || digest(bytes) !== selection)) return { state: "selection-changed" };
      const record = JSON.parse(reused ? previous : bytes);
      const key = taskRepositoryKey(root);
      const dev = path.join(this.devWorktreesRoot, key);
      if (record.reason !== "index.lock exists" || !samePath(record.repositoryRoot, root) || !samePath(record.devRoot, dev)
        || !samePath(await realpath(dev), dev)
        || !parseWorktrees(await runGit(["worktree", "list", "--porcelain"], { cwd: root }))
          .some(item => samePath(item.path, dev) && item.branchRef === `refs/heads/${this.devBranch}`)) {
        throw new Error("Dev integration block is not bound to the existing managed checkout");
      }
      const gitPath = name => runGit(["rev-parse", "--path-format=absolute", "--git-path", name], { cwd: dev });
      for (const name of ["index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"]) {
        const resource = await gitPath(name);
        const present = await lstat(resource).catch(error => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (present) return { state: "git-resource-still-held", resource, originalReleased: reused };
      }
      const dirty = await runGit(["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"], { cwd: dev });
      if (dirty) return { state: "git-worktree-dirty", originalReleased: reused };
      if (reused) return { state: "recorded-block-released", originalReleased: true, anotherBlock: bytes !== null };
      await lease.assertOwned();
      const current = await readRecord(file);
      if (!current || !current.equals(bytes)) return { state: "selection-changed" };
      await rename(file, retired);
      return { state: "recorded-block-released", originalReleased: true, anotherBlock: false };
    }, { timeoutMs: 0 });
  }

  async #assertRecoverableDev(repoRoot, devRoot, { lease = null } = {}) {
    await requiredGuardLease(lease).assertOwned();
    const withdrawal = await readFile(this.#withdrawalFile(repoRoot), "utf8").then(JSON.parse, (error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (withdrawal) throw new Error(`dev withdrawal ${withdrawal.operationId} requires exact lifecycle reconciliation`);
    await this.#recoverDevBootstrapTransaction(repoRoot, devRoot, lease);
    const blockFile = await this.#integrationBlockFile(repoRoot);
    const priorBlock = await readFile(blockFile, "utf8").then(JSON.parse, () => null);
    if (priorBlock?.publishedDevSync) {
      throw new Error("Published dev synchronization requires its original native effect readback");
    }
    if (priorBlock?.processTreeStopUnproven === true) {
      throw new Error(`dev integration is blocked: process-tree termination requires operator proof (${devRoot})`);
    }
    const gitPath = async (name) => path.resolve(await runGit(["rev-parse", "--git-path", name], { cwd: devRoot }));
    const mergeHead = await gitPath("MERGE_HEAD");
    const indexLock = await gitPath("index.lock");
    const hasMerge = await access(mergeHead).then(() => true, () => false);
    const hasIndexLock = await access(indexLock).then(() => true, () => false);
    if (hasMerge) {
      await lease.assertOwned();
      const aborted = await this.#runOwned(["merge", "--abort"], { cwd: devRoot, lease }).then(
        () => true,
        () => false,
      );
      await lease.assertOwned();
      if (!aborted) {
        await mkdir(path.dirname(blockFile), { recursive: true });
        await writeFile(blockFile, `${JSON.stringify({
          repositoryRoot: repoRoot, devRoot, reason: "merge --abort failed", observedAt: new Date().toISOString(),
        }, null, 2)}\n`, "utf8");
        throw new Error(`dev integration is blocked: merge --abort failed (${devRoot})`);
      }
    }
    if (hasIndexLock) {
      await mkdir(path.dirname(blockFile), { recursive: true });
      await writeFile(blockFile, `${JSON.stringify({
        repositoryRoot: repoRoot, devRoot, reason: "index.lock exists", observedAt: new Date().toISOString(),
      }, null, 2)}\n`, "utf8");
      throw new Error(`dev integration is blocked: stale index.lock requires operator recovery (${indexLock})`);
    }
    const dirty = await runGit(["status", "--porcelain=v1", "--untracked-files=all"], { cwd: devRoot });
    if (dirty) {
      await mkdir(path.dirname(blockFile), { recursive: true });
      await writeFile(blockFile, `${JSON.stringify({
        repositoryRoot: repoRoot, devRoot, reason: "dirty dev integration worktree", observedAt: new Date().toISOString(),
      }, null, 2)}\n`, "utf8");
      throw new Error(`dev integration is blocked: dirty index/worktree (${devRoot})`);
    }
    await unlink(blockFile).catch((error) => { if (error?.code !== "ENOENT") throw error; });
  }

  async #ensureBranchWorktree({
    repositoryRoot: repoRoot,
    branch,
    worktreeRoot,
    startCommit,
    managedRoot,
    noCheckout = false, lease = null,
  }) {
    const existing = await worktreeForBranch(repoRoot, branch);
    if (existing) {
      if (!pathInside(managedRoot, existing)) {
        throw new Error(`Agent Hub branch ${branch} is checked out outside its managed worktree: ${existing}`);
      }
      return { root: canonicalPath(existing), created: false };
    }
    await mkdir(path.dirname(worktreeRoot), { recursive: true });
    const exists = await branchExists(repoRoot, branch);
    await this.#runOwned([
      "worktree", "add",
      ...(noCheckout ? ["--no-checkout"] : []),
      ...(exists ? [] : ["-b", branch]),
      worktreeRoot,
      ...(exists ? [branch] : [startCommit]),
    ], { cwd: repoRoot, timeoutMs: 120_000, lease });
    return { root: canonicalPath(worktreeRoot), created: true };
  }

  async #ensureSparseTaskWorktree({ taskId, worktreeRoot: root, selection, created, lease = null }) {
    return measureTaskOperation("sparse-worktree", () => this.#ensureSparseTaskWorktreeTraced({ taskId, worktreeRoot: root, selection, created, lease }));
  }

  async #ensureSparseTaskWorktreeTraced({ taskId, worktreeRoot: root, selection, created, lease }) {
    const expectedPatterns = selection.patterns.join("\n");
    if (!created) {
      await assertNoTaskChangelogChanges(root);
      const changelogPaths = (await runGit(["ls-files", "-z", "--", ":(glob)**/CHANGELOG.md"], {
        cwd: root,
      })).split("\0").filter(Boolean);
      const materializedChangelog = (await Promise.all(changelogPaths.map((name) => (
        access(path.resolve(root, name)).then(() => true, () => false)
      )))).some(Boolean);
      const configured = await gitMaybe(["sparse-checkout", "list"], { cwd: root });
      const cone = await gitMaybe(["config", "--bool", "core.sparseCheckoutCone"], { cwd: root });
      if (!materializedChangelog && configured === expectedPatterns && cone === String(selection.cone)) {
        const mergePath = path.resolve(await runGit(["rev-parse", "--git-path", "MERGE_HEAD"], { cwd: root }));
        const mergeHead = await readFile(mergePath, "utf8").then((value) => value.trim(), () => null);
        if (mergeHead && !await this.#isTaskMergeParent(taskId, root, mergeHead)) {
          throw new Error("Task snapshot has a merge parent other than the exact managed dev head");
        }
        return;
      }
    }
    const statusArgs = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
    const [branchBefore, headBefore, statusBefore] = await Promise.all([
      runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root }),
      runGit(["rev-parse", "HEAD^{commit}"], { cwd: root }),
      runGit(statusArgs, { cwd: root }),
    ]);
    const mergeHeadPath = path.resolve(await runGit(["rev-parse", "--git-path", "MERGE_HEAD"], { cwd: root }));
    const mergeHead = await readFile(mergeHeadPath, "utf8").then((value) => value.trim(), () => null);
    if (!created && mergeHead) {
      if (!await this.#isTaskMergeParent(taskId, root, mergeHead)) {
        throw new Error("Task snapshot has a merge parent other than the exact managed dev head");
      }
      const configured = await runGit(["sparse-checkout", "list"], { cwd: root });
      const cone = await gitMaybe(["config", "--bool", "core.sparseCheckoutCone"], { cwd: root });
      const legacyScope = cone === "true" && configured === selection.scope;
      if (configured !== expectedPatterns && !legacyScope) {
        throw new Error(`Task sparse-checkout scope mismatch: expected ${selection.scope}, got ${configured || "<empty>"}`);
      }
      return;
    }
    await this.#runOwned([
      "sparse-checkout", "set", "--no-cone", "--stdin",
    ], {
      cwd: root,
      input: `${expectedPatterns}\n`,
      timeoutMs: 120_000, lease,
    });
    if (created) await this.#runOwned(["checkout"], { cwd: root, timeoutMs: 120_000, lease });
    const [branchAfter, headAfter, statusAfter, configured] = await Promise.all([
      runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root }),
      runGit(["rev-parse", "HEAD^{commit}"], { cwd: root }),
      runGit(statusArgs, { cwd: root }),
      runGit(["sparse-checkout", "list"], { cwd: root }),
    ]);
    if (branchAfter !== branchBefore || headAfter !== headBefore) {
      throw new Error("Task sparse-checkout changed its branch or HEAD");
    }
    if (!created && statusAfter !== statusBefore) {
      throw new Error("Task sparse-checkout changed existing dirty worktree state");
    }
    if (created && statusAfter) {
      throw new Error("New Task sparse worktree is not clean");
    }
    if (configured !== expectedPatterns) {
      throw new Error(`Task sparse-checkout scope mismatch: expected ${selection.scope}, got ${configured || "<empty>"}`);
    }
  }

  async #alignExistingTaskBranch({ repositoryRoot: repoRoot, worktreeRoot: root, branch, lease = null }) {
    const registered = parseWorktrees(await runGit(["worktree", "list", "--porcelain"], { cwd: repoRoot }))
      .find((item) => samePath(item.path, root));
    if (!registered) return;
    const currentBranch = await runGit(["branch", "--show-current"], { cwd: root });
    if (currentBranch === branch) return;
    if (await branchExists(repoRoot, branch)) throw new Error(`Task branch already exists: ${branch}`);
    await this.#runOwned(["branch", "-m", branch], { cwd: root, lease });
  }

  async #prepareDevOwned(projectRoot, repoRoot, lease, { allowUnadoptedLocalMain = false, synchronizeAcceptedMain = false } = {}) {
    return measureTaskOperation("prepare-dev", () => this.#prepareDevOwnedTraced(projectRoot, repoRoot, lease, { allowUnadoptedLocalMain, synchronizeAcceptedMain }));
  }

  async #prepareDevOwnedTraced(projectRoot, repoRoot, lease, { allowUnadoptedLocalMain, synchronizeAcceptedMain }) {
    await requiredGuardLease(lease).assertOwned();
    const mainCommit = await localMainCommit(repoRoot);
    const repoKey = taskRepositoryKey(repoRoot);
    const { root: devRoot } = await this.#ensureBranchWorktree({
      repositoryRoot: repoRoot,
      branch: this.devBranch,
      worktreeRoot: path.join(this.devWorktreesRoot, repoKey),
      managedRoot: this.devWorktreesRoot,
      startCommit: mainCommit,
      lease,
    });
    await this.#assertRecoverableDev(repoRoot, devRoot, { lease });
    await lease.assertOwned();
    const headCommit = await this.#runOwned(["rev-parse", "HEAD^{commit}"], { cwd: devRoot, lease });
    const containsAcceptedMain = await gitMaybe([
      "merge-base", "--is-ancestor", mainCommit, headCommit,
    ], { cwd: devRoot }) !== null;
    if (!containsAcceptedMain && !allowUnadoptedLocalMain) {
      if (synchronizeAcceptedMain) {
        const synchronized = await this.#synchronizeMainIntoDevOwned({ repoRoot,
          expectedMainCommit: mainCommit, observedMainCommit: mainCommit, lease });
        if (synchronized.integrated) return { ...synchronized, acceptedMainIntegrated: true };
        throw Object.assign(new Error(synchronized.reason || "Accepted main conflicts with managed dev"),
          { code: "RELEASE_PREPARATION_REJECTED", conflicts: synchronized.conflicts,
            conflictRoot: devRoot });
      }
      throw new Error(
        `managed dev ${headCommit} does not contain accepted local main ${mainCommit}; explicit adoption required`,
      );
    }
    return {
      repositoryRoot: repoRoot,
      projectRoot: devRoot,
      branch: this.devBranch,
      mainCommit,
      acceptedMainIntegrated: containsAcceptedMain,
      headCommit,
    };
  }

  async #publishedTaskHistoryBase(repoRoot, localMain) {
    const publication = await this.readPublication();
    const published = publicationStateRepositories(publication ?? {})
      .find((entry) => samePath(entry.root, repoRoot))?.revision;
    if (!publication?.generation || !/^[a-f0-9]{40}$/u.test(String(published ?? ""))) return null;
    const remote = await gitMaybe(["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"], { cwd: repoRoot });
    if (!remote || await gitMaybe([
      "merge-base", "--is-ancestor", published, remote,
    ], { cwd: repoRoot }) === null || await gitMaybe([
      "merge-base", "--is-ancestor", localMain, published,
    ], { cwd: repoRoot }) === null) return null;
    // Exclude published ancestry only; do not adopt new upstream or move main.
    return { published, remote };
  }

  async #unpublishedTrackedBases(repoRoot, commit, publishedHistory, lease) {
    if (!publishedHistory) return [];
    const bases = String(await this.#runOwned([
      "merge-base", "--all", commit, publishedHistory.remote,
    ], { cwd: repoRoot, lease })).split(/\r?\n/u).filter(Boolean);
    const unpublished = [];
    for (const base of bases) {
      if (await gitMaybe([
        "merge-base", "--is-ancestor", base, publishedHistory.published,
      ], { cwd: repoRoot }) === null) unpublished.push(base);
    }
    return unpublished;
  }

  async #isOtherTaskHead(taskId, repoRoot, commit, localMain, lease, visiting = new Set()) {
    if (visiting.has(commit)) return false;
    visiting = new Set([...visiting, commit]);
    const listing = await runGit(["worktree", "list", "--porcelain"], { cwd: repoRoot });
    for (const record of listing.split("\n\n")) {
      const root = /^worktree (.+)$/mu.exec(record)?.[1];
      const head = /^HEAD ([a-f0-9]{40})$/mu.exec(record)?.[1];
      if (!root || head !== commit || !pathInside(this.taskWorktreesRoot, root)) continue;
      const relative = path.relative(this.taskWorktreesRoot, root).split(path.sep);
      if (relative.length !== 2 || relative[0] === taskId || relative[1] !== taskRepositoryKey(repoRoot)) continue;
      const owner = normalizedTaskId(relative[0]);
      const base = await gitMaybe(["rev-parse", "--verify", `${this.#custodyBaseRef(owner, relative[1])}^{commit}`], { cwd: repoRoot });
      if (!base || !await this.managedRepositoryRoot(root, {
        taskId: owner, taskNumber: /^branch refs\/heads\/(.+)$/mu.exec(record)?.[1],
      })) continue;
      const publishedHistory = await this.#publishedTaskHistoryBase(repoRoot, localMain);
      const unpublished = await this.#unpublishedTrackedBases(repoRoot, commit, publishedHistory, lease);
      if (unpublished.length) {
        const adoption = await this.#recordedUpstreamAdoptionForSnapshot({
          taskId: owner, repoRoot, snapshotCommit: commit, localMain, lease,
        });
        for (const base of unpublished) {
          if (!adoption || await gitMaybe([
            "merge-base", "--is-ancestor", base, adoption.record.adoptedCommit,
          ], { cwd: repoRoot }) === null) {
            throw new TaskGitHistoryRejectedError(`Sibling Task ${owner} at ${commit} contains unpublished tracked remote history ${base}`);
          }
        }
      }
      const merges = String(await runGit([
        "log", "--first-parent", "--merges", "--format=%H %P",
        `--max-count=${MAX_UPSTREAM_ADOPTION_PROOFS + 1}`, commit, `^${base}`, `^${localMain}`,
        ...(publishedHistory ? [`^${publishedHistory.published}`] : []),
      ], { cwd: repoRoot })).split(/\r?\n/u).filter(Boolean);
      if (merges.length > MAX_UPSTREAM_ADOPTION_PROOFS) throw new TaskGitHistoryRejectedError(`Sibling Task ${owner} merge history exceeds the bounded proof`);
      for (const merge of merges) {
        const [, , ...sides] = merge.split(" ");
        for (const side of sides) {
          if (await gitMaybe(["merge-base", "--is-ancestor", side, localMain], { cwd: repoRoot }) !== null) continue;
          if (await this.#isOtherTaskHead(owner, repoRoot, side, localMain, lease, visiting)) continue;
          const adoption = await this.#recordedUpstreamAdoptionForSnapshot({
            taskId: owner, repoRoot, snapshotCommit: commit, localMain, lease,
          });
          if (adoption?.record?.adoptedCommit !== side) {
            throw new TaskGitHistoryRejectedError(`Sibling Task ${owner} at ${commit} contains an unapproved upstream or dev merge: ${merge.split(" ")[0]} parent ${side}`);
          }
        }
      }
      return true;
    }
    return false;
  }

  async #snapshotUpstreamAdoptionProof({
    taskId, taskNumber = null, repoRoot, branch = null, baseCommit, snapshotCommit,
    localMain, adoptedCommit = null, devCommit = null, lease,
  }) {
    const id = normalizedTaskId(taskId);
    const repoKey = taskRepositoryKey(repoRoot);
    const exactBase = exactCommitId(baseCommit, "Task base commit");
    const exactSnapshot = exactCommitId(snapshotCommit, "Task snapshot commit");
    const acceptedLocalMain = exactCommitId(localMain, "accepted local main");
    const expectedAdopted = adoptedCommit == null
      ? null
      : exactCommitId(adoptedCommit, "adopted upstream commit");
    const expectedBranch = String(branch ?? "").trim() || taskBranchName(id, repoRoot, taskNumber);
    const branchRef = `refs/heads/${expectedBranch}`;
    const observedMain = await this.#runOwned([
      "rev-parse", "--verify", "refs/heads/main^{commit}",
    ], { cwd: repoRoot, lease });
    const observedBase = await this.#runOwned([
      "rev-parse", "--verify", `${this.#custodyBaseRef(id, repoKey)}^{commit}`,
    ], { cwd: repoRoot, lease });
    const observedSnapshot = await this.#runOwned([
      "rev-parse", "--verify", `${branchRef}^{commit}`,
    ], { cwd: repoRoot, lease });
    if (observedMain !== acceptedLocalMain) {
      throw new Error(`accepted local main changed from ${acceptedLocalMain} to ${observedMain}`);
    }
    if (observedBase !== exactBase) throw new Error("explicit upstream adoption Task base changed");
    if (observedSnapshot !== exactSnapshot) throw new Error("explicit upstream adoption Task snapshot changed");
    const publishedHistory = await this.#publishedTaskHistoryBase(repoRoot, acceptedLocalMain);
    for (const base of await this.#unpublishedTrackedBases(repoRoot, exactSnapshot, publishedHistory, lease)) {
      if (!expectedAdopted || await gitMaybe([
        "merge-base", "--is-ancestor", base, expectedAdopted,
      ], { cwd: repoRoot }) === null) {
        throw new TaskGitHistoryRejectedError(`Task snapshot ${exactSnapshot} contains unpublished tracked remote history ${base}`);
      }
    }
    return this.#upstreamAdoptionProofFromObjects({
      id, repoKey, repoRoot, expectedBranch, branchRef, exactBase, exactSnapshot, acceptedLocalMain,
      expectedAdopted, devCommit, lease,
      publishedHistoryBase: expectedAdopted ? null : publishedHistory?.published ?? null,
    });
  }

  // Object-only part of an adoption proof. It reads immutable commits and
  // trees only; callers own every ref fence. `rev-list --parents` prints the
  // commit followed by its parents, so a proof commit has exactly three tokens:
  // itself, the first parent and the adopted commit as the second parent.
  async #upstreamAdoptionProofFromObjects({
    id, repoKey, repoRoot, expectedBranch, branchRef, exactBase, exactSnapshot, acceptedLocalMain,
    expectedAdopted, devCommit, lease, publishedHistoryBase = null,
  }) {
    const history = String(await this.#runOwned([
      "log", "--first-parent", "--merges", "--format=%H %P",
      `--max-count=${MAX_UPSTREAM_ADOPTION_PROOFS + 1}`, exactSnapshot, `^${exactBase}`,
      ...(publishedHistoryBase ? [`^${publishedHistoryBase}`] : []),
    ], { cwd: repoRoot, lease })).split(/\r?\n/u).filter(Boolean);
    if (history.length > MAX_UPSTREAM_ADOPTION_PROOFS) {
      throw new Error("explicit upstream adoption proof exceeds the bounded first-parent history");
    }
    const proofs = [];
    for (const entry of history) {
      const parents = entry.split(/\s+/u).filter(Boolean);
      const commit = parents[0];
      if (parents.length < 3) continue;
      for (let index = 2; index < parents.length; index += 1) {
        const candidate = parents[index];
        if (candidate === acceptedLocalMain) continue;
        const extendsAcceptedMain = await gitMaybe([
          "merge-base", "--is-ancestor", acceptedLocalMain, candidate,
        ], { cwd: repoRoot }) !== null;
        if (!extendsAcceptedMain) continue;
        if (expectedAdopted && candidate !== expectedAdopted) continue;
        if (!expectedAdopted && await this.#isOtherTaskHead(id, repoRoot, candidate, acceptedLocalMain, lease)) continue;
        if (!expectedAdopted && devCommit && await gitMaybe([
          "merge-base", "--is-ancestor", candidate, devCommit,
        ], { cwd: repoRoot }) !== null) continue;
        if (parents.length !== 3 || index !== 2) {
          throw new Error(`Task snapshot has invalid explicit upstream adoption at ${commit}`);
        }
        proofs.push({ commit, firstParent: parents[1], candidate });
      }
    }
    if (proofs.length !== 1) {
      throw new Error(proofs.length
        ? `Task snapshot has ambiguous explicit upstream adoption: ${proofs
          .map(({ commit, candidate }) => `${commit}:${candidate}`).join(", ")}`
        : "Task snapshot has no explicit upstream adoption proof");
    }
    const proof = proofs[0];
    if (expectedAdopted && proof.candidate !== expectedAdopted) {
      throw new Error(`Task snapshot adoption ${proof.candidate} does not match approved upstream ${expectedAdopted}`);
    }
    const snapshotTree = await this.#runOwned([
      "rev-parse", `${exactSnapshot}^{tree}`,
    ], { cwd: repoRoot, lease });
    const proofTree = await this.#runOwned([
      "rev-parse", `${proof.commit}^{tree}`,
    ], { cwd: repoRoot, lease });
    return {
      taskId: id,
      repositoryRoot: repoRoot,
      repositoryKey: repoKey,
      branch: expectedBranch,
      branchRef,
      taskBaseCommit: exactBase,
      acceptedLocalMainCommit: acceptedLocalMain,
      adoptedCommit: proof.candidate,
      snapshotCommit: exactSnapshot,
      snapshotTree,
      proofCommit: proof.commit,
      proofParents: [proof.firstParent, proof.candidate],
      proofTree,
    };
  }

  // Historical verification used only by supplemental missing-provenance
  // recovery of a legacy frozen candidate. It proves that an immutable adoption
  // record existed for the exact frozen Task snapshot, deriving every historical
  // field from the verified record and immutable objects. Current main, Task
  // base and Task branch refs are never authority here, and the result is not
  // admission or publication readiness: ordinary callers use releaseBaseEvidence.
  async historicalUpstreamAdoptionEvidence({
    projectRoot, publishedBaseCommit, tasks = [], expected = {}, recoveryKind = null,
  } = {}) {
    if (recoveryKind !== HISTORICAL_ADOPTION_RECOVERY_KIND) {
      throw new Error("historical upstream adoption evidence is limited to missing-provenance recovery");
    }
    const repoRoot = await repositoryRoot(projectRoot);
    const repoKey = taskRepositoryKey(repoRoot);
    const published = exactCommitId(publishedBaseCommit, "published release base");
    const expectedTaskId = normalizedTaskId(expected?.taskId);
    const expectedRef = String(expected?.recordRef ?? "").trim();
    const expectedHash = exactCommitId(expected?.recordHash, "expected adoption record blob");
    const frozen = [...tasks].map((task) => ({
      taskId: normalizedTaskId(task?.taskId),
      resultCommit: exactCommitId(task?.resultCommit, "frozen Task result commit"),
    })).sort((left, right) => left.taskId.localeCompare(right.taskId));
    if (!frozen.length || new Set(frozen.map((task) => task.taskId)).size !== frozen.length) {
      throw new Error("historical upstream adoption evidence requires the exact frozen Task set");
    }
    return this.#withClearDevLock(repoRoot, null, async (lease) => {
      const ancestor = async (left, right) => await gitMaybe([
        "merge-base", "--is-ancestor", left, right,
      ], { cwd: repoRoot }) !== null;
      await this.#runOwned(["cat-file", "-e", `${published}^{commit}`], { cwd: repoRoot, lease });
      const outstanding = [];
      for (const task of frozen) {
        const refs = [];
        for (const prefix of taskUpstreamAdoptionPrefixes(task.taskId, repoKey)) {
          refs.push(...String(await this.#runOwned([
            "for-each-ref", "--format=%(refname)%00%(objectname)", `${prefix}${task.resultCommit}/`,
          ], { cwd: repoRoot, lease })).split(/\r?\n/u).filter(Boolean));
        }
        if (refs.length > 1) throw new Error("frozen Task snapshot has ambiguous historical adoption receipts");
        if (!refs.length) continue;
        const [recordRef, recordHash] = refs[0].split("\0");
        const verified = await this.#historicalAdoptionRecord({
          repoRoot, repoKey, task, recordRef, recordHash, published, lease, ancestor,
        });
        // A published-contained receipt is ignored only after full validation.
        if (!verified.outstanding) continue;
        outstanding.push(verified);
      }
      if (outstanding.length !== 1) {
        throw new Error(outstanding.length
          ? "frozen Tasks carry multiple outstanding historical adoptions"
          : "frozen Tasks carry no outstanding historical adoption");
      }
      const [adoption] = outstanding;
      if (adoption.taskId !== expectedTaskId || adoption.recordRef !== expectedRef
          || adoption.recordHash !== expectedHash) {
        throw new Error("historical upstream adoption does not match the expected exact ref and blob");
      }
      return {
        validation: HISTORICAL_ADOPTION_VALIDATION,
        publishedBaseCommit: published,
        adoptedBaseCommit: adoption.adoptedCommit,
        adoption: {
          taskId: adoption.taskId,
          resultCommit: adoption.resultCommit,
          recordRef: adoption.recordRef,
          recordHash: adoption.recordHash,
          requestId: adoption.requestId,
          branch: adoption.branch,
          taskBaseCommit: adoption.taskBaseCommit,
          acceptedLocalMainCommit: adoption.acceptedLocalMainCommit,
          adoptedCommit: adoption.adoptedCommit,
          snapshotTree: adoption.snapshotTree,
          proofCommit: adoption.proofCommit,
          proofParents: adoption.proofParents,
          proofTree: adoption.proofTree,
        },
      };
    });
  }

  async #historicalAdoptionRecord({ repoRoot, repoKey, task, recordRef, recordHash, published, lease, ancestor }) {
    const hash = exactCommitId(recordHash, "historical adoption record blob");
    const type = await this.#runOwned(["cat-file", "-t", hash], { cwd: repoRoot, lease });
    if (type !== "blob") throw new Error("historical adoption receipt is not a Git blob");
    let record;
    try {
      record = JSON.parse(await this.#runOwned(["cat-file", "-p", hash], { cwd: repoRoot, lease }));
    } catch {
      throw new Error("historical adoption receipt is invalid JSON");
    }
    const verifiedHash = await this.#runOwned(["hash-object", "--stdin"], {
      cwd: repoRoot, input: `${JSON.stringify(record)}\n`, lease,
    });
    if (verifiedHash !== hash) throw new Error("historical adoption receipt bytes are not canonical");
    if (record?.version !== 1 || record.kind !== "task-upstream-adoption"
        || record.taskId !== task.taskId || record.repositoryKey !== repoKey
        || !samePath(record.repositoryRoot, repoRoot) || record.snapshotCommit !== task.resultCommit) {
      throw new Error("historical adoption receipt does not describe the exact frozen Task snapshot");
    }
    const adopted = exactCommitId(record.adoptedCommit, "historical adopted commit");
    const acceptedLocalMain = exactCommitId(record.acceptedLocalMainCommit, "historical accepted local main");
    const exactBase = exactCommitId(record.taskBaseCommit, "historical Task base");
    if (!taskUpstreamAdoptionIdentityRefs(task.taskId, repoKey, task.resultCommit, adopted).includes(recordRef)) {
      throw new Error("historical adoption receipt ref does not derive from its record");
    }
    const branch = String(record.branch ?? "").trim();
    if (!branch) throw new Error("historical adoption receipt has no Task branch");
    const proof = await this.#upstreamAdoptionProofFromObjects({
      id: task.taskId, repoKey, repoRoot, expectedBranch: branch, branchRef: `refs/heads/${branch}`,
      exactBase, exactSnapshot: task.resultCommit, acceptedLocalMain, expectedAdopted: adopted,
      devCommit: null, lease,
    });
    if (JSON.stringify(this.#upstreamAdoptionRecord(proof, record.requestId)) !== JSON.stringify(record)) {
      throw new Error("historical adoption receipt does not match its immutable object proof");
    }
    const actualParents = String(await this.#runOwned([
      "rev-list", "--parents", "-n", "1", proof.proofCommit,
    ], { cwd: repoRoot, lease })).split(/\s+/u).filter(Boolean);
    if (actualParents.length !== 3 || actualParents[0] !== proof.proofCommit
        || JSON.stringify(actualParents.slice(1)) !== JSON.stringify(record.proofParents)
        || record.proofParents[1] !== adopted) {
      throw new Error("historical adoption proof commit parents changed");
    }
    const outstanding = !await ancestor(adopted, published);
    if (outstanding && (!await ancestor(published, acceptedLocalMain) || !await ancestor(published, adopted))) {
      throw new Error("historical adoption does not extend the published release base");
    }
    return {
      taskId: task.taskId, resultCommit: task.resultCommit, recordRef, recordHash: hash, outstanding,
      requestId: record.requestId, branch, taskBaseCommit: exactBase, acceptedLocalMainCommit: acceptedLocalMain,
      adoptedCommit: adopted, snapshotTree: proof.snapshotTree, proofCommit: proof.proofCommit,
      proofParents: proof.proofParents, proofTree: proof.proofTree,
    };
  }

  #upstreamAdoptionRecord(proof, requestId) {
    return {
      version: 1,
      kind: "task-upstream-adoption",
      requestId: exactRequestId(requestId),
      taskId: proof.taskId,
      repositoryRoot: proof.repositoryRoot,
      repositoryKey: proof.repositoryKey,
      branch: proof.branch,
      taskBaseCommit: proof.taskBaseCommit,
      acceptedLocalMainCommit: proof.acceptedLocalMainCommit,
      adoptedCommit: proof.adoptedCommit,
      snapshotCommit: proof.snapshotCommit,
      snapshotTree: proof.snapshotTree,
      proofCommit: proof.proofCommit,
      proofParents: proof.proofParents,
      proofTree: proof.proofTree,
    };
  }

  async #previewExplicitUpstreamAdoptionOwned(input, { lease, write = false } = {}) {
    const repoRoot = await repositoryRoot(input.projectRoot);
    const proof = await this.#snapshotUpstreamAdoptionProof({
      taskId: input.taskId,
      taskNumber: input.taskNumber,
      repoRoot,
      branch: input.branch,
      baseCommit: input.taskBaseCommit,
      snapshotCommit: input.snapshotCommit,
      localMain: input.acceptedLocalMainCommit,
      adoptedCommit: input.adoptedCommit,
      lease,
    });
    const record = this.#upstreamAdoptionRecord(proof, input.requestId);
    const content = `${JSON.stringify(record)}\n`;
    const recordHash = await this.#runOwned([
      "hash-object", ...(write ? ["-w"] : []), "--stdin",
    ], { cwd: repoRoot, input: content, lease });
    const recordRef = taskUpstreamAdoptionRef(
      proof.taskId, proof.repositoryKey, proof.snapshotCommit, proof.adoptedCommit,
    );
    if (write) {
      const existing = await gitMaybe(["rev-parse", "--verify", recordRef], { cwd: repoRoot });
      if (existing && existing !== recordHash) {
        throw new Error(`explicit upstream adoption receipt ${recordRef} already has different content`);
      }
      if (!existing) {
        await this.#runOwned(["update-ref", "--stdin"], {
          cwd: repoRoot,
          input: `start\nverify refs/heads/main ${proof.acceptedLocalMainCommit}\nverify ${this.#custodyBaseRef(proof.taskId, proof.repositoryKey)} ${proof.taskBaseCommit}\nverify ${proof.branchRef} ${proof.snapshotCommit}\ncreate ${recordRef} ${recordHash}\nprepare\ncommit\n`,
          lease,
        });
      }
    }
    return { status: write ? "adopted" : "preview", recordRef, recordHash, record };
  }

  async previewExplicitUpstreamAdoption(input = {}) {
    return this.withTaskLock(input.taskId, async (lease) => {
      const repoRoot = await repositoryRoot(input.projectRoot);
      return this.#withClearDevLock(repoRoot, lease, (ownedLease) => (
        this.#previewExplicitUpstreamAdoptionOwned(input, { lease: ownedLease })
      ));
    });
  }

  async recordExplicitUpstreamAdoption(input = {}) {
    return this.withTaskLock(input.taskId, async (lease) => {
      const repoRoot = await repositoryRoot(input.projectRoot);
      return this.#withClearDevLock(repoRoot, lease, (ownedLease) => (
        this.#previewExplicitUpstreamAdoptionOwned(input, { lease: ownedLease, write: true })
      ));
    });
  }

  async #requireExplicitUpstreamAdoption({
    taskId, taskNumber = null, repoRoot, branch = null, baseCommit, snapshotCommit,
    localMain, adoptedCommit, lease,
  }) {
    const proof = await this.#snapshotUpstreamAdoptionProof({
      taskId, taskNumber, repoRoot, branch, baseCommit, snapshotCommit,
      localMain, adoptedCommit, lease,
    });
    const receipts = await readNativeUpstreamAdoptions({
      git: (args, options = {}) => this.#runOwned(args, { ...options, cwd: repoRoot, lease }),
      tasks: [{ taskId: proof.taskId, baseCommit: proof.taskBaseCommit, resultCommit: proof.snapshotCommit }],
      repositoryRoot: repoRoot, localMainCommit: proof.acceptedLocalMainCommit,
    });
    if (receipts.length !== 1) throw new Error("approved upstream requires a durable explicit adoption receipt");
    const { recordRef, recordHash, record } = receipts[0];
    if (JSON.stringify(record) !== JSON.stringify(this.#upstreamAdoptionRecord(proof, record.requestId))) {
      throw new Error("explicit upstream adoption receipt identity changed");
    }
    return { recordRef, recordHash, record };
  }

  async #revalidateExplicitUpstreamAdoption(receipt, lease) {
    if (!receipt) return null;
    const record = receipt.record;
    const verified = await this.#requireExplicitUpstreamAdoption({
      taskId: record.taskId,
      repoRoot: record.repositoryRoot,
      branch: record.branch,
      baseCommit: record.taskBaseCommit,
      snapshotCommit: record.snapshotCommit,
      localMain: record.acceptedLocalMainCommit,
      adoptedCommit: record.adoptedCommit,
      lease,
    });
    if (verified.recordRef !== receipt.recordRef || verified.recordHash !== receipt.recordHash) {
      throw new Error("explicit upstream adoption receipt changed before dev publication");
    }
    return verified;
  }

  async #recordedUpstreamAdoptionForSnapshot({ taskId, repoRoot, snapshotCommit, localMain, lease,
    publishedBaseCommit = null, currentRefs = null }) {
    const id = normalizedTaskId(taskId);
    const repoKey = taskRepositoryKey(repoRoot);
    const exactSnapshot = exactCommitId(snapshotCommit, "Task snapshot commit");
    const prefixes = taskUpstreamAdoptionPrefixes(id, repoKey).map(prefix => `${prefix}${exactSnapshot}/`);
    const records = [];
    for (const prefix of prefixes) {
      if (currentRefs !== null) records.push(...currentRefs.filter(row => row.startsWith(prefix)));
      else records.push(...String(await this.#runOwned([
        "for-each-ref", "--format=%(refname)%00%(objectname)", prefix,
      ], { cwd: repoRoot, lease })).split(/\r?\n/u).filter(Boolean));
    }
    if (!records.length) return null;
    if (records.length !== 1) throw new Error("Task snapshot has ambiguous durable upstream adoption receipts");
    const [recordRef, recordHash] = records[0].split("\0");
    let record;
    try {
      record = JSON.parse(await this.#runOwned(["cat-file", "-p", recordHash], { cwd: repoRoot, lease }));
    } catch {
      throw new Error("explicit upstream adoption receipt is invalid");
    }
    if (record?.taskId !== id || record.repositoryKey !== repoKey || record.snapshotCommit !== exactSnapshot) {
      throw new Error("explicit upstream adoption receipt snapshot identity changed");
    }
    // Published history needs no new adoption authority. An old receipt cannot
    // block a remaining Task merely because publication advanced local main.
    if (publishedBaseCommit && await gitMaybe([
      "merge-base", "--is-ancestor", exactCommitId(record.adoptedCommit, "adopted upstream commit"), publishedBaseCommit,
    ], { cwd: repoRoot }) !== null) return null;
    const currentLocalMain = exactCommitId(localMain, "accepted local main");
    if (record.acceptedLocalMainCommit !== currentLocalMain) {
      throw new Error(
        `accepted local main changed from ${record.acceptedLocalMainCommit} to ${currentLocalMain}`,
      );
    }
    const verified = await this.#requireExplicitUpstreamAdoption({
      taskId: id,
      repoRoot,
      branch: record.branch,
      baseCommit: record.taskBaseCommit,
      snapshotCommit: exactSnapshot,
      localMain: record.acceptedLocalMainCommit,
      adoptedCommit: record.adoptedCommit,
      lease,
    });
    if (verified.recordRef !== recordRef || verified.recordHash !== recordHash) {
      throw new Error("explicit upstream adoption receipt ref identity changed");
    }
    return verified;
  }

  async #snapshotAdoptedMainCommit({ snapshot, repoRoot, localMain, devCommit, lease }) {
    return measureTaskOperation("ancestry-proof", () => this.#snapshotAdoptedMainCommitTraced({ snapshot, repoRoot, localMain, devCommit, lease }));
  }

  async #snapshotAdoptedMainCommitTraced({ snapshot, repoRoot, localMain, devCommit, lease }) {
    try {
      const proof = await this.#snapshotUpstreamAdoptionProof({
        taskId: snapshot.taskId,
        taskNumber: snapshot.taskNumber,
        repoRoot,
        branch: snapshot.branch,
        baseCommit: snapshot.baseCommit,
        snapshotCommit: snapshot.headCommit,
        localMain,
        devCommit,
        lease,
      });
      return { mainCommit: proof.adoptedCommit, proof };
    } catch (error) {
      if (/has no explicit upstream adoption proof/u.test(error.message)) {
        return { mainCommit: localMain, proof: null };
      }
      throw error;
    }
  }

  async #synchronizeMainIntoDevOwned({
    repoRoot, expectedMainCommit = null, observedMainCommit = null, snapshotResolution = null,
    adoptionReceipt = null, verifySynchronization = null, lease,
  }) {
    await requiredGuardLease(lease).assertOwned();
    await verifySynchronization?.();
    const repoKey = taskRepositoryKey(repoRoot);
    const requestedMain = String(observedMainCommit ?? expectedMainCommit ?? "").trim();
    if (!requestedMain) throw new Error("explicit main to dev synchronization requires an exact accepted revision");
    const mainCommit = await this.#runOwned([
      "rev-parse", "--verify", `${exactCommitId(requestedMain, "accepted main revision")}^{commit}`,
    ], { cwd: repoRoot, lease });
    const expected = String(expectedMainCommit ?? "").trim().toLowerCase();
    if (expected && mainCommit !== expected) {
      return {
        status: "manual_required",
        integrated: false,
        repositoryRoot: repoRoot,
        mainCommit,
        expectedMainCommit: expected,
        reason: `current main ${mainCommit} does not match published revision ${expected}`,
      };
    }
    const { root: devRoot } = await this.#ensureBranchWorktree({
      repositoryRoot: repoRoot,
      branch: this.devBranch,
      worktreeRoot: path.join(this.devWorktreesRoot, repoKey),
      managedRoot: this.devWorktreesRoot,
      startCommit: mainCommit,
      lease,
    });
    await this.#assertRecoverableDev(repoRoot, devRoot, { lease });
    const devHeadBefore = await runGit(["rev-parse", "HEAD^{commit}"], { cwd: devRoot });
    const statusBefore = await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
      cwd: devRoot,
    });
    if (statusBefore) {
      return {
        status: "manual_required",
        integrated: false,
        repositoryRoot: repoRoot,
        projectRoot: devRoot,
        branch: this.devBranch,
        mainCommit,
        devHeadBefore,
        headCommit: devHeadBefore,
        reason: "managed dev worktree has uncommitted changes",
      };
    }
    const mainAlreadyIntegrated = await gitMaybe(["merge-base", "--is-ancestor", mainCommit, devHeadBefore], {
      cwd: devRoot,
    }) !== null;
    if (mainAlreadyIntegrated) {
      await verifySynchronization?.();
      return {
        status: "already_current",
        integrated: true,
        repositoryRoot: repoRoot,
        projectRoot: devRoot,
        branch: this.devBranch,
        mainCommit,
        devHeadBefore,
        headCommit: devHeadBefore,
      };
    }
    const fastForward = await gitMaybe(["merge-base", "--is-ancestor", devHeadBefore, mainCommit], {
      cwd: devRoot,
    }) !== null;
    if (snapshotResolution && !fastForward) {
      return this.#bootstrapSnapshotIntoDevOwned({
        repoRoot,
        devRoot,
        devHeadBefore,
        mainCommit,
        snapshot: snapshotResolution,
        statusBefore,
        adoptionReceipt,
        lease,
      });
    }
    await verifySynchronization?.();
    try {
      await lease.assertOwned();
      await this.#revalidateExplicitUpstreamAdoption(adoptionReceipt, lease);
      await this.#runOwned([
        "-c", "user.name=Agent Hub",
        "-c", "user.email=agent-hub@local.invalid",
        "merge", ...(fastForward ? ["--ff-only"] : ["--no-ff", "--no-edit"]), mainCommit,
      ], { cwd: devRoot, timeoutMs: 300_000, lease });
      await lease.assertOwned();
      const headCommit = await this.#runOwned(["rev-parse", "HEAD^{commit}"], { cwd: devRoot, lease });
      await this.#runOwned(["merge-base", "--is-ancestor", mainCommit, headCommit], { cwd: devRoot, lease });
      await this.#runOwned(["merge-base", "--is-ancestor", devHeadBefore, headCommit], { cwd: devRoot, lease });
      return {
        status: fastForward ? "fast_forwarded" : "merged",
        integrated: true,
        repositoryRoot: repoRoot,
        projectRoot: devRoot,
        branch: this.devBranch,
        mainCommit,
        devHeadBefore,
        headCommit,
      };
    } catch (error) {
      if (error?.processTreeStopped === false) {
        const blockFile = await this.#integrationBlockFile(repoRoot);
        await mkdir(path.dirname(blockFile), { recursive: true });
        await writeFile(blockFile, `${JSON.stringify({
          repositoryRoot: repoRoot,
          devRoot,
          reason: error.message,
          processTreeStopUnproven: true,
          observedAt: new Date().toISOString(),
        }, null, 2)}\n`, "utf8");
        throw error;
      }
      const conflicts = String(await gitMaybe(["diff", "--name-only", "--diff-filter=U"], {
        cwd: devRoot,
      }) ?? "").split(/\r?\n/u).filter(Boolean);
      const aborted = await this.#runOwned(["merge", "--abort"], {
        cwd: devRoot, lease,
      }).then(() => true, () => false);
      await lease.assertOwned();
      const headCommit = await runGit(["rev-parse", "HEAD^{commit}"], { cwd: devRoot });
      const statusAfter = await runGit([
        "status", "--porcelain=v1", "-z", "--untracked-files=all",
      ], { cwd: devRoot });
      const mergeHead = path.resolve(await runGit(["rev-parse", "--git-path", "MERGE_HEAD"], { cwd: devRoot }));
      const mergeStillActive = await access(mergeHead).then(() => true, () => false);
      if (!aborted || mergeStillActive || headCommit !== devHeadBefore || statusAfter !== statusBefore) {
        throw new Error(`main to dev synchronization failed and could not restore dev ${devHeadBefore}: ${error.message}`);
      }
      return {
        status: conflicts.length ? "conflict" : "manual_required",
        integrated: false,
        repositoryRoot: repoRoot,
        projectRoot: devRoot,
        branch: this.devBranch,
        mainCommit,
        devHeadBefore,
        headCommit,
        conflicts,
        reason: error.message,
      };
    }
  }

  async readDev(projectRoot) {
    const repoRoot = await repositoryRoot(projectRoot);
    const headCommit = await runGit(["rev-parse", "--verify", `refs/heads/${this.devBranch}^{commit}`], { cwd: repoRoot });
    const worktrees = await runGit(["worktree", "list", "--porcelain"], { cwd: repoRoot });
    const record = worktrees.split(/\r?\n\r?\n/u).find((entry) => (
      entry.split(/\r?\n/u).includes(`branch refs/heads/${this.devBranch}`)
    ));
    const worktree = record?.split(/\r?\n/u).find((line) => line.startsWith("worktree "));
    // An observational ref read is not integration/adoption evidence and must
    // never create a worktree, recover dev or wait for its mutation lease.
    return {
      repositoryRoot: repoRoot,
      projectRoot: worktree ? canonicalPath(worktree.slice("worktree ".length)) : null,
      branch: this.devBranch,
      headCommit,
    };
  }

  async prepareDev(projectRoot, { lease = null, synchronizeAcceptedMain = false } = {}) {
    const repoRoot = await repositoryRoot(projectRoot);
    return this.#withClearDevLock(repoRoot, lease, (owned) => this.#prepareDevOwned(projectRoot, repoRoot, owned, { synchronizeAcceptedMain }));
  }

  // Forward preparation inventories the existing dev under the same already
  // held repository lease. It never creates a worktree, aborts a merge, clears a
  // block or runs bootstrap recovery as a side effect of reading integration.
  async inspectForwardPreparationDevOwned(projectRoot, { lease } = {}) {
    await requiredGuardLease(lease).assertOwned();
    const repoRoot = await repositoryRoot(projectRoot);
    if (!lease.repositoryLockKeys?.has(taskRepositoryKey(repoRoot))) throw new Error("Forward dev inspection requires its repository lease");
    await this.#assertRepositoryProcessTreeClear(repoRoot);
    const devRoot = await worktreeForBranch(repoRoot, this.devBranch);
    if (!devRoot || !pathInside(this.devWorktreesRoot, devRoot)) throw new Error("Forward preparation requires the existing managed dev");
    const info = await lstat(devRoot);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Forward managed dev custody changed");
    for (const file of [this.#withdrawalFile(repoRoot), this.#devBootstrapRecoveryFile(repoRoot),
      await this.#integrationBlockFile(repoRoot)]) {
      if (await access(file).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; })) {
        throw new Error("Forward preparation preserves pending dev recovery; use its original owner first");
      }
    }
    for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer", "index.lock"]) {
      const file = path.resolve(await runGit(["rev-parse", "--git-path", name], { cwd: devRoot }));
      if (await access(file).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; })) {
        throw new Error(`Forward preparation preserves unfinished dev Git operation: ${name}`);
      }
    }
    const mainCommit = await localMainCommit(repoRoot);
    const headCommit = await runGit(["rev-parse", "HEAD^{commit}"], { cwd: devRoot });
    const branch = await runGit(["symbolic-ref", "HEAD"], { cwd: devRoot });
    const reference = await runGit(["rev-parse", `refs/heads/${this.devBranch}^{commit}`], { cwd: repoRoot });
    const dirty = await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: devRoot });
    if (headCommit !== reference || branch !== `refs/heads/${this.devBranch}` || dirty
        || await gitMaybe(["merge-base", "--is-ancestor", mainCommit, headCommit], { cwd: devRoot }) === null) {
      throw new Error("Forward preparation requires exact clean dev containing accepted main");
    }
    return { repositoryRoot: repoRoot, projectRoot: devRoot, branch: this.devBranch, mainCommit,
      headCommit, acceptedMainIntegrated: true, forwardReadOnly: true };
  }

  #manualSyncRefusalPath(blockFile, operationId) {
    return path.join(`${blockFile}.manual-sync-refused`, taskGitIdentityHash(operationId) + ".json");
  }

  async refuseUnappliedManualDevSync({ projectRoot, operationId, originalIdentityHash, originalJournalSha256 }) {
    if (typeof operationId !== "string" || !operationId || operationId.length > 200 || operationId.includes("\0")
        || ![originalIdentityHash, originalJournalSha256].every(hash => /^[a-f0-9]{64}$/u.test(hash ?? ""))) {
      throw new Error("Manual sync refusal requires the exact original operation and journal");
    }
    const repoRoot = await repositoryRoot(projectRoot);
    const blockFile = await this.#integrationBlockFile(repoRoot);
    const refusedFile = this.#manualSyncRefusalPath(blockFile, operationId);
    const capture = path.join(this.dataDir, "task-native-merges", originalIdentityHash.slice(0, 24));
    const journalFile = path.join(capture, "merge.json");
    const sha = bytes => createHash("sha256").update(bytes).digest("hex");
    const refuse = () => new Error("Manual sync cannot prove the original unapplied effect");
    const readPlain = async file => {
      await assertPlainIsolationPath(path.dirname(file));
      const info = await lstat(file).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!info) return null;
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw refuse();
      return readFile(file);
    };
    return withInterprocessLocks([path.join(this.dataDir, "locks", `release-git-${taskRepositoryKey(repoRoot)}`)],
      releaseLease => this.#withClearDevLock(repoRoot, null, async devLease => {
        const lease = combinedLease(devLease, releaseLease);
        await lease.assertOwned();
        const journalBytes = await readPlain(journalFile);
        if (!journalBytes || sha(journalBytes) !== originalJournalSha256) throw refuse();
        const journal = JSON.parse(journalBytes), original = journal.identity;
        const target = journal.delivery, merge = journal.merges?.[0];
        if (original?.policy !== "manual-main-dev-sync-v1" || original.operationId !== operationId
            || sha(JSON.stringify(original)) !== originalIdentityHash || !samePath(original.repositoryRoot, repoRoot)
            || original.devBranch !== this.devBranch || journal.version !== 1 || journal.next !== 1
            || journal.merging || journal.conflict || !target || Object.hasOwn(target, "readback")
            || Object.keys(target).some(key => key !== "commit" && key !== "tree")
            || target.commit !== journal.head || target.commit === original.devCommit
            || ![target.commit, target.tree, original.devCommit, original.localMainCommit, original.publishedRevision]
              .every(oid => /^[a-f0-9]{40}$/u.test(oid ?? ""))
            || journal.merges?.length !== 1 || merge?.commit !== target.commit
            || merge.resultCommit !== original.publishedRevision || merge.taskId !== `published:${operationId}`) throw refuse();
        const exactBlock = bytes => {
          const value = bytes && JSON.parse(bytes);
          return value?.publishedDevSync === originalIdentityHash && samePath(value.nativeRoot, capture);
        };
        const retired = await readPlain(refusedFile);
        const block = await readPlain(blockFile);
        const result = status => ({ status, operationId, originalIdentityHash, originalJournalSha256,
          devCommit: original.devCommit, targetCommit: target.commit, receiptFile: refusedFile });
        if (retired) {
          if (!exactBlock(retired) || exactBlock(block)) throw refuse();
          return result("already_refused_unapplied");
        }
        if (!exactBlock(block)) throw refuse();
        const devRoot = await worktreeForBranch(repoRoot, this.devBranch);
        if (!devRoot || !pathInside(this.devWorktreesRoot, devRoot) || !samePath(devRoot, original.devRoot)) throw refuse();
        const gitAt = (cwd, args) => this.#runOwned(["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
          { cwd, lease, guardRepositoryRoot: repoRoot });
        const git = args => gitAt(devRoot, args);
        const [common, top] = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"])).split(/\r?\n/u);
        if (!samePath(top, devRoot) || await publishedSyncDirectoryIdentity(devRoot) !== original.devDirectory
            || await publishedSyncDirectoryIdentity(common) !== original.commonDirectory) throw refuse();
        const branch = `refs/heads/${this.devBranch}`;
        const native = path.join(capture, "repository");
        await assertPlainIsolationPath(native);
        if (await gitAt(native, ["rev-parse", "HEAD^{commit}"]) !== target.commit
            || await gitAt(native, ["rev-parse", "HEAD^{tree}"]) !== target.tree) throw refuse();
        const pending = ["index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"];
        const paths = (await git(["rev-parse", "--path-format=absolute", ...pending.flatMap(name => ["--git-path", name])])).split(/\r?\n/u);
        const inProgress = await Promise.all(paths.map(file => lstat(file).catch(error => {
          if (error.code === "ENOENT") return null;
          throw error;
        })));
        if (paths.length !== pending.length || inProgress.some(Boolean)
            || (await git(["ls-files", "-v", "-z"])).split("\0").some(entry => /^[a-zS] /u.test(entry))
            || await git(["status", "--porcelain=v1", "--ignore-submodules=none", "--untracked-files=all"])
            || await git(["symbolic-ref", "-q", "HEAD"]) !== branch
            || await git(["rev-parse", "HEAD^{commit}", `${branch}^{commit}`, "refs/heads/main^{commit}"])
              !== [original.devCommit, original.devCommit, original.localMainCommit].join("\n")) throw refuse();
        await lease.assertOwned();
        if (!(await readPlain(journalFile))?.equals(journalBytes) || !(await readPlain(blockFile))?.equals(block)) throw refuse();
        await mkdir(path.dirname(refusedFile), { recursive: true });
        // The atomic move is the refusal receipt. Both the original guard bytes
        // and native journal survive; there is no interval with neither guard nor receipt.
        await rename(blockFile, refusedFile);
        return result("refused_unapplied");
      }, { publishedSyncRecovery: true }), { signal: taskOperationExecution()?.signal });
  }

  async synchronizeMainIntoDev({ projectRoot, publishedRevision = null,
    publishedSync = null, validatePublishedSync = null, manualSync = null, agreedMainSync = null,
    nativeResolutionReview = null, completedCheckpoint = null } = {}) {
    const expectedMainCommit = agreedMainSync
      ? exactCommitId(agreedMainSync.expectedMainCommit, "agreed local main revision")
      : exactCommitId(publishedRevision, "published revision");
    if (agreedMainSync && (publishedRevision || publishedSync || validatePublishedSync || manualSync || nativeResolutionReview)) {
      throw new Error("Agreed local main synchronization cannot use delivery authority");
    }
    if (completedCheckpoint && !agreedMainSync) throw new Error("Completed checkpoint requires its original agreed main synchronization");
    const repoRoot = await repositoryRoot(projectRoot);
    if (nativeResolutionReview && !manualSync) throw Error("Native compatibility review requires its original manual sync");
    const synchronize = releaseLease => this.#withClearDevLock(repoRoot, null, async (lease) => {
      if (agreedMainSync) {
        const { operationId, workspaceId } = agreedMainSync;
        const previousMainCommit = exactCommitId(agreedMainSync.previousMainCommit, "previous local main revision");
        if (typeof operationId !== "string" || !operationId || operationId !== operationId.trim()
            || operationId.length > 200 || operationId.includes("\0") || typeof workspaceId !== "string" || !workspaceId.trim()) {
          throw new Error("Agreed local main synchronization requires an exact original operation and workspace");
        }
        if (previousMainCommit === expectedMainCommit) {
          throw new Error("Agreed local main synchronization requires the exact new main");
        }
        if (completedCheckpoint) {
          return this.#readCompletedAgreedMainCheckpoint({ repoRoot, agreedMainSync, completedCheckpoint, lease, releaseLease });
        }
        await this.#runOwned(["merge-base", "--is-ancestor", previousMainCommit, expectedMainCommit], { cwd: repoRoot, lease });
        return this.#synchronizePublishedMainOwned({ repoRoot, expectedMainCommit, currentLocalMain: expectedMainCommit,
          publishedSync: agreedMainSync, previousMainCommit, lease });
      }
      const currentLocalMain = await localMainCommit(repoRoot);
      if (manualSync) {
        if (publishedSync || validatePublishedSync) throw Error("Manual sync authority differs");
        const refusal = this.#manualSyncRefusalPath(await this.#integrationBlockFile(repoRoot), manualSync.operationId);
        if (await lstat(refusal).catch(error => {
          if (error.code === "ENOENT") return null;
          throw error;
        })) throw Error("Original manual sync was refused before dev changed");
        await releaseLease.assertOwned();
        let assertCurrent;
        const delivery = await this.#readManualDeliveryOwned(repoRoot, manualSync.delivery, [], lease,
          recheck => { assertCurrent = recheck; });
        if (!assertCurrent) throw Error("Manual sync content proof is absent");
        if (delivery.revision !== expectedMainCommit) throw Error("Manual sync revision differs from installed delivery");
        const sync = mathRoot => this.#synchronizePublishedMainOwned({ repoRoot, mathRoot, expectedMainCommit, currentLocalMain,
          publishedSync: manualSync, manualDelivery: delivery, lease, nativeResolutionReview,
          validatePublishedSync: () => assertCurrent(combinedLease(lease, releaseLease)) });
        if (samePath(delivery.publishedRepository.root, repoRoot)) return sync(repoRoot);
        const objects = this.createNativeObjectStore({ sourceRoot: repoRoot, lease });
        return objects.withInputMath({ sources: [
            { sourceRoot: repoRoot, inputs: [exactCommitId(manualSync.expectedDevCommit, "expected dev revision")] },
            { sourceRoot: delivery.publishedRepository.root, inputs: [expectedMainCommit] },
        ] }, ({ repository }) => sync(repository));
      }
      let verifySynchronization = null;
      if (currentLocalMain !== expectedMainCommit) {
        const publication = await this.readPublication();
        const published = publicationStateRepositories(publication ?? {})
          .find((entry) => samePath(entry.root, repoRoot))?.revision;
        if (!publication?.generation || published !== expectedMainCommit) {
          throw new Error(
            `published revision ${expectedMainCommit} is not the accepted local main ${currentLocalMain}`,
          );
        }
        verifySynchronization = async () => {
          await lease.assertOwned();
          await this.#acceptedMainBootstrapPublication(repoRoot, expectedMainCommit, publication.generation);
          if (await localMainCommit(repoRoot) !== currentLocalMain) {
            throw new Error("Published synchronization local main changed");
          }
          const remote = await this.#runOwned(["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"],
            { cwd: repoRoot, lease });
          await this.#runOwned(["merge-base", "--is-ancestor", expectedMainCommit, remote], { cwd: repoRoot, lease });
          await this.#runOwned(["merge-base", "--is-ancestor", currentLocalMain, expectedMainCommit], { cwd: repoRoot, lease });
        };
      }
      if (publishedSync) {
        return this.#synchronizePublishedMainOwned({ repoRoot, expectedMainCommit, currentLocalMain,
          publishedSync, validatePublishedSync, verifySynchronization, lease });
      }
      return this.#synchronizeMainIntoDevOwned({
        repoRoot,
        expectedMainCommit,
        observedMainCommit: expectedMainCommit,
        verifySynchronization,
        lease,
      });
    }, { publishedSyncRecovery: !!(publishedSync || manualSync || agreedMainSync) });
    return manualSync || agreedMainSync ? withInterprocessLocks([path.join(this.dataDir, "locks", `release-git-${taskRepositoryKey(repoRoot)}`)],
      synchronize, { signal: taskOperationExecution()?.signal }) : synchronize(null);
  }

  async #readCompletedAgreedMainCheckpoint({ repoRoot, agreedMainSync, completedCheckpoint, lease, releaseLease }) {
    const { operationId, workspaceId, previousMainCommit, expectedMainCommit, expectedDevCommit } = agreedMainSync;
    const { originalRepositoryRoot, journalSha256 } = completedCheckpoint;
    const refuse = () => Object.assign(new Error("Completed checkpoint does not match the original main synchronization"), {
      code: "PUBLISHED_DEV_SYNC_UNKNOWN",
    });
    if (!path.isAbsolute(originalRepositoryRoot ?? "") || samePath(originalRepositoryRoot, repoRoot)
        || !/^[a-f0-9]{64}$/u.test(journalSha256 ?? "")) throw refuse();
    const policy = "agreed-main-dev-sync-v1";
    const key = createHash("sha256").update(JSON.stringify([policy, taskRepositoryKey(originalRepositoryRoot), operationId]))
      .digest("hex").slice(0, 24);
    const root = path.join(this.dataDir, "task-native-merges", key);
    const file = path.join(root, "merge.json");
    const readJournal = async () => {
      await assertPlainIsolationPath(root);
      const info = await lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (!info?.isFile() || info.isSymbolicLink()) throw refuse();
      const bytes = await readFile(file);
      if (createHash("sha256").update(bytes).digest("hex") !== journalSha256) throw refuse();
      return JSON.parse(bytes);
    };
    const journal = await readJournal();
    const { identity } = journal;
    if (identity?.policy !== policy || identity.operationId !== operationId || identity.workspaceId !== workspaceId
        || !samePath(identity.repositoryRoot, originalRepositoryRoot) || identity.devBranch !== this.devBranch
        || identity.previousMainCommit !== previousMainCommit || identity.localMainCommit !== expectedMainCommit
        || identity.publishedRevision !== expectedMainCommit || identity.devCommit !== expectedDevCommit) throw refuse();
    const target = completedAgreedMainSyncTarget(journal, identity, this.devBranch);
    const expectedCommon = path.join(repoRoot, ".git");
    const inspectGitCustody = async (directory, pointer = null) => {
      await assertPlainIsolationPath(directory);
      const top = await lstat(directory, { bigint: true });
      if (!top.isDirectory() || !top.ino) throw refuse();
      const fingerprint = createHash("sha256");
      const observe = (file, info) => {
        fingerprint.update(JSON.stringify([file, String(info.dev), String(info.ino), String(info.nlink),
          String(info.birthtimeNs), String(info.ctimeNs), String(info.size)]));
      };
      if (pointer) {
        const info = await lstat(pointer, { bigint: true });
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw refuse();
        observe(pointer, info);
      }
      const visit = async (directory, info) => {
        observe(directory, info);
        for (const name of (await readdir(directory)).sort()) {
          const file = path.join(directory, name);
          const entry = await lstat(file, { bigint: true });
          if (entry.isSymbolicLink() || entry.dev !== top.dev || !entry.ino) throw refuse();
          if (entry.isDirectory()) await visit(file, entry);
          else {
            if (!entry.isFile() || entry.nlink !== 1n) throw refuse();
            observe(file, entry);
          }
        }
      };
      await visit(directory, top);
      return { physical: `${top.dev}:${top.ino}`, fingerprint: fingerprint.digest("hex") };
    };
    // The top-level common directory alone cannot identify shared refs or packs.
    await inspectGitCustody(expectedCommon);
    const devRoot = await worktreeForBranch(repoRoot, this.devBranch);
    if (!devRoot || !pathInside(this.devWorktreesRoot, devRoot)) throw refuse();
    const git = (args, options) => this.#runOwned([
      "--no-optional-locks", "--no-lazy-fetch", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args,
    ], { ...options, cwd: devRoot, lease, guardRepositoryRoot: repoRoot,
      env: Object.fromEntries(Object.keys(process.env).filter(key => /^GIT_/iu.test(key)).map(key => [key, undefined])) });
    const unsafePaths = ["objects/info/alternates", "objects/info/http-alternates", "index.lock",
      "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"];
    const inspect = async () => {
      await assertPlainIsolationPath(devRoot);
      const pointer = path.join(devRoot, ".git");
      const custody = await inspectGitCustody(expectedCommon, pointer);
      if (!/^.+:\d+:\d+$/u.test(identity.commonDirectory ?? "")
          || identity.commonDirectory.endsWith(`:${custody.physical}`)) throw refuse();
      const directories = await git(["rev-parse", "--path-format=absolute", "--git-common-dir", "--absolute-git-dir", "--show-toplevel",
        ...unsafePaths.flatMap(name => ["--git-path", name])]);
      const [common, linked, worktree, ...statePaths] = directories.split(/\r?\n/u);
      if (statePaths.length !== unsafePaths.length || !samePath(common, expectedCommon)
          || !samePath(path.dirname(linked), path.join(expectedCommon, "worktrees"))
          || !samePath(worktree, devRoot)) throw refuse();
      const states = await Promise.all(statePaths.map(gitPath => lstat(gitPath)
        .catch(error => { if (error.code !== "ENOENT") throw error; })));
      if (states.some(Boolean)) throw refuse();
      const entries = await git(["ls-files", "-v", "-z"]);
      if (entries.split("\0").some(entry => /^[a-zS] /u.test(entry))) throw refuse();
      if (await git(["symbolic-ref", "-q", "HEAD"], { acceptableExitCodes: [1] }) !== `refs/heads/${this.devBranch}`
          || await git(["rev-parse", "HEAD^{commit}"]) !== target.commit
          || await git(["rev-parse", "refs/heads/main^{commit}"]) !== identity.publishedRevision
          || await git(["rev-parse", `${target.commit}^{tree}`]) !== target.tree
          || await git(["status", "--porcelain=v1", "--ignore-submodules=none", "--untracked-files=all"])) throw refuse();
      if ((await inspectGitCustody(expectedCommon, pointer)).fingerprint !== custody.fingerprint) throw refuse();
      return custody.fingerprint;
    };
    const physical = await inspect();
    await readJournal();
    if (await inspect() !== physical) throw refuse();
    await releaseLease.assertOwned();
    await lease.assertOwned();
    return { status: "already_synchronized", integrated: true, repositoryRoot: repoRoot, projectRoot: devRoot,
      branch: this.devBranch, devHeadBefore: identity.devCommit, mainCommit: identity.publishedRevision,
      headCommit: target.commit, tree: target.tree, nativeRoot: path.join(root, "repository") };
  }

  async #synchronizePublishedMainOwned({ repoRoot, mathRoot = repoRoot, expectedMainCommit, currentLocalMain,
    publishedSync, validatePublishedSync, verifySynchronization, manualDelivery = null, previousMainCommit = null,
    lease, nativeResolutionReview = null }) {
    const published = !manualDelivery && !previousMainCommit;
    if (!previousMainCommit && (typeof validatePublishedSync !== "function" || !publishedSync.operationId
        || !publishedSync.workspaceId || !manualDelivery && (!Number.isSafeInteger(publishedSync.generation)
        || publishedSync.generation < 1 || !/^[a-f0-9]{64}$/u.test(publishedSync.candidateIdentity)
        || !Array.isArray(publishedSync.tasks) || !publishedSync.tasks.length))) {
      throw new Error("Published native synchronization requires current original finalization authority");
    }
    const devCommit = exactCommitId(publishedSync.expectedDevCommit, "expected dev revision");
    const boundDevRoot = await worktreeForBranch(repoRoot, this.devBranch);
    const devRoot = canonicalPath(boundDevRoot ?? path.join(this.devWorktreesRoot, taskRepositoryKey(repoRoot)));
    if (!devRoot || !pathInside(this.devWorktreesRoot, devRoot)) throw new Error("Published sync requires existing managed dev");
    const directoryIdentity = publishedSyncDirectoryIdentity;
    const devDirectory = await directoryIdentity(devRoot);
    const commonDir = path.resolve(repoRoot, await this.#runOwned(["rev-parse", "--git-common-dir"], { cwd: repoRoot, lease }));
    const commonDirectory = await directoryIdentity(commonDir);
    const publication = published ? await this.readPublication() : null;
    const entry = publicationStateRepositories(publication ?? {}).find(item => samePath(item.root, repoRoot));
    if (published && (!publication?.generation || entry?.revision !== expectedMainCommit)) throw new Error("Published sync publication changed");
    const publicationIdentity = previousMainCommit ? null : manualDelivery ? JSON.stringify(manualDelivery)
      : JSON.stringify({ generation: publication.generation, entry });
    const mergeBases = nativeMergeBaseFields(await this.#runOwned(
      ["merge-base", "--all", devCommit, expectedMainCommit], { cwd: mathRoot, lease, guardRepositoryRoot: repoRoot }));
    const policy = previousMainCommit ? "agreed-main-dev-sync-v1" : manualDelivery ? "manual-main-dev-sync-v1" : "published-main-dev-sync-v1";
    const identity = { policy, operationId: publishedSync.operationId,
      workspaceId: publishedSync.workspaceId, ...(previousMainCommit ? { previousMainCommit } : manualDelivery ? { manualDelivery } : {
        generation: publishedSync.generation, candidateIdentity: publishedSync.candidateIdentity, tasks: publishedSync.tasks }),
      repositoryRoot: repoRoot, devRoot, devBranch: this.devBranch, devDirectory, commonDirectory,
      devCommit, localMainCommit: currentLocalMain, publishedRevision: expectedMainCommit,
      ...mergeBases, publicationIdentity };
    const identityHash = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    // Locate the original journal even if a retry supplies a different dev or main.
    const journalKey = previousMainCommit
      ? createHash("sha256").update(JSON.stringify([policy, taskRepositoryKey(repoRoot), identity.operationId])).digest("hex")
      : identityHash;
    const root = path.join(this.dataDir, "task-native-merges", journalKey.slice(0, 24));
    const readJson = file => readFile(file, "utf8").then(JSON.parse, error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const writeJson = async (file, value) => {
      const temporary = `${file}.${randomUUID()}.tmp`;
      await writeSelectedRecord(temporary, value); await rename(temporary, file);
    };
    const blockFile = await this.#integrationBlockFile(repoRoot);
    const priorBlock = await readJson(blockFile);
    if (priorBlock && (priorBlock.publishedDevSync !== identityHash
        || previousMainCommit && !samePath(priorBlock.nativeRoot, root))) {
      throw new Error("Published sync preserves another recovery owner");
    }
    if (!boundDevRoot && !priorBlock?.publishedDevSync) throw new Error("Published sync detached dev lacks its original recovery intent");
    if (!priorBlock) await this.#assertRecoverableDev(repoRoot, devRoot, { lease });
    const fence = async ({ allowAdvancedMain = false } = {}) => {
      await lease.assertOwned();
      if (published) await validatePublishedSync();
      const retainedReview = manualDelivery && (await readJson(path.join(root, "merge.json")))?.manualCompatibilityReview;
      if (retainedReview) {
        if (!manualDelivery || retainedReview.binding?.identityHash !== taskGitIdentityHash(identity)
            || retainedReview.binding?.nativeRoot !== path.resolve(root)) throw Error("Manual review delivery context changed");
        await this.measureOperation("native:review-receipt", () => verifyManualDevResolutionReview({ dataDir: this.dataDir,
          review: retainedReview.review, binding: retainedReview.binding }));
      }
      await verifySynchronization?.();
      const current = published ? await this.readPublication() : null;
      const currentEntry = publicationStateRepositories(current ?? {}).find(item => samePath(item.root, repoRoot));
      if ((published && JSON.stringify({ generation: current?.generation, entry: currentEntry }) !== publicationIdentity)
          || !allowAdvancedMain && await localMainCommit(repoRoot) !== currentLocalMain
          || await directoryIdentity(devRoot) !== devDirectory || await directoryIdentity(commonDir) !== commonDirectory) {
        throw new Error("Published sync publication, main or directory identity changed");
      }
      if (previousMainCommit) return;
      if (!manualDelivery?.publishedRepository || samePath(manualDelivery.publishedRepository.root, repoRoot)) {
        const remote = await this.#runOwned(["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"], { cwd: repoRoot, lease });
        await this.#runOwned(["merge-base", "--is-ancestor", expectedMainCommit, remote], { cwd: repoRoot, lease });
      }
      await this.#runOwned(["merge-base", "--is-ancestor", currentLocalMain, expectedMainCommit], { cwd: mathRoot, lease, guardRepositoryRoot: repoRoot });
    };
    return this.withOperationTrace({ operationId: publishedSync.operationId }, () =>
      measureTaskOperation(previousMainCommit ? "agreed-main-dev-sync" : "published-dev-sync", () => synchronizePublishedDev({
        root, sourceRoot: mathRoot, devRoot, devBranch: this.devBranch, identity, readJson, writeJson,
        recoveryPending: !!priorBlock,
        agreedMainRecovery: previousMainCommit ? {
          blockOwned: !!priorBlock,
          readMain: () => localMainCommit(repoRoot),
        } : null,
        nativeResolutionReview,
        verifyManualReview: (review, binding) => this.measureOperation("native:review-receipt", () =>
          verifyManualDevResolutionReview({ dataDir: this.dataDir, review, binding })),
        fence,
        // Recheck mutable inputs without reading and hashing the same bytes again.
        beforeCheckout: manualDelivery ? () => validatePublishedSync() : null,
        beforeRefUpdate: manualDelivery ? () => validatePublishedSync() : null,
        beforeReadback: manualDelivery ? () => validatePublishedSync() : null,
        gitAt: (cwd, args, options = {}) => this.#runOwned(args, { ...options, cwd, lease,
          guardRepositoryRoot: repoRoot, timeoutMs: 300_000 }),
        beforeDelivery: async () => {
          await fence();
          const block = await readJson(blockFile);
          if (block && block.publishedDevSync !== identityHash) throw new Error("Published sync recovery owner changed");
          if (!block) {
            await mkdir(path.dirname(blockFile), { recursive: true });
            await writeSelectedRecord(blockFile, { publishedDevSync: identityHash, nativeRoot: root });
          }
        },
        afterDelivery: async (options) => {
          if (!manualDelivery) await fence(options);
          const block = await readJson(blockFile);
          if (block?.publishedDevSync !== identityHash) throw new Error("Published sync recovery owner changed");
          await unlink(blockFile);
        },
      }))).catch(error => {
        if (error.code !== "RELEASE_NATIVE_MERGE_CONFLICT") throw error;
        return { status: "review_required", integrated: false, code: error.code, reason: error.message,
          nativeConflictRoot: error.conflictRoot ?? path.join(root, "repository"),
          ...(error.binding ? { binding: error.binding, diffPath: error.diffPath } : {}) };
      });
  }

  async bootstrapAcceptedMainIntoDev({
    projectRoot, acceptedMainCommit, expectedDevCommit, publishedRevision,
    expectedPublicationGeneration, expectedMergeBaseCommit, requestId,
    reviewedChangelogFile = null, expectedResolvedTree = null, expectedResultTree = null,
  } = {}) {
    const main = exactCommitId(acceptedMainCommit, "accepted local main");
    const oldDev = exactCommitId(expectedDevCommit, "expected managed dev");
    const published = exactCommitId(publishedRevision, "durable published revision");
    const generation = String(expectedPublicationGeneration ?? "").trim();
    if (!generation || generation.length > 200) {
      throw new Error("Accepted-main bootstrap requires exact publication generation");
    }
    const base = exactCommitId(expectedMergeBaseCommit, "expected main/dev merge base");
    const hasReviewFile = reviewedChangelogFile != null;
    const hasResolvedTree = expectedResolvedTree != null;
    if (hasReviewFile !== hasResolvedTree) {
      throw new Error("Accepted-main bootstrap needs both reviewed CHANGELOG bytes and exact resolved tree");
    }
    const resolvedTree = hasResolvedTree ? exactCommitId(expectedResolvedTree, "reviewed resolved tree") : null;
    if (expectedResultTree != null && typeof expectedResultTree !== "string") {
      throw new Error("Accepted-main bootstrap expected result tree must be a Git tree id");
    }
    const expectedTree = expectedResultTree == null ? null : exactCommitId(expectedResultTree, "expected result tree");
    const id = String(requestId ?? "").trim();
    if (!id || id.length > 200 || id.includes("\0")) {
      throw new Error("Accepted-main bootstrap requires one bounded request id");
    }
    const repoRoot = await repositoryRoot(projectRoot);
    return this.#withClearDevLock(repoRoot, null, async (lease) => {
      const devRoot = await worktreeForBranch(repoRoot, this.devBranch);
      if (!devRoot || !pathInside(this.devWorktreesRoot, devRoot)) {
        throw new Error("Accepted-main bootstrap requires the existing managed dev worktree");
      }
      await this.#assertRecoverableDev(repoRoot, devRoot, { lease });
      const receipt = await this.#readAcceptedMainBootstrapReceipt(repoRoot, id);
      if (receipt) {
        if (receipt.version !== 2 || receipt.phase !== "completed"
          || receipt.requestId !== id || !samePath(receipt.repositoryRoot, repoRoot)
          || receipt.mainCommit !== main || receipt.oldDevCommit !== oldDev
          || receipt.publishedRevision !== published || receipt.publicationGeneration !== generation
          || receipt.mergeBaseCommit !== base || (receipt.reviewedResolvedTree ?? null) !== resolvedTree
          || (receipt.expectedResultTree ?? null) !== expectedTree
          || (expectedTree && receipt.resultTree !== expectedTree)) {
          throw new Error("Accepted-main bootstrap request identity changed");
        }
        const current = await this.#runOwned(["rev-parse", `refs/heads/${this.devBranch}^{commit}`], {
          cwd: repoRoot, lease,
        });
        if (await gitMaybe(["merge-base", "--is-ancestor", receipt.integrationCommit, current], {
          cwd: repoRoot,
        }) === null) throw new Error("Accepted-main bootstrap completed dev identity was replaced");
        return { status: "completed_replay", integrated: true, ...receipt, headCommit: current };
      }
      await this.#acceptedMainBootstrapPublication(repoRoot, published, generation);
      await this.#acceptedMainBootstrapMain(repoRoot, main);
      const devHead = await this.#runOwned(["rev-parse", `refs/heads/${this.devBranch}^{commit}`], {
        cwd: repoRoot, lease,
      });
      const [worktreeHead, branch, status, bases] = await Promise.all([
        runGit(["rev-parse", "HEAD^{commit}"], { cwd: devRoot }),
        runGit(["symbolic-ref", "--quiet", "HEAD"], { cwd: devRoot }),
        runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: devRoot }),
        runGit(["merge-base", "--all", oldDev, main], { cwd: repoRoot }),
      ]);
      if (devHead !== oldDev || worktreeHead !== oldDev || branch !== `refs/heads/${this.devBranch}`) {
        throw new Error("Accepted-main bootstrap managed dev CAS changed");
      }
      if (status) throw new Error("Accepted-main bootstrap requires a clean managed dev worktree");
      if (bases !== base) throw new Error("Accepted-main bootstrap ancestry proof changed");
      if (!await this.#acceptedMainBootstrapPublishedAncestry(repoRoot, published, main, base, lease)) {
        throw new Error("Accepted-main bootstrap published ancestry proof changed");
      }
      if (await gitMaybe(["merge-base", "--is-ancestor", main, oldDev], { cwd: repoRoot }) !== null) {
        if (expectedTree) {
          const currentTree = await this.#runOwned(["rev-parse", oldDev + "^{tree}"], { cwd: repoRoot, lease });
          if (currentTree !== expectedTree) throw new Error("Accepted-main bootstrap result tree changed");
        }
        return { status: "already_current", integrated: true, mainCommit: main, headCommit: oldDev };
      }
      await this.#assertAcceptedMainBootstrapModificationsOnly(devRoot, base, main, lease, oldDev);
      let reviewedChangelogBytes = null;
      if (hasReviewFile) {
        const source = path.resolve(String(reviewedChangelogFile));
        const sourceStat = await lstat(source);
        if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
          throw new Error("Accepted-main bootstrap reviewed CHANGELOG source must be a regular file");
        }
        reviewedChangelogBytes = await readFile(source);
      }
      let mergeActive = false;
      let casStarted = false;
      let conflicts = [];
      let reviewedConflictApplied = false;
      try {
        try {
          await this.#runOwned([
            "-c", "user.name=Agent Hub", "-c", "user.email=agent-hub@local.invalid",
            "merge", "--no-ff", "--no-commit", main,
          ], { cwd: devRoot, timeoutMs: 300_000, lease });
          mergeActive = true;
        } catch (error) {
          if (error?.processTreeStopped === false) throw error;
          const mergeHead = path.resolve(await runGit(["rev-parse", "--git-path", "MERGE_HEAD"], { cwd: devRoot }));
          mergeActive = await access(mergeHead).then(() => true, () => false);
          if (!mergeActive) throw error;
          conflicts = String(await this.#runOwned([
            "diff", "--name-only", "--diff-filter=U", "-z",
          ], { cwd: devRoot, lease })).split("\0").filter(Boolean);
          if (!conflicts.length) throw error;
          if (resolvedTree && conflicts.length === 1 && conflicts[0] === "CHANGELOG.md") {
            await writeFile(path.join(devRoot, "CHANGELOG.md"), reviewedChangelogBytes);
            await this.#runOwned(["add", "--", "CHANGELOG.md"], { cwd: devRoot, lease });
            const reviewedTree = await this.#runOwned(["write-tree"], { cwd: devRoot, lease });
            if (reviewedTree !== resolvedTree) {
              throw new Error("Accepted-main bootstrap reviewed resolution tree changed");
            }
            reviewedConflictApplied = true;
          } else {
            await this.#runOwned(["merge", "--abort"], { cwd: devRoot, lease });
            mergeActive = false;
            const restored = await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: devRoot });
            const restoredHead = await runGit(["rev-parse", "HEAD^{commit}"], { cwd: devRoot });
            if (restored || restoredHead !== oldDev) throw new Error("Accepted-main bootstrap conflict rollback is unproved");
            return { status: "conflict", integrated: false, conflicts, mainCommit: main, headCommit: oldDev };
          }
        }
        const resultTree = await this.#runOwned(["write-tree"], { cwd: devRoot, lease });
        if (expectedTree && resultTree !== expectedTree) {
          throw new Error("Accepted-main bootstrap result tree changed");
        }
        await this.#assertAcceptedMainBootstrapModificationsOnly(devRoot, oldDev, resultTree, lease);
        if (resolvedTree && (!reviewedConflictApplied || resultTree !== resolvedTree)) {
          throw new Error("Accepted-main bootstrap reviewed conflict proof was not applied");
        }
        const integrationCommit = await this.#runOwned([
          "-c", "user.name=Agent Hub", "-c", "user.email=agent-hub@local.invalid",
          "commit-tree", resultTree, "-p", oldDev, "-p", main,
        ], { cwd: repoRoot, lease, input: "merge(agent-hub): bootstrap accepted local main into dev\n" });
        await this.#runOwned(["merge", "--abort"], { cwd: devRoot, lease });
        mergeActive = false;
        const restored = await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: devRoot });
        const restoredHead = await runGit(["rev-parse", "HEAD^{commit}"], { cwd: devRoot });
        if (restored || restoredHead !== oldDev) throw new Error("Accepted-main bootstrap pre-CAS restore is unproved");
        await lease.assertOwned();
        await this.#acceptedMainBootstrapPublication(repoRoot, published, generation);
        await this.#acceptedMainBootstrapMain(repoRoot, main);
        const currentBase = await this.#runOwned(["merge-base", "--all", oldDev, main], { cwd: repoRoot, lease });
        if (currentBase !== base) throw new Error("Accepted-main bootstrap ancestry changed before CAS");
        if (!await this.#acceptedMainBootstrapPublishedAncestry(repoRoot, published, main, base, lease)) {
          throw new Error("Accepted-main bootstrap published ancestry changed before CAS");
        }
        const record = {
          version: 2, kind: "accepted-local-main-bootstrap-v1", repositoryRoot: repoRoot,
          devRoot, devBranch: this.devBranch, requestId: id, oldDevCommit: oldDev,
          mainCommit: main, publishedRevision: published, publicationGeneration: generation,
          mergeBaseCommit: base, reviewedResolvedTree: resolvedTree,
          ...(expectedTree ? { expectedResultTree: expectedTree } : {}),
          integrationCommit, resultTree, createdAt: new Date().toISOString(),
        };
        const file = this.#devBootstrapRecoveryFile(repoRoot);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, {
          encoding: "utf8", flag: "wx", mode: 0o600,
        });
        casStarted = true;
        await this.#runOwned(["update-ref", "--stdin"], {
          cwd: repoRoot, lease,
          input: `start\nverify refs/heads/main ${main}\nupdate refs/heads/${this.devBranch} ${integrationCommit} ${oldDev}\nprepare\ncommit\n`,
        });
        const recovered = await this.#recoverDevBootstrapTransaction(repoRoot, devRoot, lease);
        if (!recovered?.recovered) throw new Error("Accepted-main bootstrap CAS outcome is unknown");
        let publicationCurrent = true;
        try {
          await this.#acceptedMainBootstrapPublication(repoRoot, published, generation);
        } catch (error) {
          if (error.message !== "Accepted-main bootstrap publication provenance changed") throw error;
          publicationCurrent = false;
        }
        return {
          status: publicationCurrent ? "merged" : "merged_publication_advanced",
          integrated: true, publicationCurrent, mainCommit: main, devHeadBefore: oldDev,
          headCommit: integrationCommit, resultTree, mergeBaseCommit: base,
          reviewedResolvedTree: resolvedTree, requestId: id,
        };
      } catch (error) {
        if (error?.processTreeStopped === false) throw error;
        // After the CAS boundary the durable record, not an in-process retry,
        // owns reconciliation of an unknown effect.
        if (casStarted) throw error;
        if (mergeActive) {
          await this.#runOwned(["merge", "--abort"], { cwd: devRoot, lease });
        }
        await this.#recoverDevBootstrapTransaction(repoRoot, devRoot, lease);
        throw error;
      }
    });
  }

  async prepare({ validateOwner, ...params } = {}) {
    return this.withTaskLock(params.taskId, lease => {
      validateOwner?.();
      return this.prepareOwned({ ...params, lease });
    });
  }

  async prepareOwned({ taskId, taskNumber = null, projectRoot, lease = null, dependencyMode = "skip", dependencyOverrideReason = null, claimOperationId = null,
    allowIntegratedDependency = false } = {}) {
    return measureTaskOperation("prepare-task", () => this.#prepareOwned({
      taskId, taskNumber, projectRoot, lease, dependencyMode, dependencyOverrideReason, claimOperationId, allowIntegratedDependency,
    }));
  }

  async #ensureTaskScratch(worktree, projectRoot, lease) {
    const scratch = path.join(projectRoot, "WIP");
    await assertPlainIsolationPath(scratch);
    const relative = path.relative(worktree, scratch).split(path.sep).join("/");
    const ignored = target => gitMaybe(["check-ignore", "--no-index", "--", target], { cwd: worktree });
    await lease.assertOwned();
    await mkdir(scratch, { recursive: true });
    // Without a trailing slash Git checks the directory entry itself, not
    // the local patterns for children of WIP.
    if (await ignored(relative)) return;

    // A worktree-local WIP rule takes precedence over tracked ancestor rules.
    // The wildcard ignores this control file itself and every scratch child.
    const ignoreFile = path.join(scratch, ".gitignore");
    const file = await lstat(ignoreFile).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (file && (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1)) {
      throw Error("WIP ignore must be a plain local file");
    }
    const rules = file ? await readFile(ignoreFile, "utf8") : "";
    const patterns = rules.split(/\r?\n/u);
    const allChildren = patterns.findLastIndex(pattern => pattern === "*" || pattern === "/*");
    const admitsScratch = pattern => pattern.startsWith("!") && pattern !== "!.gitignore" && pattern !== "!/.gitignore";
    if (allChildren < 0 || patterns.slice(allChildren + 1).some(admitsScratch)) {
      const tracked = await this.#runOwned(["ls-files", "--", relative + "/.gitignore"], { cwd: worktree, lease });
      if (tracked) throw Error("Tracked WIP/.gitignore does not ignore all scratch files");
      await lease.assertOwned();
      await appendFile(ignoreFile, rules ? "\n*\n" : "*\n", "utf8");
    }
    if (!await ignored(relative + "/.agent-hub-wip-probe")) throw Error("WIP scratch is not ignored");
  }

  async #prepareOwned({ taskId, taskNumber, projectRoot, lease, dependencyMode, dependencyOverrideReason, claimOperationId,
    allowIntegratedDependency }) {
    if (!["skip", "ensure", "verify"].includes(dependencyMode)) throw new Error("Invalid Task dependency mode");
    const id = normalizedTaskId(taskId);
    const custody = this.#claimNamespace(id);
    if (custody) {
      if (dependencyOverrideReason != null) throw new Error("Custody cannot override a prior release wait");
      const workspace = await this.readIndependentClaimNamespaceOwned({ state: custody, lease });
      if (![custody.source.repositoryRoot, custody.source.projectRoot, workspace.projectRoot].some(root => samePath(root, projectRoot))) {
        throw new Error("Task custody does not match the selected logical repository");
      }
      if (dependencyMode !== "skip") {
        const lockfiles = await trackedNpmLockfiles(custody.namespace.root, workspace.projectRoot);
        if (lockfiles.length) await withInterprocessLocks([path.join(this.dataDir, "locks", `task-dependencies-${id}-${custody.namespace.epoch}`)], async dependencyLease => {
          const taskDependencyLease = combinedLease(lease, dependencyLease);
          await this.prepareDependencies({ projectRoot: workspace.projectRoot, lockfiles,
            verify: dependencyMode === "verify", lease: taskDependencyLease,
            directoryReuse: true,
            resolveMainProjectRoot: async () => await gitMaybe(["symbolic-ref", "--quiet", "HEAD"], {
              cwd: custody.source.repositoryRoot,
            }) === "refs/heads/main" ? custody.source.projectRoot : null,
            sharedDependencies: this.#sharedDependencies(workspace.projectRoot, taskDependencyLease),
            runNpm: (args, options) => this.#runOwnedNpm(args, options) });
        });
      }
      await this.#ensureTaskScratch(custody.namespace.root, workspace.projectRoot, lease);
      return workspace;
    }
    await requiredGuardLease(lease).assertOwned();
    await this.#assertNoProcessTreeGuard(id);
    const selectedRoot = canonicalPath(projectRoot);
    const refuseSource = async (cause, activeLease, reason) => {
      const hasOperation = typeof claimOperationId === "string" && Boolean(claimOperationId);
      if (!hasOperation && !reason) throw cause;
      await activeLease.assertOwned();
      const refusal = new TaskClaimSourceAdmissionError(cause, reason);
      if (hasOperation) {
        this.#claimSourceAdmissionErrors.set(refusal, Object.freeze({
          version: 1, kind: "task-git-source-admission-v1", phase: "before-prepare",
          taskId: id, operationId: claimOperationId, projectRoot: selectedRoot,
          ...(reason ? { reason } : {}),
        }));
      }
      throw refusal;
    };
    let selection, repoRoot;
    try {
      // These commands only discover source identity; no refs, worktrees,
      // dependency preparation or Task assignment have been admitted yet.
      const selectedWorktreeRoot = await worktreeRoot(selectedRoot);
      selection = taskSparseCheckoutSelection(selectedWorktreeRoot, selectedRoot);
      repoRoot = await repositoryRoot(projectRoot);
    } catch (error) {
      return refuseSource(error, lease);
    }
    let prepareEntered = false;
    const prepareWorkspace = async (ownedLease) => {
      await requiredGuardLease(ownedLease).assertOwned();
      prepareEntered = true;
      let overrideWaitRef = null;
      if (dependencyOverrideReason != null) {
        const reason = String(dependencyOverrideReason).trim();
        if (!reason || reason.length > 2000) throw new Error("Dependency override requires a concise explicit user instruction");
        if (await access(this.#withdrawalFile(repoRoot)).then(() => true, () => false)) {
          throw new Error("Resolve the pending Task withdrawal before overriding a release wait");
        }
        overrideWaitRef = this.#releaseWaitRef(id, repoRoot);
      } else {
        await this.#assertTaskReleaseWait(id, repoRoot, { allowIntegratedDependency });
      }
      const repoKey = taskRepositoryKey(repoRoot);
      const branch = taskBranchName(id, repoRoot, taskNumber);
      const baseRef = this.#custodyBaseRef(id, repoKey);
      let baseCommit = await gitMaybe(["rev-parse", "--verify", `${baseRef}^{commit}`], { cwd: repoRoot });
      const overriddenWait = overrideWaitRef
        ? await gitMaybe(["rev-parse", "--verify", overrideWaitRef], { cwd: repoRoot })
        : null;
      if (!baseCommit) {
        baseCommit = await this.withPublication(async () => {
          await ownedLease.assertOwned();
          const main = await localMainCommit(repoRoot);
          const publication = await this.readPublication();
          const published = publicationStateRepositories(publication ?? {}).find(entry => samePath(entry.root, repoRoot));
          if (published && published.revision !== main && await gitMaybe([
            "merge-base", "--is-ancestor", exactCommitId(published.revision, "published main"), main,
          ], { cwd: repoRoot }) === null) {
            return refuseSource(undefined, ownedLease, "main-behind-publication");
          }
          await this.#runOwned(["update-ref", "--stdin"], {
            cwd: repoRoot,
            input: [
              "start", `verify refs/heads/main ${main}`, `create ${baseRef} ${main}`,
              ...(overriddenWait ? [`delete ${overrideWaitRef} ${overriddenWait}`] : []),
              "prepare", "commit", "",
            ].join("\n"),
            lease: ownedLease,
          });
          return main;
        });
        const pinned = await this.#runOwned(["rev-parse", "--verify", `${baseRef}^{commit}`], {
          cwd: repoRoot, lease: ownedLease,
        });
        if (pinned !== baseCommit) {
          throw new Error("Task base ref did not preserve the accepted local main identity");
        }
      } else if (overriddenWait) {
        await this.#runOwned(["update-ref", "-d", overrideWaitRef, overriddenWait], { cwd: repoRoot, lease: ownedLease });
      }
      const taskRootPath = path.join(this.taskWorktreesRoot, id, repoKey);
      await this.#alignExistingTaskBranch({
        repositoryRoot: repoRoot,
        worktreeRoot: taskRootPath,
        branch,
        lease: ownedLease,
      });
      const sourceBase = await branchExists(repoRoot, branch) ? null : await projectTaskSource(
        (args, options) => this.#runOwned(args, { ...options, cwd: repoRoot, lease: ownedLease }), baseCommit);
      const taskWorktree = await this.#ensureBranchWorktree({
        repositoryRoot: repoRoot,
        branch,
        worktreeRoot: taskRootPath,
        managedRoot: path.join(this.taskWorktreesRoot, id),
        startCommit: sourceBase ?? baseCommit,
        noCheckout: true,
        lease: ownedLease,
      });
      const taskRoot = taskWorktree.root;
      await this.#ensureSparseTaskWorktree({
        taskId: id,
        worktreeRoot: taskRoot,
        selection,
        created: taskWorktree.created,
        lease: ownedLease,
      });
      const scopedProjectRoot = canonicalPath(path.resolve(taskRoot, selection.relativePath));
      if (!pathInside(taskRoot, scopedProjectRoot)) {
        throw new Error("Task project root escaped its managed worktree");
      }
      await this.#ensureTaskScratch(taskRoot, scopedProjectRoot, ownedLease);
      const headCommit = await this.#runOwned(["rev-parse", "HEAD^{commit}"], {
        cwd: taskRoot, lease: ownedLease,
      });
      const projection = sourceBase ? { base: sourceBase } : await taskSourceProjection(
        (args, options) => this.#runOwned(args, { ...options, cwd: repoRoot, lease: ownedLease }),
        { baseCommit, resultCommit: headCommit });
      return {
        taskId: id,
        repositoryRoot: repoRoot,
        projectRoot: scopedProjectRoot,
        branch,
        baseRef,
        baseCommit,
        headCommit,
        gitBaseline: { repoRoot, tree: projection?.base ?? baseCommit },
      };
    };
    // Ordinary Claim owns only its Task refs and worktree. The base-ref
    // transaction above independently compares the accepted main commit.
    const workspace = await (dependencyOverrideReason != null
      ? this.#withClearDevLock(repoRoot, lease, prepareWorkspace)
      : prepareWorkspace({ ...lease, guardScope: "task" })).catch(async error => {
      const repositoryKey = taskRepositoryKey(repoRoot);
      const lockPath = path.join(this.dataDir, "locks", `task-git-dev-${repositoryKey}.lock`);
      const timedOutPath = interprocessLockAdmissionTimeoutPath(error);
      if (!prepareEntered && typeof claimOperationId === "string" && claimOperationId
          && timedOutPath && samePath(timedOutPath, lockPath)) {
        await requiredGuardLease(lease).assertOwned();
        const refusal = new TaskClaimLockAdmissionError();
        this.#claimLockAdmissionErrors.set(refusal, Object.freeze({
          version: 1, kind: "task-git-dev-lock-admission-v1", phase: "before-prepare",
          taskId: id, operationId: claimOperationId, repositoryRoot: repoRoot, repositoryKey, lockPath,
        }));
        throw refusal;
      }
      throw error;
    });
    if (dependencyMode !== "skip") {
      const taskRoot = await worktreeRoot(workspace.projectRoot);
      const lockfiles = await trackedNpmLockfiles(taskRoot, workspace.projectRoot);
      const dependencyLock = path.join(this.dataDir, "locks", `task-dependencies-${id}-${taskRepositoryKey(repoRoot)}`);
      if (lockfiles.length > 0) {
        await withInterprocessLocks([dependencyLock], async (dependencyLease) => {
          const taskDependencyLease = combinedLease(lease, dependencyLease);
          await taskDependencyLease.assertOwned();
          await this.prepareDependencies({
            projectRoot: workspace.projectRoot,
            lockfiles,
            verify: dependencyMode === "verify",
            lease: taskDependencyLease,
            directoryReuse: true,
            resolveMainProjectRoot: async () => await gitMaybe(["symbolic-ref", "--quiet", "HEAD"], {
              cwd: repoRoot,
            }) === "refs/heads/main" ? path.join(repoRoot, selection.relativePath) : null,
            sharedDependencies: this.#sharedDependencies(workspace.projectRoot, taskDependencyLease),
            runNpm: (args, options) => this.#runOwnedNpm(args, options),
          });
          await taskDependencyLease.assertOwned();
        });
      }
    }
    await lease.assertOwned();
    return workspace;
  }

  async assertInitialNativeTestOwned(evidence, { lease, record = null } = {}) {
    await requiredGuardLease(lease).assertOwned();
    const identity = evidence.identity;
    const managed = await this.managedRepositoryRoot(identity.sourceRoot,
      { taskId: evidence.taskId, taskNumber: evidence.taskNumber });
    if (!managed || !samePath(managed, evidence.projectRoot)) throw new Error("Initial native Integrate source is not its exact managed Task checkout");
    const git = (args, cwd = identity.sourceRoot) => this.#runOwned(args, { cwd, lease });
    if (identity.returnedResultCommit) {
      await git(["merge-base", "--is-ancestor", identity.returnedResultCommit, identity.sourceCommit]);
    }
    if (await git(["rev-parse", "HEAD^{commit}"]) !== identity.sourceCommit
        || await git(["rev-parse", "HEAD^{tree}"]) !== identity.sourceTree
        || await git(["symbolic-ref", "--quiet", "--short", "HEAD"]) !== identity.sourceBranch
        || await git(["status", "--porcelain=v1", "--untracked-files=all"])
        || await localMainCommit(managed) !== identity.mainCommit) throw new Error("Initial native Integrate exact source or main changed");
    if (record && (record.before !== identity.devCommit || record.mainCommit !== identity.mainCommit
        || JSON.stringify(record.initialNativeTest) !== JSON.stringify(evidence))) throw new Error("Initial native Integrate original dev/source intent changed");
    const dev = await git(["rev-parse", `refs/heads/${this.devBranch}^{commit}`], managed);
    if (dev !== identity.devCommit && dev !== record?.target) throw new Error("Initial native Integrate exact dev changed");
  }

  async #readCustodyWip(root, source) {
    if (source.origin === "registered-base") {
      if (!Array.isArray(source.wipPaths) || source.wipPaths.length || source.wipDigest !== claimCustodyHash([])) {
        throw new Error("Registered base cannot replace discovered Task WIP");
      }
      return { digest: claimCustodyHash([]), records: [] };
    }
    return readClaimCustodyWip(root, source.wipPaths);
  }

  async #reuseUnassignedBase({ taskId, taskNumber, source, lease, registeredProjectRoot }) {
    const id = normalizedTaskId(taskId);
    if (!registeredProjectRoot || !samePath(source.projectRoot, registeredProjectRoot)) {
      throw new Error("Unassigned base must be the current registered project root");
    }
    const repoRoot = await repositoryRoot(registeredProjectRoot);
    const repoKey = taskRepositoryKey(repoRoot);
    const branch = taskBranchName(id, repoRoot, taskNumber);
    // No existing Task artifact is discarded or silently replaced by local main.
    // An interrupted old prepare must be pinned through the managed-source route.
    const priorRoot = await lstat(path.join(this.taskWorktreesRoot, id)).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const refs = (await this.#runOwned(["for-each-ref", "--format=%(refname)"], { cwd: repoRoot, lease })).split(/\r?\n/);
    if (priorRoot || refs.some(ref => ref === `refs/heads/${branch}`
        || ref === `refs/heads/${taskBranchName(id, repoRoot)}` || ref.includes(`/${id}/`) || ref.endsWith(`/${id}`))) {
      throw new Error("Discovered prior Task source or refs require an exact preserved managed-source handoff");
    }
    const headCommit = await localMainCommit(repoRoot);
    const tree = await this.#runOwned(["rev-parse", `${headCommit}^{tree}`], { cwd: repoRoot, lease });
    if (source.headCommit !== headCommit || source.baseCommit !== headCommit || source.tree !== tree || source.branch !== branch
        || source.repositoryRoot && !samePath(source.repositoryRoot, repoRoot)) throw new Error("Pinned registered base changed");
    const pinned = { ...source, origin: "registered-base" };
    await this.#readCustodyWip(await worktreeRoot(registeredProjectRoot), pinned);
    await requiredGuardLease(lease).assertOwned();
    return { taskId, origin: "registered-base", repositoryRoot: repoRoot, projectRoot: canonicalPath(registeredProjectRoot),
      branch, baseRef: taskBaseRef(id, repoKey), baseCommit: headCommit, headCommit,
      gitBaseline: { repoRoot, tree: headCommit }, wipDigest: source.wipDigest };
  }

  async reuseClaimWorkspaceOwned(params = {}) {
    const { taskId, taskNumber, source, lease, unassigned = false, registeredProjectRoot = null } = params;
    await requiredGuardLease(lease).assertOwned();
    await this.#assertNoProcessTreeGuard(taskId);
    const repoRoot = await this.managedRepositoryRoot(source.projectRoot, { taskId, taskNumber });
    if (!repoRoot && unassigned) return this.#reuseUnassignedBase({ taskId, taskNumber, source, lease, registeredProjectRoot });
    if (!repoRoot) throw new Error("Custody source is not this managed Task workspace");
    if (source.origin === "registered-base" || unassigned && (!registeredProjectRoot
        || !samePath(repoRoot, await repositoryRoot(registeredProjectRoot)))) throw new Error("Custody registered repository differs");
    const taskRoot = await worktreeRoot(source.projectRoot);
    const git = args => this.#runOwned(args, { cwd: taskRoot, lease });
    const headCommit = await git(["rev-parse", "HEAD^{commit}"]);
    if (headCommit !== source.headCommit || await git(["rev-parse", "HEAD^{tree}"]) !== source.tree
        || await git(["status", "--porcelain=v1", "--untracked-files=all"])) throw new Error("Custody source identity or clean state changed");
    const inventory = await readClaimCustodyWip(taskRoot, source.wipPaths);
    if (inventory.digest !== source.wipDigest
        || (await readClaimCustodyWip(taskRoot, source.wipPaths)).digest !== inventory.digest) throw new Error("Custody WIP differs from the saved handoff");
    const baseRef = this.#custodyBaseRef(normalizedTaskId(taskId), taskRepositoryKey(repoRoot));
    const baseCommit = await git(["rev-parse", `${baseRef}^{commit}`]);
    const branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if ((source.baseCommit && source.baseCommit !== baseCommit) || (source.branch && source.branch !== branch)
        || (source.repositoryRoot && source.repositoryRoot !== repoRoot)) throw new Error("Custody registered source baseline changed");
    await requiredGuardLease(lease).assertOwned();
    return { taskId, repositoryRoot: repoRoot, projectRoot: canonicalPath(source.projectRoot), branch,
      baseRef, baseCommit, headCommit, gitBaseline: { repoRoot, tree: baseCommit }, wipDigest: inventory.digest };
  }

  planIndependentClaimNamespace(params) {
    const { taskId, source, requestId, originalHash } = params;
    const epoch = claimCustodyHash({ taskId, requestId, originalHash, source });
    return { epoch, root: path.join(this.dataDir, "task-custody", epoch.slice(0, 32), "repository"),
      repositoryKey: taskRepositoryKey(source.repositoryRoot), logicalRepositoryRoot: source.repositoryRoot,
      refPrefix: `refs/agent-hub/task-custody/${epoch.slice(0, 32)}` };
  }

  async stageIndependentClaimNamespaceOwned(params) {
    const { state, lease } = params;
    await requiredGuardLease(lease).assertOwned();
    const { source, namespace } = state;
    const root = namespace.root;
    const expected = this.planIndependentClaimNamespace({ taskId: state.taskId, source,
      requestId: state.requestId, originalHash: state.originalHash });
    if (claimCustodyHash(expected) !== claimCustodyHash(namespace)) throw new Error("Independent namespace plan changed");
    const parent = path.dirname(root);
    const physicalData = await realpath(this.dataDir);
    let directory = this.dataDir;
    for (const segment of path.relative(this.dataDir, parent).split(path.sep)) {
      if (!segment || segment === "..") throw new Error("Invalid independent custody namespace");
      directory = path.join(directory, segment);
      const entry = await lstat(directory).catch(e => { if (e.code === "ENOENT") return null; throw e; });
      if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) throw new Error("Custody parent is aliased or not a directory");
      if (!entry) await mkdir(directory);
      if (!pathInside(physicalData, await realpath(directory))) throw new Error("Custody parent escaped its data owner");
    }
    const intentFile = path.join(parent, "intent.json");
    const prior = await readFile(intentFile, "utf8").then(JSON.parse, e => { if (e.code === "ENOENT") return null; throw e; });
    if (prior && claimCustodyHash(prior) !== claimCustodyHash(namespace)) throw new Error("Namespace staging is owned by another intent");
    const existingRoot = await lstat(root).catch(e => { if (e.code === "ENOENT") return null; throw e; });
    if (existingRoot && (!existingRoot.isDirectory() || existingRoot.isSymbolicLink()
        || (!prior && (await readdir(root)).length))) throw new Error("Custody refuses an unowned or aliased source namespace");
    const existingGit = existingRoot && await lstat(path.join(root, ".git")).catch(e => { if (e.code === "ENOENT") return null; throw e; });
    if (existingGit && (!existingGit.isDirectory() || existingGit.isSymbolicLink())) throw new Error("Custody cannot reuse linked Git");
    if (!prior) await writeSelectedRecord(intentFile, namespace);
    await mkdir(root, { recursive: true });
    // init/fetch by immutable object identity are repeatable private staging,
    // not Task prepare/ensure. No linked Git/common objects/hardlink clone.
    const git = args => this.#runOwned(args, { cwd: root, lease });
    await git(["init", "-b", source.branch]);
    if (process.platform === "win32") await git(["config", "core.longpaths", "true"]);
    await git(["config", "core.autocrlf", "false"]);
    if (await access(path.join(root, ".git", "objects", "info", "alternates")).then(() => true, () => false)
        || await access(path.join(root, ".git", "shallow")).then(() => true, () => false)) throw new Error("Custody requires independent full Git objects");
    for (const commit of new Set([source.headCommit, source.baseCommit])) {
      if (await gitMaybe(["cat-file", "-e", `${commit}^{commit}`], { cwd: root }) === null) {
        await git(["fetch", "--no-tags", "--no-write-fetch-head", source.repositoryRoot, commit]);
      }
      await git(["rev-list", "--objects", "--missing=error", commit]);
    }
    const branch = `refs/heads/${source.branch}`;
    const head = await gitMaybe(["rev-parse", "--verify", branch], { cwd: root });
    if (head && head !== source.headCommit) throw new Error("Private staged branch changed; refusing overwrite");
    if (!head) await git(["update-ref", branch, source.headCommit, "0".repeat(40)]);
    await git(["symbolic-ref", "HEAD", branch]);
    if (!await access(path.join(root, ".git", "index")).then(() => true, () => false)) await git(["checkout"]);
    if (await git(["rev-parse", "HEAD^{tree}"]) !== source.tree || await git(["status", "--porcelain=v1", "--untracked-files=all"])) {
      throw new Error("Independent source did not materialize its exact clean tree");
    }
    const sourceRoot = await worktreeRoot(source.projectRoot);
    const wip = await this.#readCustodyWip(sourceRoot, source);
    if (wip.digest !== source.wipDigest) throw new Error("Legacy WIP changed before snapshot");
    await copyClaimCustodyWip(sourceRoot, root, wip);
    await copyClaimCustodyWip(sourceRoot, path.join(parent, "retained-wip"), wip);
    if ((await this.#readCustodyWip(root, source)).digest !== wip.digest) throw new Error("Independent WIP copy differs");
    const baseRef = `${namespace.refPrefix}/base`;
    const base = await gitMaybe(["rev-parse", "--verify", baseRef], { cwd: root });
    if (base && base !== source.baseCommit) throw new Error("Private base changed");
    if (!base) await git(["update-ref", baseRef, source.baseCommit, "0".repeat(40)]);
    const sourceRef = `${namespace.refPrefix}/source`;
    const retainedSource = await gitMaybe(["rev-parse", "--verify", sourceRef], { cwd: root });
    if (retainedSource && retainedSource !== source.headCommit) throw new Error("Retained custody source changed");
    if (!retainedSource) await git(["update-ref", sourceRef, source.headCommit, "0".repeat(40)]);
    const workspace = { taskId: state.taskId, repositoryRoot: source.repositoryRoot,
      projectRoot: canonicalPath(path.join(root, path.relative(sourceRoot, source.projectRoot))),
      branch: source.branch, baseRef, baseCommit: source.baseCommit, headCommit: source.headCommit,
      custodyEpoch: namespace.epoch, gitBaseline: { repoRoot: source.repositoryRoot, tree: source.baseCommit, custodyEpoch: namespace.epoch }, wipDigest: wip.digest };
    const result = { ...namespace, workspace };
    const snapshotFile = path.join(parent, "snapshot.json");
    const saved = await readFile(snapshotFile, "utf8").then(JSON.parse, e => { if (e.code === "ENOENT") return null; throw e; });
    if (saved && claimCustodyHash(saved) !== claimCustodyHash(result)) throw new Error("Independent snapshot differs on exact staging retry");
    if (!saved) await writeSelectedRecord(snapshotFile, result);
    return result;
  }

  async readIndependentClaimNamespaceOwned(params) {
    const { state, lease, exactInitial = false } = params;
    await requiredGuardLease(lease).assertOwned();
    const { namespace } = state;
    const expected = this.planIndependentClaimNamespace({ taskId: state.taskId, source: state.source,
      requestId: state.planRequestId ?? state.requestId, originalHash: state.originalHash });
    const { workspace, ...identity } = namespace;
    if (!workspace || claimCustodyHash(expected) !== claimCustodyHash(identity)) throw new Error("Namespace authority changed");
    const root = namespace.root;
    const physical = await realpath(root);
    if (!samePath(root, physical) || !(await lstat(path.join(root, ".git"))).isDirectory()
        || await access(path.join(root, ".git", "objects", "info", "alternates")).then(() => true, () => false)
        || !samePath(await runGit(["rev-parse", "--absolute-git-dir"], { cwd: root }), path.join(root, ".git"))) {
      throw new Error("Private custody source shares or aliases mutable Git");
    }
    const recorded = JSON.parse(await readFile(path.join(path.dirname(root), "snapshot.json"), "utf8"));
    if (claimCustodyHash(recorded) !== claimCustodyHash(namespace)) throw new Error("Durable namespace snapshot differs");
    if (await runGit(["rev-parse", `${namespace.refPrefix}/source^{commit}`], { cwd: root }) !== state.source.headCommit) {
      throw new Error("Retained custody history reference changed");
    }
    const headCommit = await this.#runOwned(["rev-parse", "HEAD^{commit}"], { cwd: root, lease });
    if (await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root }) !== workspace.branch
        || await runGit(["rev-parse", `${workspace.baseRef}^{commit}`], { cwd: root }) !== workspace.baseCommit) throw new Error("Namespace branch/base authority changed");
    if (exactInitial && (headCommit !== workspace.headCommit
        || await runGit(["status", "--porcelain=v1", "--untracked-files=all"], { cwd: root })
        || (await this.#readCustodyWip(root, state.source)).digest !== state.source.wipDigest)) throw new Error("Initial namespace snapshot changed before takeover");
    return { ...workspace, headCommit };
  }

  worktreeTaskScope(projectRoot) {
    if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)) return null;
    const candidate = canonicalPath(projectRoot);
    if (!pathInside(this.taskWorktreesRoot, candidate)) return null;
    const [taskId, repositoryKey] = path.relative(this.taskWorktreesRoot, candidate).split(path.sep);
    if (!/^[a-z0-9][a-z0-9._-]{2,79}$/u.test(taskId) || !/^[a-f0-9]{12}$/u.test(repositoryKey)) {
      return { taskId: null };
    }
    return { taskId, repositoryKey, checkout: path.join(this.taskWorktreesRoot, taskId, repositoryKey) };
  }

  async taskWorktreeIsAbsent(checkout) {
    return lstat(checkout).then(() => false, error => error.code === "ENOENT");
  }

  async preparedTaskEditDirectory(projectRoot, identity) {
    try {
      const [gitRoot, repository] = await Promise.all([worktreeRoot(projectRoot), repositoryRoot(projectRoot)]);
      const checkout = path.join(this.taskWorktreesRoot, normalizedTaskId(identity.taskId), taskRepositoryKey(repository));
      const directory = path.resolve(checkout, path.relative(gitRoot, projectRoot));
      const source = await this.managedSourceWorkingDirectory(directory, identity);
      return source && samePath(projectRoot, source) ? directory : null;
    } catch {
      return null;
    }
  }

  async managedRepositoryRoot(projectRoot, identity) {
    const workspace = await this.#managedWorktreeForDirectory(projectRoot, identity);
    return workspace?.repositoryRoot ?? null;
  }

  async managedSourceWorkingDirectory(projectRoot, identity) {
    const workspace = await this.#managedWorktreeForDirectory(projectRoot, identity);
    if (!workspace) return null;
    if (workspace.sourceWorkingDirectory) return workspace.sourceWorkingDirectory;
    const { repositoryRoot, taskRoot, candidate } = workspace;
    // Prepare applies the source path relative to the checkout to the Task worktree.
    // Use the inverse mapping for authorization and keep the Thread's cwd for selection.
    const source = canonicalPath(path.resolve(repositoryRoot, path.relative(taskRoot, candidate)));
    return pathInside(repositoryRoot, source) ? source : null;
  }

  async #managedWorktreeForDirectory(projectRoot, { taskId, taskNumber = null } = {}) {
    const expectedTaskId = String(taskId ?? "").trim();
    if (!expectedTaskId) return null;
    const id = normalizedTaskId(expectedTaskId);
    const candidate = canonicalPath(projectRoot);
    const custody = this.#claimNamespace(id);
    if (custody) {
      return samePath(candidate, custody.namespace.workspace.projectRoot)
        ? { repositoryRoot: custody.source.repositoryRoot, sourceWorkingDirectory: custody.source.projectRoot }
        : null;
    }
    if (!pathInside(this.taskWorktreesRoot, candidate)) return null;
    try {
      const taskRoot = await worktreeRoot(candidate);
      if (!pathInside(taskRoot, candidate) || !pathInside(this.taskWorktreesRoot, taskRoot)) return null;
      const ownerTaskId = path.relative(this.taskWorktreesRoot, taskRoot).split(path.sep)[0];
      if (normalizedTaskId(ownerTaskId) !== id) return null;
      const repoRoot = await repositoryRoot(taskRoot);
      const expectedRoot = path.join(this.taskWorktreesRoot, id, taskRepositoryKey(repoRoot));
      if (!samePath(taskRoot, expectedRoot) || !samePath(await realpath(candidate), candidate)) return null;
      const branch = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: taskRoot });
      const numberedBranch = String(taskNumber ?? "").trim();
      if (branch !== taskBranchName(id, repoRoot)
        && !(isTaskNumberBranch(numberedBranch) && branch === numberedBranch)) return null;
      return { repositoryRoot: repoRoot, taskRoot, candidate };
    } catch {
      return null;
    }
  }

  async sourceDirectoryForManagedWorktree(directory, taskById) {
    if (!directory || !path.isAbsolute(directory)) return null;
    const scope = this.worktreeTaskScope(directory);
    if (!scope?.taskId) return null;
    const { taskId, repositoryKey, checkout } = scope;
    const task = taskById(taskId);
    if (task?.id !== taskId) return null;
    const subdirectory = path.relative(checkout, canonicalPath(directory));
    if (task.status === "done" && await this.taskWorktreeIsAbsent(checkout)) {
      // The exact archived Task owns the original repository after Close.
      const matching = (task.gitReferences ?? []).filter(({ projectRoot }) => (
        typeof projectRoot === "string" && path.isAbsolute(projectRoot)
        && taskRepositoryKey(projectRoot) === repositoryKey
      ));
      return matching.length === 1 ? path.join(matching[0].projectRoot, subdirectory) : null;
    }
    const repository = await this.managedRepositoryRoot(checkout, { taskId, taskNumber: task.taskNumber });
    if (!repository || taskRepositoryKey(repository) !== repositoryKey) return null;
    return path.join(repository, subdirectory);
  }

  async snapshot(params = {}) {
    return this.withTaskLock(params.taskId, (lease) => this.snapshotOwned({ ...params, lease }));
  }

  async snapshotOwned({ taskId, taskNumber = null, projectRoot, turnId = null, summary = "", lease = null,
    [ordinaryTestSnapshot]: ordinary = false } = {}) {
    return measureTaskOperation("snapshot", () => this.#snapshotOwned({ taskId, taskNumber, projectRoot, turnId, summary, lease, ordinary }));
  }

  async #readPreparedTestTask({ taskId, taskNumber, projectRoot, repoRoot, lease }) {
    const id = normalizedTaskId(taskId);
    if (this.#claimNamespace(id)) return null;
    const repoKey = taskRepositoryKey(repoRoot);
    const branch = taskBranchName(id, repoRoot, taskNumber);
    const taskRoot = canonicalPath(path.join(this.taskWorktreesRoot, id, repoKey));
    const registered = await worktreeForBranch(repoRoot, branch);
    if (!registered || !samePath(registered, taskRoot)) return null;
    const selection = taskSparseCheckoutSelection(await worktreeRoot(projectRoot), projectRoot);
    const scopedRoot = canonicalPath(path.resolve(taskRoot, selection.relativePath));
    if (!pathInside(taskRoot, scopedRoot)) return null;
    const headCommit = await cleanBranchHead(
      (args, options) => this.#runOwned(args, { ...options, cwd: taskRoot, lease }), branch);
    if (!headCommit) return null;
    const baseRef = this.#custodyBaseRef(id, repoKey);
    const [baseCommit, patterns, cone, mergePath, changelogs] = await Promise.all([
      gitMaybe(["rev-parse", "--verify", `${baseRef}^{commit}`], { cwd: repoRoot }),
      gitMaybe(["sparse-checkout", "list"], { cwd: taskRoot }),
      gitMaybe(["config", "--bool", "core.sparseCheckoutCone"], { cwd: taskRoot }),
      runGit(["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"], { cwd: taskRoot }),
      runGit(["ls-files", "-z", "--", ":(glob)**/CHANGELOG.md"], { cwd: taskRoot }),
    ]);
    if (!baseCommit || patterns !== selection.patterns.join("\n")
        || cone !== String(selection.cone)
        || await lstat(mergePath).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; })) {
      return null;
    }
    const materialized = await Promise.all(changelogs.split("\0").filter(Boolean).map(name =>
      access(path.resolve(taskRoot, name)).then(() => true, () => false)));
    if (materialized.some(Boolean)) return null;
    await lease.assertOwned();
    const rebased = await effectiveRebasedTaskBase(
      (args, options) => this.#runOwned(args, { ...options, cwd: repoRoot, lease }),
      taskRebaseRefPrefix(id, repoKey), headCommit, baseCommit);
    return { taskRoot, headCommit, workspace: {
      taskId: id, repositoryRoot: repoRoot, projectRoot: scopedRoot, branch, baseRef, baseCommit: rebased?.base ?? baseCommit,
      ...(rebased ? { rebaseBaseRef: rebased.ref } : {}),
      gitBaseline: { repoRoot, tree: rebased?.base ?? baseCommit },
    } };
  }

  async #snapshotOwned({ taskId, taskNumber, projectRoot, turnId, summary, lease, ordinary }) {
    await requiredGuardLease(lease).assertOwned();
    await this.#assertNoProcessTreeGuard(taskId);
    const repoRoot = this.#claimNamespace(normalizedTaskId(taskId))?.source.repositoryRoot ?? await repositoryRoot(projectRoot);
    const prepare = owner => this.prepareOwned({ taskId, taskNumber, projectRoot, lease: owner,
      allowIntegratedDependency: ordinary || Boolean(owner[ordinaryTestCutover]) });
    const capture = async (workspace, taskRoot, owner, observedHead) => {
      const headCommit = observedHead ?? await this.#runOwned(["rev-parse", "HEAD^{commit}"], { cwd: taskRoot, lease: owner });
      const git = (args, options) => this.#runOwned(args, { ...options, cwd: taskRoot, lease: owner });
      const rebased = observedHead ? null : await effectiveRebasedTaskBase(git,
        taskRebaseRefPrefix(workspace.taskId, taskRepositoryKey(workspace.repositoryRoot)), headCommit, workspace.baseCommit);
      const baseCommit = rebased?.base ?? workspace.baseCommit;
      const projected = await taskSourceProjection(git, { baseCommit, resultCommit: headCommit });
      const diff = await git([
        "-c", "core.quotePath=false", "diff", "--name-status", "--find-renames",
        projected?.base ?? baseCommit, headCommit, "--",
      ]);
      return {
        ...workspace,
        baseCommit,
        ...(rebased ? { rebaseBaseRef: rebased.ref, gitBaseline: { repoRoot: workspace.repositoryRoot, tree: projected?.base ?? baseCommit } } : {}),
        headCommit,
        changedFiles: changedFilesFromNameStatus(diff, workspace.repositoryRoot),
        resultSnapshot: { repoRoot: workspace.repositoryRoot, tree: headCommit,
          ...(workspace.custodyEpoch ? { custodyEpoch: workspace.custodyEpoch } : {}) },
      };
    };
    if (ordinary) {
      const reader = { ...lease, guardScope: "task" };
      const prepared = await this.#readPreparedTestTask({ taskId, taskNumber, projectRoot, repoRoot, lease: reader });
      if (prepared) return capture(prepared.workspace, prepared.taskRoot, reader, prepared.headCommit);
    }
    return this.#withClearDevLock(repoRoot, lease, async (ownedLease) => {
      const workspace = await prepare(ownedLease);
      const taskRoot = await worktreeRoot(workspace.projectRoot);
      const suffix = String(turnId ?? "").trim() || randomUUID();
      await commitDirtyWorktree(
        taskRoot,
        `task(${workspace.taskId.slice(0, 8)}): ${String(summary ?? "").trim() || `snapshot ${suffix}`}`,
        { lease: ownedLease },
      );
      return capture(workspace, taskRoot, ownedLease);
    });
  }

  async rebaseOnPublishedMain({ taskId, taskNumber, workspaceId, taskRevision, projectRoot,
    operationRequestId, action = "start", assertCurrent }) {
    return this.withTaskLock(taskId, async taskLease => {
      const id = normalizedTaskId(taskId);
      if (this.#claimNamespace(id)) throw new Error("Managed rebase requires the Task's registered common Git worktree");
      const repository = await repositoryRoot(projectRoot);
      const key = taskRepositoryKey(repository);
      const branch = taskBranchName(id, repository, taskNumber);
      const taskRoot = path.join(this.taskWorktreesRoot, id, key);
      if (!samePath(await worktreeForBranch(repository, branch) ?? repository, taskRoot)) {
        throw new Error("Managed Task worktree is unavailable");
      }
      await assertPlainIsolationPath(taskRoot);
      const operationKey = createHash("sha256").update(operationRequestId).digest("hex").slice(0, 24);
      const root = path.join(this.taskWorktreesRoot, id, "rebase", key, operationKey);
      const lease = { ...taskLease, guardScope: "task" };
      const env = Object.fromEntries(Object.keys(process.env).filter(key => /^GIT_/iu.test(key)).map(key => [key, undefined]));
      const gitAt = cwd => (args, options) => this.#runOwned(["--no-replace-objects", "--no-lazy-fetch", ...args],
        { ...options, cwd, lease, env, guardRepositoryRoot: repository });
      const git = gitAt(repository);
      const readPublishedMain = async () => {
        const publication = await this.readPublication();
        const entry = publicationStateRepositories(publication ?? {}).find(item => samePath(item.root, repository));
        const main = await git(["rev-parse", "--verify", "refs/heads/main^{commit}"]);
        if (!publication?.generation || entry?.revision !== main
            || (entry.tree && entry.tree !== await git(["rev-parse", main + "^{tree}"]))) {
          throw new Error("Task rebase requires main at the recorded published revision");
        }
        return { main, generation: publication.generation, entryHash: createHash("sha256").update(JSON.stringify(entry)).digest("hex") };
      };
      return runManagedTaskRebase({
        git, gitTask: gitAt(taskRoot), gitConflict: gitAt, lease, root,
        binding: { taskId: id, workspaceId, taskRevision, operationRequestId, repository, branch },
        baseRef: this.#custodyBaseRef(id, key), prefix: taskRebaseRefPrefix(id, key),
        action, readPublishedMain, assertCurrent, withPublication: this.withPublication,
      });
    });
  }

  async mergeIntoDev(snapshot) {
    return this.withTaskLock(snapshot.taskId, (lease) => this.mergeIntoDevOwned(snapshot, { lease }));
  }

  async mergeIntoDevOwned(snapshot, options = {}) {
    return measureTaskOperation("integrate-dev", () => this.#mergeIntoDevOwned(snapshot, options));
  }

  async #assertSelectedAbsorptionGit(input, repoRoot, lease) {
    if (!input) return;
    const binding = normalizedSelectedAbsorption(input);
    const { declaration: d } = selectedAbsorptionHandoff({ requestId: binding.requestId, text: binding.text });
    await requiredGuardLease(lease).assertOwned();
    await this.#assertNoProcessTreeGuard(d.sourceTaskId);
    const repoKey = taskRepositoryKey(repoRoot);
    const sourceRoot = path.join(this.taskWorktreesRoot, d.sourceTaskId, repoKey);
    if (!samePath(await this.managedRepositoryRoot(sourceRoot, {
      taskId: d.sourceTaskId, taskNumber: binding.sourceTaskNumber,
    }), repoRoot)) throw selectedCompositionRequiredError("absorbed source checkout identity changed");
    const [head, base, branch, status] = await Promise.all([
      runGit(["rev-parse", "HEAD^{commit}"], { cwd: sourceRoot }),
      runGit(["rev-parse", `${this.#custodyBaseRef(d.sourceTaskId, repoKey)}^{commit}`], { cwd: repoRoot }),
      runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: sourceRoot }),
      runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: sourceRoot }),
    ]);
    if (head !== (d.preservedSourceHead ?? d.sourceCommit) || base !== d.baseCommit || status
        || branch !== taskBranchName(d.sourceTaskId, repoRoot, binding.sourceTaskNumber)
        || await runGit(["rev-parse", `refs/heads/${branch}^{commit}`], { cwd: repoRoot }) !== head) {
      throw selectedCompositionRequiredError("absorbed source HEAD/base/branch or saved cleanliness changed");
    }
    if (d.preservedSourceHead) {
      if (!binding.priorResults?.some(prior => prior.taskId === d.sourceTaskId)) {
        throw selectedCompositionRequiredError("saved source has no exact prior Integrate and return");
      }
      const suffix = (await this.#runOwned(["rev-list", "--first-parent", "--parents", "--max-count=4097",
        head, `^${d.sourceCommit}`], { cwd: repoRoot, lease })).split(/\r?\n/u).filter(Boolean);
      if (!suffix.length || suffix.length > 4096 || suffix.at(-1).split(" ")[1] !== d.sourceCommit) {
        throw selectedCompositionRequiredError("saved source is outside the first-parent history of its preserved HEAD");
      }
    }
    return { head, sourceCommit: d.sourceCommit };
  }

  #selectedMaterializationBinding(preview, lease) {
    const blobs = new Map();
    return {
      root: preview.devRoot, files: preview.worktreePlan,
      readBlob: async (blob) => {
        if (!blobs.has(blob)) blobs.set(blob, await this.#runOwned(["cat-file", "blob", blob], {
          cwd: preview.repositoryRoot, rawOutput: true, lease,
        }));
        return blobs.get(blob);
      },
      readCheckout: (paths) => readSelectedCheckoutAuthority((args, options) => this.#runOwned(args, {
        ...options, cwd: preview.devRoot, lease,
      }), paths),
    };
  }

  async #selectedCompositionForResult({ taskId, repositoryRoot: repoRoot,
    resultCommit, devHeadCommit }) {
    const id = normalizedTaskId(taskId);
    const recordsRoot = path.join(this.dataDir, "task-selected-compositions",
      id, taskRepositoryKey(repoRoot));
    const operations = await readdir(recordsRoot).catch((error) => {
      if (error?.code === "ENOENT") return [];
      throw error;
    });
    if (operations.length > 64) {
      throw new Error("Selected composition durable operation history exceeds its bound");
    }
    const matches = [];
    for (const operationId of operations) {
      const root = path.join(recordsRoot, operationId);
      const receipt = await readFile(path.join(root, "completed.json"), "utf8")
        .then(JSON.parse, (error) => {
          if (error?.code === "ENOENT") return null;
          throw error;
        });
      if (receipt?.resultCommit !== resultCommit) continue;
      const intent = JSON.parse(await readFile(path.join(root, "intent.json"), "utf8"));
      const preview = intent?.preview;
      if (![1, 2].includes(intent.version) || intent.operationId !== operationId
          || receipt.version !== intent.version || receipt.operationId !== operationId
          || preview?.taskId !== id || !samePath(preview.repositoryRoot, repoRoot)
          || preview.taskCommit !== resultCommit
          || receipt.previewHash !== preview.previewHash
          || receipt.devCommit !== preview.proofCommit
          || createHash("sha256").update(JSON.stringify({
            ...preview, previewHash: undefined,
          })).digest("hex") !== preview.previewHash) {
        throw new Error("Selected composition result receipt lacks exact durable proof");
      }
      const journalRoot = path.join(root, "materialization");
      const record = JSON.parse(await readFile(path.join(journalRoot, "record.json"), "utf8"));
      // Legacy interpretation belongs to actual v1 capture, not merely two
      // mutable headers. Retained v2-only identities cannot bypass their seal.
      if (record.version !== intent.version
          || (intent.version === 1 && (Object.hasOwn(receipt, "materializationHash")
            || Object.hasOwn(record, "checkout")
            || !Array.isArray(record.files)
            || record.files.some((file) => ["oldGitSha256", "newGitSha256", "oldSerialization"]
              .some((key) => Object.hasOwn(file, key)))))) {
        throw new Error("Selected composition historical materialization version changed");
      }
      if (receipt.version === 2) {
        if (receipt.materializationHash !== createHash("sha256").update(JSON.stringify(record)).digest("hex")) {
          throw new Error("Selected composition historical materialization binding changed");
        }
        await verifySelectedCompositionRecord(record, {
          root: preview.devRoot, journalRoot, files: preview.worktreePlan,
          readBlob: (blob) => runGit(["cat-file", "blob", blob], { cwd: repoRoot, rawOutput: true }),
        });
      }
      const retained = await readFile(path.join(root, "review.bundle"));
      if (createHash("sha256").update(retained).digest("hex") !== preview.bundleSha256) {
        throw new Error("Selected composition retained review bundle changed");
      }
      if (preview.publishedResolutionInput) {
        const retainedPublished = await readFile(path.join(root, "published-review.bundle"));
        if (createHash("sha256").update(retainedPublished).digest("hex")
            !== preview.publishedResolutionInput.resolutionBundleSha256) {
          throw new Error("Selected composition retained published resolution bundle changed");
        }
      }
      if (await gitMaybe(["merge-base", "--is-ancestor", preview.proofCommit,
        devHeadCommit], { cwd: repoRoot }) === null) {
        throw new Error("Selected composition exact integration is absent from managed dev");
      }
      const publication = await this.readPublication();
      if (publication?.generation !== preview.publicationGeneration
          || publicationStateRepositories(publication ?? {})
            .find((entry) => samePath(entry.root, repoRoot))?.revision !== preview.publishedCommit) {
        throw new Error("Selected composition publication advanced since its exact Integrate proof");
      }
      const remote = await runGit(["ls-remote", preview.remoteUrl, "refs/heads/main"], {
        cwd: repoRoot,
      });
      if (remote !== `${preview.remoteCommit}\trefs/heads/main`) {
        const remoteCommit = /^([a-f0-9]{40})\trefs\/heads\/main$/u.exec(remote)?.[1];
        const published = readNativePublishedSelectedComposition({ dataDir: this.dataDir, preview, remoteCommit });
        if (!published) throw new Error("Selected composition remote advanced since its exact Integrate proof");
      }
      matches.push(preview);
    }
    if (matches.length > 1) throw new Error("Selected composition Task result has ambiguous durable receipts");
    return matches[0] ?? null;
  }

  async previewSelectedCompositionOwned({
    taskId, taskNumber = null, projectRoot, proofCommit, bundlePath,
    bundleSha256, authority, expectedTaskRevision, lease = null,
  } = {}) {
    throw Object.assign(new Error("New Integrate conflicts use native Git resolution; legacy selected materialization is recovery-only"),
      { code: "TASK_NATIVE_GIT_REQUIRED" });
  }

  #selectedCompositionRecordRoot(preview, operationId) {
    const id = String(operationId ?? "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u.test(id)) {
      throw new Error("Selected composition operation id is not a safe durable identity");
    }
    return path.join(this.dataDir, "task-selected-compositions",
      normalizedTaskId(preview.taskId), taskRepositoryKey(preview.repositoryRoot), id);
  }

  async #selectedRecoveryVersion(root, intent, receipt = null) {
    if (![1, 2].includes(intent.version) || (receipt && receipt.version !== intent.version)) {
      throw new Error("Selected recovery explicit version changed");
    }
    const record = await readFile(path.join(root, "materialization", "record.json"), "utf8")
      .then(JSON.parse, error => { if (error.code === "ENOENT") return null; throw error; });
    if (record && (record.version !== intent.version
        || (intent.version === 1 && (Object.hasOwn(record, "checkout")
          || record.files.some(file => ["oldGitSha256", "newGitSha256", "oldSerialization"]
            .some(key => Object.hasOwn(file, key))))))) {
      throw new Error("Selected recovery materialization version changed");
    }
    if (intent.version === 1 && (intent.preview.absorptionInput
        || (receipt && Object.hasOwn(receipt, "materializationHash")))) {
      throw new Error("Selected recovery cannot reinterpret v2 authority as v1");
    }
    return intent.version;
  }

  async #selectedCompositionIntent(preview, operationId) {
    const root = this.#selectedCompositionRecordRoot(preview, operationId);
    const pathname = path.join(root, "intent.json");
    const existing = await readFile(pathname, "utf8").then(JSON.parse, (error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    if (existing) {
      const existingVersion = await this.#selectedRecoveryVersion(root, existing);
      const expected = { version: existingVersion, kind: "selected-task-composition-v1", operationId, preview };
      if (JSON.stringify(existing) !== JSON.stringify(expected)) {
        throw new Error("Selected composition original operation identity changed");
      }
      return { root, intent: existing };
    }
    throw Object.assign(new Error("Legacy materialization requires an existing original intent"),
      { code: "TASK_NATIVE_GIT_REQUIRED" });
  }

  async readSelectedCompositionOwned(preview, { operationId, lease = null, validateAbsorption = null } = {}) {
    await requiredGuardLease(lease).assertOwned();
    const root = this.#selectedCompositionRecordRoot(preview, operationId);
    const intent = await readFile(path.join(root, "intent.json"), "utf8").then(JSON.parse, (error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    if (!intent) return { status: "not_admitted" };
    if (![1, 2].includes(intent.version) || intent.kind !== "selected-task-composition-v1"
        || intent.operationId !== operationId
        || JSON.stringify(intent.preview) !== JSON.stringify(preview)) {
      throw new Error("Selected composition durable intent changed");
    }
    const receipt = await readFile(path.join(root, "completed.json"), "utf8").then(JSON.parse, (error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    const version = await this.#selectedRecoveryVersion(root, intent, receipt);
    const readFiles = version === 1 ? legacySelectedV1.readSelectedCompositionFiles : readSelectedCompositionFiles;
    const devRef = await runGit(["rev-parse", "--verify", "refs/heads/dev^{commit}"], {
      cwd: preview.repositoryRoot,
    });
    if (preview.absorptionInput && (receipt || devRef === preview.proofCommit)) {
      if (typeof validateAbsorption !== "function") {
        throw selectedCompositionRequiredError("live absorbed terminal fence unavailable");
      }
      validateAbsorption();
      await this.#assertSelectedAbsorptionGit(preview.absorptionInput, preview.repositoryRoot, lease);
      validateAbsorption();
      await requiredGuardLease(lease).assertOwned();
    }
    if (receipt) {
      const journal = await readFiles(path.join(root, "materialization"), null, {
        ...this.#selectedMaterializationBinding(preview, lease), phase: "applied",
      });
      if (receipt.version !== version || (version === 2 && receipt.materializationHash !== createHash("sha256").update(JSON.stringify(journal)).digest("hex"))
          || receipt.operationId !== operationId
          || receipt.previewHash !== preview.previewHash
          || receipt.devCommit !== preview.proofCommit || devRef !== preview.proofCommit) {
        throw new Error("Selected composition completion receipt or dev ref changed");
      }
      const [head, status, resultRef] = await Promise.all([
        runGit(["rev-parse", "HEAD^{commit}"], { cwd: preview.devRoot }),
        runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: preview.devRoot }),
        gitMaybe(["rev-parse", "--verify", `${this.#custodyResultRef(preview.taskId,
          taskRepositoryKey(preview.repositoryRoot))}^{commit}`], { cwd: preview.repositoryRoot }),
      ]);
      if (head !== preview.proofCommit || status || resultRef !== preview.taskCommit) {
        throw new Error("Selected composition completed receipt lacks exact clean Git readback");
      }
      return { status: "applied", proof: preview, receipt };
    }
    if (devRef === preview.devCommit) return { status: "before_cas", proof: preview };
    if (devRef === preview.proofCommit) return { status: "after_cas", proof: preview };
    throw new Error("Selected composition dev ref is neither old nor exact reviewed CAS result");
  }

  async applySelectedCompositionOwned(preview, { operationId, lease = null, validateAbsorption = null } = {}) {
    await requiredGuardLease(lease).assertOwned();
    await this.#assertNoProcessTreeGuard(preview.taskId);
    return this.#withClearDevLock(preview.repositoryRoot, lease, async (ownedLease) => {
      const { root, intent } = await this.#selectedCompositionIntent(preview, operationId);
      const version = intent.version;
      const readFiles = version === 1 ? legacySelectedV1.readSelectedCompositionFiles : readSelectedCompositionFiles;
      const prepareFiles = version === 1 ? legacySelectedV1.prepareSelectedCompositionFiles : prepareSelectedCompositionFiles;
      const applyFiles = version === 1 ? legacySelectedV1.applySelectedCompositionFiles : applySelectedCompositionFiles;
      const resultRef = this.#custodyResultRef(preview.taskId, taskRepositoryKey(preview.repositoryRoot));
      const materializationBinding = this.#selectedMaterializationBinding(preview, ownedLease);
      const state = await this.readSelectedCompositionOwned(preview, { operationId, lease: ownedLease, validateAbsorption });
      if (state.status === "applied") return state;
      if (state.status === "before_cas") {
        if (preview.absorptionInput) {
          if (typeof validateAbsorption !== "function") throw selectedCompositionRequiredError("live absorbed Task fence unavailable");
          validateAbsorption();
          await this.#assertSelectedAbsorptionGit(preview.absorptionInput, preview.repositoryRoot, ownedLease);
        }
        const [main, base, task, dev, taskStatus, devStatus, publication, remoteOutput,
          currentResultRef, configuredRemote, taskBranch, devBranch] = await Promise.all([
          runGit(["rev-parse", "--verify", "refs/heads/main^{commit}"], { cwd: preview.repositoryRoot }),
          runGit(["rev-parse", "--verify", `${this.#custodyBaseRef(preview.taskId,
            taskRepositoryKey(preview.repositoryRoot))}^{commit}`], { cwd: preview.repositoryRoot }),
          runGit(["rev-parse", "HEAD^{commit}"], { cwd: preview.taskRoot }),
          runGit(["rev-parse", "HEAD^{commit}"], { cwd: preview.devRoot }),
          runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: preview.taskRoot }),
          runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: preview.devRoot }),
          this.readPublication(),
          this.#runOwned(["ls-remote", preview.remoteUrl, "refs/heads/main"], {
            cwd: preview.repositoryRoot, lease: ownedLease,
          }),
          gitMaybe(["rev-parse", "--verify", `${resultRef}^{commit}`], { cwd: preview.repositoryRoot }),
          runGit(["remote", "get-url", "origin"], { cwd: preview.repositoryRoot }),
          runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: preview.taskRoot }),
          runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: preview.devRoot }),
        ]);
        if (main !== preview.acceptedLocalMainCommit || base !== preview.taskBaseCommit
            || task !== preview.taskCommit || dev !== preview.devCommit || taskStatus || devStatus
            || configuredRemote !== preview.remoteUrl || taskBranch !== preview.branch
            || devBranch !== this.devBranch
            || currentResultRef !== preview.resultRefBefore
            || publication?.generation !== preview.publicationGeneration
            || publicationStateRepositories(publication ?? {})
              .find((entry) => samePath(entry.root, preview.repositoryRoot))?.revision !== preview.publishedCommit
            || remoteOutput !== `${preview.remoteCommit}\trefs/heads/main`) {
          const refusal = new Error("Selected composition inputs changed before its Git CAS; no ref effect");
          refusal.code = "SELECTED_COMPOSITION_NO_EFFECT";
          throw refusal;
        }
        const bundleBytes = await readFile(preview.bundlePath);
        if (createHash("sha256").update(bundleBytes).digest("hex") !== preview.bundleSha256) {
          const refusal = new Error("Selected composition reviewed bundle changed before Git CAS");
          refusal.code = "SELECTED_COMPOSITION_NO_EFFECT";
          throw refusal;
        }
        const retainedBundle = path.join(root, "review.bundle");
        const retained = await readFile(retainedBundle).catch((error) => {
          if (error?.code === "ENOENT") return null;
          throw error;
        });
        if (!retained) await writeFile(retainedBundle, bundleBytes, { flag: "wx" });
        else if (!retained.equals(bundleBytes)) throw new Error("Selected composition retained bundle changed");
        await this.#runOwned(["bundle", "verify", retainedBundle], {
          cwd: preview.repositoryRoot, lease: ownedLease,
        });
        await this.#runOwned(["bundle", "unbundle", retainedBundle], {
          cwd: preview.repositoryRoot, lease: ownedLease,
        });
        if (preview.publishedResolutionInput) {
          const published = preview.publishedResolutionInput;
          const bytes = await readFile(published.resolutionBundlePath);
          if (createHash("sha256").update(bytes).digest("hex") !== published.resolutionBundleSha256) {
            const refusal = new Error("Selected composition published resolution bundle changed before Git CAS");
            refusal.code = "SELECTED_COMPOSITION_NO_EFFECT";
            throw refusal;
          }
          const retainedPath = path.join(root, "published-review.bundle");
          const existing = await readFile(retainedPath).catch((error) => {
            if (error?.code === "ENOENT") return null;
            throw error;
          });
          if (!existing) await writeFile(retainedPath, bytes, { flag: "wx" });
          else if (!existing.equals(bytes)) throw new Error("Selected composition retained published bundle changed");
          await this.#runOwned(["bundle", "verify", retainedPath], { cwd: preview.repositoryRoot, lease: ownedLease });
          await this.#runOwned(["bundle", "unbundle", retainedPath], { cwd: preview.repositoryRoot, lease: ownedLease });
        }
        const importedPlan = selectedCompositionFilePlan(await this.#runOwned([
          "diff-tree", "--raw", "-r", "-z", "--no-renames", preview.devTree, preview.proofTree,
        ], { cwd: preview.repositoryRoot, lease: ownedLease }));
        if (JSON.stringify(importedPlan) !== JSON.stringify(preview.worktreePlan)
            || await this.#runOwned(["rev-parse", `${preview.proofCommit}^{tree}`], {
              cwd: preview.repositoryRoot, lease: ownedLease,
            }) !== preview.proofTree) {
          throw new Error("Selected composition imported objects changed their exact reviewed tree");
        }
        if (preview.absorptionInput) {
          const checked = await verifySelectedCompositionObjects({ ...preview,
            git: (args, options) => runGit(args, { ...options, cwd: preview.repositoryRoot }) });
          if (checked.proofHash !== preview.proofHash) {
            throw selectedCompositionRequiredError("absorbed proof changed before materialization");
          }
        }
        const journalRoot = path.join(root, "materialization");
        const materialization = await readFile(path.join(journalRoot, "record.json"), "utf8")
          .then(() => readFiles(journalRoot, null, materializationBinding), (error) => {
            if (error?.code === "ENOENT") return null;
            throw error;
          });
        if (!materialization) await prepareFiles({
          root: preview.devRoot, journalRoot, ...materializationBinding,
        });
        const beforeCas = await this.readSelectedCompositionOwned(preview, { operationId, lease: ownedLease, validateAbsorption });
        if (beforeCas.status !== "before_cas") {
          throw new Error("Selected composition dev CAS state changed after materialization preparation");
        }
        await this.#assertSelectedAbsorptionGit(preview.absorptionInput, preview.repositoryRoot, ownedLease);
        if (preview.absorptionInput) validateAbsorption();
        const [finalPublication, finalRemote, finalMain, finalTask,
          finalTaskStatus, finalConfiguredRemote] = await Promise.all([
          this.readPublication(),
          this.#runOwned(["ls-remote", preview.remoteUrl, "refs/heads/main"], {
            cwd: preview.repositoryRoot, lease: ownedLease,
          }),
          runGit(["rev-parse", "refs/heads/main^{commit}"], { cwd: preview.repositoryRoot }),
          runGit(["rev-parse", "HEAD^{commit}"], { cwd: preview.taskRoot }),
          runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: preview.taskRoot }),
          runGit(["remote", "get-url", "origin"], { cwd: preview.repositoryRoot }),
        ]);
        if (finalPublication?.generation !== preview.publicationGeneration
            || publicationStateRepositories(finalPublication ?? {})
              .find((entry) => samePath(entry.root, preview.repositoryRoot))?.revision !== preview.publishedCommit
            || finalRemote !== `${preview.remoteCommit}\trefs/heads/main`
            || finalMain !== preview.acceptedLocalMainCommit
            || finalTask !== preview.taskCommit || finalTaskStatus
            || finalConfiguredRemote !== preview.remoteUrl) {
          const refusal = new Error("Selected composition proof changed at the last pre-CAS readback");
          refusal.code = "SELECTED_COMPOSITION_NO_EFFECT";
          throw refusal;
        }
        if (preview.publishedResolutionInput && createHash("sha256")
          .update(await readFile(preview.publishedResolutionInput.resolutionBundlePath)).digest("hex")
          !== preview.publishedResolutionInput.resolutionBundleSha256) {
          const refusal = new Error("Selected composition published resolution bundle changed at the last pre-CAS readback");
          refusal.code = "SELECTED_COMPOSITION_NO_EFFECT";
          throw refusal;
        }
        await this.#assertSelectedAbsorptionGit(preview.absorptionInput, preview.repositoryRoot, ownedLease);
        if (preview.absorptionInput) validateAbsorption();
        const preparedFiles = await readFiles(journalRoot, null, materializationBinding);
        if (version === 2) await verifySelectedCompositionFiles(preparedFiles, { ...materializationBinding, phase: "before_cas" });
        await this.#runOwned(["update-ref", "refs/heads/dev", preview.proofCommit, preview.devCommit], {
          cwd: preview.repositoryRoot, lease: ownedLease,
        });
      }
      const afterCas = await this.readSelectedCompositionOwned(preview, { operationId, lease: ownedLease, validateAbsorption });
      if (afterCas.status !== "after_cas") {
        throw new Error("Selected composition exact dev CAS cannot be proven");
      }
      const journal = await readFiles(path.join(root, "materialization"), null, materializationBinding);
      await applyFiles(journal, materializationBinding);
      await this.#runOwned(["read-tree", preview.proofTree], { cwd: preview.devRoot, lease: ownedLease });
      const [devHead, status] = await Promise.all([
        runGit(["rev-parse", "HEAD^{commit}"], { cwd: preview.devRoot }),
        runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: preview.devRoot }),
      ]);
      if (devHead !== preview.proofCommit || status) {
        throw new Error("Selected composition exact CAS was not cleanly materialized");
      }
      const oldResultRef = preview.resultRefBefore ?? "0".repeat(40);
      const observedResult = await gitMaybe(["rev-parse", "--verify", `${resultRef}^{commit}`], {
        cwd: preview.repositoryRoot,
      });
      if (observedResult !== preview.taskCommit) {
        if (observedResult !== preview.resultRefBefore) {
          throw new Error("Selected composition Task result ref changed after dev CAS");
        }
        await this.#runOwned(["update-ref", resultRef, preview.taskCommit, oldResultRef], {
          cwd: preview.repositoryRoot, lease: ownedLease,
        });
      }
      const receipt = { version, operationId, previewHash: preview.previewHash,
        ...(version === 2 ? { materializationHash: createHash("sha256").update(JSON.stringify(journal)).digest("hex") } : {}),
        devCommit: preview.proofCommit, resultCommit: preview.taskCommit };
      const completedPath = path.join(root, "completed.json");
      try {
        await writeSelectedRecord(completedPath, receipt);
      } catch (error) {
        if (error?.code !== "EEXIST"
            || JSON.stringify(JSON.parse(await readFile(completedPath, "utf8"))) !== JSON.stringify(receipt)) {
          throw error;
        }
      }
      return this.readSelectedCompositionOwned(preview, { operationId, lease: ownedLease, validateAbsorption });
    });
  }

  #nativeIntegrationFile(taskId, repoRoot, operationId) {
    return nativeIntegrationRecordFile(this.dataDir, taskId, repoRoot, operationId);
  }

  #preparedTestRef(record) {
    const key = createHash("sha256").update(record.operationId).digest("hex");
    return `refs/agent-hub/test-prepared/${record.snapshot.taskId}/${key}`;
  }

  async pendingNativeIntegrationOwned({ taskId, projectRoot, operationId, lease } = {}) {
    await requiredGuardLease(lease).assertOwned();
    const repoRoot = await repositoryRoot(projectRoot);
    const file = this.#nativeIntegrationFile(taskId, repoRoot, operationId);
    const record = await readFile(file, "utf8").then(JSON.parse, (error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!record) return null;
    if (record.version !== 1 || record.kind !== "native-task-integration-v1"
        || record.operationId !== operationId || record.snapshot.taskId !== taskId
        || !samePath(record.snapshot.repositoryRoot, repoRoot)) throw new Error("Native Integrate journal identity changed");
    return record.phase === "failed" ? null : record;
  }

  async withAppliedNativeTerminalOwned({ taskId, projectRoot, operationId, lease, nativeResolutionReview = null,
    readCommittedSuccessor = null, priorResults = null } = {}, commit) {
    const repoRoot = await repositoryRoot(projectRoot);
    return this.#withClearDevLock(repoRoot, lease, async (ownedLease) => {
      const original = await this.pendingNativeIntegrationOwned({ taskId, projectRoot, operationId, lease: ownedLease });
      const readDev = () => this.#runOwned(["rev-parse", `refs/heads/${this.devBranch}^{commit}`],
        { cwd: repoRoot, lease: ownedLease });
      if (priorResults && (!original?.target || original.target === original.before
          || [original.before, original.target].includes(await readDev()))) return null;
      if (!original?.target || original.nativeAbsorptionInput || original.nativeAbsorptionHistory
          || original.initialNativeTest) {
        throw new Error("Applied ordinary native Integrate intent is required");
      }
      let preservedDevCommit = null;
      const verify = async () => {
        await ownedLease.assertOwned();
        await this.#assertNoProcessTreeGuard(taskId);
        const record = await this.pendingNativeIntegrationOwned({ taskId, projectRoot, operationId, lease: ownedLease });
        if (JSON.stringify(record) !== JSON.stringify(original)) throw new Error("Native Integrate original intent changed");
        const s = record.snapshot;
        const currentDev = await readDev();
        if (preservedDevCommit && currentDev !== preservedDevCommit) throw new Error("Native Integrate preserved dev changed");
        preservedDevCommit = currentDev;
        // Metadata recovery retains its existing canonical successor rule.
        // An unchanged Await admission can instead prove its exact applied effect below.
        const visited = new Set();
        let tip = currentDev;
        while (!priorResults && tip !== record.target) {
          if (visited.has(tip) || typeof readCommittedSuccessor !== "function") throw new Error("Native Integrate dev has no canonical successor proof");
          visited.add(tip);
          const proof = readCommittedSuccessor(tip);
          const successor = await this.pendingNativeIntegrationOwned({ taskId: proof.taskId,
            operationId: proof.operationId, projectRoot, lease: ownedLease });
          if (!successor || successor.target !== tip || successor.snapshot.headCommit !== proof.resultCommit
              || successor.mainCommit !== record.mainCommit || !samePath(successor.devRoot, record.devRoot)
              || successor.nativeAbsorptionInput || successor.nativeAbsorptionHistory || successor.initialNativeTest) {
            throw new Error("Native Integrate successor original intent changed");
          }
          const historyAuthority = successor.nativeHistoryAuthority ? await this.#nativeHistoryAuthority(successor.snapshot,
            { mainCommit: successor.mainCommit, headCommit: successor.before }, ownedLease, successor.nativeHistoryAuthority) : null;
          const captured = await this.#readNativeTestCapture(successor);
          await assertNativePreparedComposition({
            git: (args, options = {}) => this.#runOwned(args, { ...options, cwd: successor.stageRoot, lease: ownedLease }),
            baseCommit: successor.before, tasks: [{ taskId: proof.taskId, baseCommit: successor.snapshot.baseCommit,
              resultCommit: proof.resultCommit }], merges: captured.merges, head: tip, tree: successor.targetTree,
            identity: captured.identity, historyAuthority,
          });
          await this.#nativeHistoryOrigin(successor.snapshot, successor.nativeHistoryAuthority, ownedLease);
          tip = successor.before;
        }
        const historyAuthority = record.nativeHistoryAuthority ? await this.#nativeHistoryAuthority(s,
          { mainCommit: record.mainCommit, headCommit: record.before }, ownedLease, record.nativeHistoryAuthority) : null;
        const managedRoot = await this.managedRepositoryRoot(s.projectRoot, { taskId, taskNumber: s.branch });
        if (!managedRoot || !samePath(managedRoot, repoRoot)) {
          throw new Error("Native Integrate managed source binding changed");
        }
        const git = (args, cwd = repoRoot, options = {}) =>
          this.#runOwned(["--no-optional-locks", ...args], { ...options, cwd, lease: ownedLease });
        const capture = await this.#readNativeTestCapture(record);
        if (await git(["rev-parse", "refs/heads/main^{commit}"]) !== record.mainCommit
            || await git(["rev-parse", `${s.baseRef}^{commit}`]) !== s.baseCommit
            || (!capture.merges[0].contained
              && await git(["show", "-s", "--format=%P", record.target]) !== `${record.before} ${s.headCommit}`)
            || await git(["rev-parse", `${record.target}^{tree}`]) !== record.targetTree
            || await git(["rev-parse", "refs/heads/dev^{commit}"]) !== currentDev
            || await git(["symbolic-ref", "-q", "HEAD"], s.projectRoot) !== `refs/heads/${s.branch}`
            || await git(["rev-parse", "HEAD^{commit}"], s.projectRoot) !== s.headCommit
            || await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], s.projectRoot)
            || await git(["symbolic-ref", "-q", "HEAD"], record.devRoot) !== "refs/heads/dev") {
          throw new Error("Applied native Integrate Git binding changed");
        }
        const checkouts = record.ordinaryGitObjects ? [record.devRoot] : [record.devRoot, record.stageRoot];
        for (const cwd of checkouts) {
          const expected = cwd === record.devRoot ? currentDev : record.target;
          if (await git(["rev-parse", "HEAD^{commit}"], cwd) !== expected
              || await git(["rev-parse", "HEAD^{tree}"], cwd) !== await git(["rev-parse", `${expected}^{tree}`])
              || await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], cwd)) {
            throw new Error("Applied native Integrate materialization changed");
          }
        }

          // Existing read-only composition verifier authenticates the original
          // receipt and recomputes parents/tree/full diff. Never resume merge.
          await assertNativePreparedComposition({
            git: (args, options = {}) => this.#runOwned(args, { ...options, cwd: record.stageRoot, lease: ownedLease }),
            baseCommit: record.before,
            tasks: [{ taskId, baseCommit: s.baseCommit, resultCommit: s.headCommit }],
            merges: capture.merges, head: record.target, tree: record.targetTree,
            identity: capture.identity, historyAuthority,
          });
        if (priorResults) {
          const currentGit = (args, options) => git(args, repoRoot, options);
          // The original merge must be on dev's first-parent line. Merely
          // importing the prepared commit as a side parent does not establish that.
          const parents = await currentGit(["log", "--first-parent", "--format=%P", `${record.target}..${currentDev}`]);
          if (!parents.split(/\r?\n/u).some(line => line.split(" ", 1)[0] === record.target)) {
            throw new Error("Original Integrate is outside current dev history");
          }
          await verifyDevResult(currentGit, { head: currentDev, tree: await devTree(currentGit, currentDev),
            resultCommit: s.headCommit, results: [...priorResults,
              { operationId, resultCommit: s.headCommit, baseCommit: s.baseCommit,
                devCommit: record.target, devBeforeCommit: record.before }] });
        }
        await this.#nativeHistoryOrigin(s, record.nativeHistoryAuthority, ownedLease);
        await ownedLease.assertOwned();
      };
      await verify();
      return commit({ ...original, preservedDevCommit }, verify);
    });
  }

  async assertNativeIntegrationOwned(snapshot, { operationId, lease, nativeAbsorptionInput = null,
    nativeAbsorptionHistory = null, validateAbsorption = null } = {}) {
    await requiredGuardLease(lease).assertOwned();
    await this.#assertNoProcessTreeGuard(snapshot.taskId);
    const git = (args, cwd = snapshot.projectRoot, options = {}) => this.#runOwned(args, { ...options, cwd, lease });
    const baseRef = snapshot.rebaseBaseRef ?? this.#custodyBaseRef(snapshot.taskId, taskRepositoryKey(snapshot.repositoryRoot));
    if (await cleanBranchHead((args, options) => git(args, snapshot.projectRoot, options), snapshot.branch) !== snapshot.headCommit
        || await git(["rev-parse", "--verify", `${baseRef}^{commit}`], snapshot.repositoryRoot) !== snapshot.baseCommit) {
      throw Object.assign(new Error("Native Integrate source changed before terminal persistence"), { code: "TASK_NATIVE_INTEGRATION_UNKNOWN" });
    }
    const record = operationId ? await this.pendingNativeIntegrationOwned({
      taskId: snapshot.taskId, projectRoot: snapshot.repositoryRoot, operationId, lease,
    }) : null;
    if (nativeAbsorptionHistory) {
      if (typeof validateAbsorption !== "function") throw new Error("Native accepted absorption authority missing");
      validateAbsorption();
      await this.#nativeSelectedCompositionForResult(nativeAbsorptionHistory, lease);
    }
    if (record) {
      if (record.nativeHistoryAuthority) await this.#nativeHistoryAuthority(snapshot,
        { mainCommit: record.mainCommit, headCommit: record.before }, lease, record.nativeHistoryAuthority,
        false, lease[ordinaryTestCutover]?.proof);
      if (JSON.stringify(record.nativeAbsorptionInput ?? null) !== JSON.stringify(nativeAbsorptionInput)
          || JSON.stringify(record.nativeAbsorptionHistory ?? null) !== JSON.stringify(nativeAbsorptionHistory)) {
        throw new Error("Native Integrate original absorption binding changed");
      }
      if (nativeAbsorptionInput) {
        if (typeof validateAbsorption !== "function") throw new Error("Native Integrate live absorption authority missing");
        validateAbsorption();
        await this.#assertSelectedAbsorptionGit(nativeAbsorptionInput, snapshot.repositoryRoot, lease);
      }
      if (record.snapshot.headCommit !== snapshot.headCommit || record.snapshot.baseCommit !== snapshot.baseCommit
          || record.snapshot.branch !== snapshot.branch) throw new Error("Native Integrate source binding changed");
      if (record.target) {
        if (lease[ordinaryTestCutover]?.composition) await this.#assertOrdinaryTestStage(record, lease[ordinaryTestCutover]);
        else await this.#nativeIntegrationComposition(record, lease);
        const refs = await git(["rev-parse", "--revs-only", "refs/heads/main^{commit}",
          `refs/heads/${this.devBranch}^{commit}`], snapshot.repositoryRoot);
        if (refs !== `${record.mainCommit}\n${record.target}`
            || await git(["rev-parse", "HEAD^{commit}"], record.devRoot) !== record.target
            || await git(["write-tree"], record.devRoot) !== record.targetTree
            || await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], record.devRoot)) {
          throw Object.assign(new Error("Native Integrate Git effect lacks exact readback"), { code: "TASK_NATIVE_INTEGRATION_UNKNOWN" });
        }
      }
    }
    if (!record) {
      const dev = await this.#prepareDevOwned(snapshot.repositoryRoot, snapshot.repositoryRoot, lease);
      if (await git(["symbolic-ref", "-q", "HEAD"], dev.projectRoot) !== `refs/heads/${this.devBranch}`
          || await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], dev.projectRoot)
          || await gitMaybe(["merge-base", "--is-ancestor", snapshot.headCommit, dev.headCommit], { cwd: snapshot.repositoryRoot }) === null) {
        throw Object.assign(new Error("Reused native Integrate lacks exact current dev readback"), { code: "TASK_NATIVE_INTEGRATION_UNKNOWN" });
      }
    }
    await this.#nativeHistoryOrigin(snapshot, record?.nativeHistoryAuthority, lease);
    return record;
  }

  async withNativeIntegrationTerminalOwned(snapshot, { operationId, lease, nativeAbsorptionInput = null,
    nativeAbsorptionHistory = null, validateAbsorption = null, initialNativeTest = null, validateInitialNativeTest = null } = {}, commit) {
    return this.#withClearDevLock(snapshot.repositoryRoot, lease, async (ownedLease) => {
      const record = await this.assertNativeIntegrationOwned(snapshot,
        { operationId, lease: ownedLease, nativeAbsorptionInput, nativeAbsorptionHistory, validateAbsorption });
      const descriptor = record && (nativeAbsorptionInput || nativeAbsorptionHistory)
        ? this.#nativeIntegrationDescriptor(record) : null;
      if (initialNativeTest) {
        if (JSON.stringify(record?.initialNativeTest) !== JSON.stringify(initialNativeTest)) throw new Error("Initial native Integrate terminal Git binding changed");
        await validateInitialNativeTest({ record });
        // The source/candidate verifier awaits I/O. Re-fence this exact dev
        // owner and materialization after it, immediately before SQL terminal.
        await ownedLease.assertOwned();
        await this.assertNativeIntegrationOwned(snapshot,
          { operationId, lease: ownedLease, nativeAbsorptionInput, nativeAbsorptionHistory, validateAbsorption });
      }
      validateAbsorption?.();
      return commit(descriptor);
    });
  }

  #nativeIntegrationDescriptor(record) {
    if (!record?.target || (!record.nativeAbsorptionInput && !record.nativeAbsorptionHistory)) {
      throw new Error("Native absorbed Integrate capture missing");
    }
    const descriptor = { kind: "native-task-integration-v1", taskId: record.snapshot.taskId,
      operationId: record.operationId, expectedTaskRevision: record.expectedTaskRevision,
      repositoryRoot: record.snapshot.repositoryRoot, taskBaseCommit: record.snapshot.baseCommit,
      taskCommit: record.snapshot.headCommit, devCommit: record.before, proofCommit: record.target,
      proofTree: record.targetTree, mainCommit: record.mainCommit,
      absorptionInput: record.nativeAbsorptionInput ?? record.nativeAbsorptionHistory.absorptionInput,
      ...(record.nativeAbsorptionHistory ? { absorptionHistory: record.nativeAbsorptionHistory } : {}) };
    descriptor.descriptorHash = createHash("sha256").update(JSON.stringify(descriptor)).digest("hex");
    return selectedCompositionFields({ taskId: descriptor.taskId, resultCommit: descriptor.taskCommit,
      selectedComposition: descriptor }).selectedComposition;
  }

  async #nativeSelectedCompositionForResult(proof, lease) {
    if (!lease) return this.withTaskLock(proof.taskId,
      ownedLease => this.#nativeSelectedCompositionForResult(proof, ownedLease));
    const descriptor = selectedCompositionFields({ taskId: proof.taskId, resultCommit: proof.taskCommit,
      selectedComposition: proof }).selectedComposition;
    const file = this.#nativeIntegrationFile(descriptor.taskId, descriptor.repositoryRoot, descriptor.operationId);
    const record = JSON.parse(await readFile(file, "utf8"));
    if (record.version !== 1 || record.kind !== "native-task-integration-v1" || record.phase === "failed"
        || record.operationId !== descriptor.operationId
        || JSON.stringify(this.#nativeIntegrationDescriptor(record)) !== JSON.stringify(descriptor)) {
      throw selectedCompositionRequiredError("native historical intent differs from committed Integrate");
    }
    const { root, identity } = this.#nativeIntegrationStaging(record);
    if (!samePath(record.stageRoot, path.join(root, "repository"))) {
      throw selectedCompositionRequiredError("native historical staging root changed");
    }
    const checkout = await lstat(record.stageRoot).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const captured = checkout || !record.captureMerges
      ? JSON.parse(await readFile(path.join(root, "merge.json"), "utf8")) : null;
    if (captured && (JSON.stringify(captured.identity) !== JSON.stringify(identity)
        || captured.next !== 1 || captured.merges?.length !== 1 || captured.head !== record.target
        || captured.conflict || captured.merging)) {
      throw selectedCompositionRequiredError("native historical merge capture is not completed");
    }
    // Close can remove the checkout after the original has saved its exact steps
    // and imported the immutable result into the registered repository.
    if (!checkout && (record.captureMerges || captured)) {
      await assertNativeMergedResults({
        git: (args, options) => this.#runOwned(["--no-replace-objects", ...args], { ...options, cwd: descriptor.repositoryRoot, lease }),
        baseCommit: record.before, tasks: [{ taskId: descriptor.taskId, baseCommit: descriptor.taskBaseCommit,
          resultCommit: descriptor.taskCommit }], merges: record.captureMerges ?? captured.merges, head: record.target,
        tree: record.targetTree, identity,
      });
    } else await this.#nativeIntegrationComposition(record, lease, { historicalOnly: true });
    if (descriptor.absorptionHistory) await this.#nativeSelectedCompositionForResult(descriptor.absorptionHistory, lease);
    const published = record.nativeHistoryAuthority?.baseline?.publishedBaseCommit
      ?? record.nativeHistoryAuthority?.publishedMetadata?.commit ?? record.nativeHistoryAuthority?.publishedHistoryMetadata?.commit;
    await assertNativeTaskHistories({
      git: (args, options = {}) => this.#runOwned(args, { ...options, cwd: descriptor.repositoryRoot, lease }),
      baseCommit: descriptor.mainCommit,
      historyAuthority: published ? { publishedHistoryBase: published, dataDir: this.dataDir,
        bases: [published], metadataBases: record.nativeHistoryAuthority.publishedHistoryMetadata ? [] : [published] } : null,
      tasks: [{ taskId: descriptor.taskId, baseCommit: descriptor.taskBaseCommit,
        resultCommit: descriptor.taskCommit, selectedComposition: descriptor }],
    });
    return descriptor;
  }

  #nativeIntegrationStaging(record) {
    const snapshot = record.snapshot;
    const identity = { policy: "native-dev-merge-v1", taskId: snapshot.taskId,
      resultCommit: snapshot.headCommit, before: record.before, mainCommit: record.mainCommit,
      ...(record.objectStorage ? { objectStorage: record.objectStorage } : {}),
      ...(record.nativeHistoryAuthority ? { nativeHistoryAuthority: record.nativeHistoryAuthority } : {}),
      ...(record.nativeAbsorptionInput || record.nativeAbsorptionHistory ? {
        ...(record.nativeAbsorptionInput ? { nativeAbsorptionInput: record.nativeAbsorptionInput } : {}),
        ...(record.nativeAbsorptionHistory ? { nativeAbsorptionHistory: record.nativeAbsorptionHistory } : {}),
        expectedTaskRevision: record.expectedTaskRevision } : {}) };
    const parent = record.taskScopedCapture
      ? path.join(this.taskWorktreesRoot, normalizedTaskId(snapshot.taskId), "integrate")
      : path.join(this.dataDir, "task-native-merges");
    const root = path.join(parent, createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 24));
    return { root, identity };
  }

  async nativeCaptureRetirementRecordOwned(params) {
    const { taskId, root, state, lease, bindSource = false } = params;
    await requiredGuardLease(lease).assertOwned();
    await this.#assertNoProcessTreeGuard(taskId);
    await this.#assertRepositoryProcessTreeClear(path.join(root, "repository"));
    const directory = path.join(this.dataDir, "task-native-integrations", normalizedTaskId(taskId));
    const matches = [], priorPreparedRecords = [];
    for (const key of await readdir(directory, { withFileTypes: true })) {
      if (!key.isDirectory() || key.isSymbolicLink()) throw new Error("Native integration custody directory changed");
      for (const file of await readdir(path.join(directory, key.name), { withFileTypes: true })) {
        if (!file.isFile() || file.isSymbolicLink() || !/^[a-f0-9]{64}\.json$/u.test(file.name)) throw new Error("Native integration custody entry changed");
        const pathname = path.join(directory, key.name, file.name), bytes = await readFile(pathname);
        const record = JSON.parse(bytes);
        if (record.ordinaryGitObjects || !samePath(this.#nativeIntegrationStaging(record).root, root)) continue;
        if (record.kind !== "native-task-integration-v1" || record.snapshot.taskId !== taskId
            || file.name !== createHash("sha256").update(record.operationId).digest("hex") + ".json"
            || JSON.stringify(this.#nativeIntegrationStaging(record).identity) !== JSON.stringify(state.identity)) throw new Error("Original native capture binding changed");
        // A prior intake for this same immutable capture is not its completed
        // result. Require its genuine terminal Task custody before retaining it
        // separately; never infer no effect or skip an UNKNOWN/orphan original.
        nativeCaptureRetirementEvidence(this.dataDir, taskId, record.operationId, { retainStoppedUnknown: bindSource });
        const binding = { operationId: record.operationId, path: pathname,
          sha256: createHash("sha256").update(bytes).digest("hex") };
        if (["prepared", "failed"].includes(record.phase) && record.target == null && record.targetTree == null && record.stageRoot == null) {
          priorPreparedRecords.push(binding); continue;
        }
        if (record.target !== state.head || !samePath(record.stageRoot, path.join(root, "repository"))) throw new Error("Original native capture binding changed");
        const source = record.snapshot.repositoryRoot;
        if (bindSource && (!path.isAbsolute(source ?? "") || taskRepositoryKey(source) !== key.name)) {
          throw new Error("Native capture source repository changed");
        }
        matches.push({ ...binding, tree: record.targetTree, taskBaseCommit: record.snapshot.baseCommit,
          ...(bindSource ? { projectRoot: canonicalPath(source) } : {}) });
      }
    }
    if (matches.length !== 1) throw new Error("Native capture original is absent or ambiguous");
    return { ...matches[0], ...(priorPreparedRecords.length ? { priorPreparedRecords:
      priorPreparedRecords.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) } : {}) };
  }

  async withOrphanNativeTransportSource({ task, root, state, lease }, operation) {
    const input = { taskId: task.id, root, state, lease, bindSource: true };
    const record = await this.nativeCaptureRetirementRecordOwned(input);
    const { projectRoot } = record;
    if (!task.gitReferences.some(ref => samePath(ref.projectRoot, projectRoot))) {
      throw new Error("Native transport source is not a canonical Task repository");
    }
    return this.#withClearDevLock(projectRoot, lease, async owned => {
      let gitTail = Promise.resolve();
      const gitAt = (cwd, args, options = {}) => {
        const next = gitTail.then(async () => {
          await owned.assertOwned();
          return runGit(["--no-optional-locks", "--no-lazy-fetch", "--no-replace-objects",
            "-c", "core.fsmonitor=false", ...args], {
            ...options, cwd, signal: owned.signal, timeoutMs: 60_000,
          });
        });
        gitTail = next.catch(() => {});
        return next;
      };
      const git = (args, options) => gitAt(projectRoot, args, options);
      const readAuthority = async () => {
        await owned.assertOwned();
        if (JSON.stringify(record) !== JSON.stringify(await this.nativeCaptureRetirementRecordOwned(input))) {
          throw new Error("Orphan native transport original changed");
        }
        const publication = await this.readPublication();
        const entries = publicationStateRepositories(publication ?? {});
        const revision = entries.find(entry => samePath(entry.root, projectRoot))?.revision
          ?? (entries.length === 0 ? publication?.revision : null);
        if (!publication?.generation || !/^[a-f0-9]{40}$/u.test(revision ?? "")) {
          throw new Error("Native transport publication is unavailable");
        }
        const origin = await git(["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"]);
        let publishedRepository = null;
        if (await git(["rev-list", "--max-count=1", revision, "--not", origin])) {
          // The registered source can lag the standalone publication clone.
          // Read the existing bound clone without fetching or changing refs.
          try {
            publishedRepository = await readManualPublishedRepository({
              dataDir: this.dataDir, repositoryRoot: projectRoot, revision, gitAt, verifyOrigin: false,
            });
          } finally {
            // The publication reader can schedule independent reads together.
            // Join all of them before releasing the shared dev lease.
            await gitTail;
          }
          if (!publishedRepository?.markerSha256) throw new Error("Native transport publication clone is unavailable");
        }
        await git(["merge-base", "--is-ancestor", state.identity.resultCommit, revision]);
        const devRef = `refs/heads/${this.devBranch}`;
        const dev = await git(["rev-parse", "--revs-only", `${devRef}^{commit}`]);
        if (dev && !/^[a-f0-9]{40}$/u.test(dev)) throw new Error("Native transport dev ref is invalid");
        const gitDir = path.resolve(await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]));
        if (!samePath(projectRoot, await git(["rev-parse", "--show-toplevel"]))
            || !samePath(gitDir, path.join(projectRoot, ".git"))) {
          throw new Error("Native transport source is not the independent Task repository");
        }
        await assertPlainIsolationPath(path.join(gitDir, "objects"));
        return { record, gitDir, publishedRevision: revision, publicationGeneration: publication.generation,
          dev: dev || null, ...(publishedRepository ? { publishedRepository } : {}) };
      };
      const authority = await readAuthority();
      const assertCurrent = async () => {
        if (JSON.stringify(await readAuthority()) !== JSON.stringify(authority)) {
          throw new Error("Orphan native transport anchors changed");
        }
      };
      return operation({ authority, git, lease: owned, assertCurrent });
    }, { timeoutMs: 250 });
  }

  async verifyNativeCaptureArchiveOwned(params) {
    const { state, record, archive, lease, retirementOperationId = null } = params;
    await requiredGuardLease(lease).assertOwned();
    const objects = this.createNativeObjectStore({ sourceRoot: archive.repository ?? record.snapshot?.repositoryRoot ?? path.join(this.dataDir, "native-git-objects", "sha1", "objects.git"), lease });
    if (retirementOperationId !== null) {
      // Storage preservation does not certify a historical candidate under
      // today's selected-content replay. Complete native graph/review proof
      // remains mandatory. Only an admitted SAME retirement
      // original can request this branch; ordinary historical/result readers
      // below keep their complete native/content verification.
      const store = new MaintenanceOperationStore({ dataDir: this.dataDir });
      const original = store.getReadonly(retirementOperationId), binding = original?.metadata?.binding;
      if (typeof retirementOperationId !== "string" || !retirementOperationId
          || original?.kind !== "storage-retention" || original.streamId !== "agent-hub-runtime"
          || !["running", "reconciling"].includes(original.status) || original.metadata.admitted !== true
          || original.metadata.owner !== "native-merge-transport" || binding?.kind !== "native-capture-retirement-v1"
          || original.metadata.candidate?.id !== binding.captureId + ":repository"
          || original.threadId !== "native-merge-transport:" + createHash("sha256").update(original.metadata.candidate.id).digest("hex")
          || JSON.stringify(binding.record) !== JSON.stringify(record)) throw new Error("Native archive retirement original is missing or foreign");
      return objects.withArchiveMath(archive.archive, async stored => {
        const context = stored.manifest.binding, intent = original.metadata.captureArchiveIntent;
        if (intent?.operationId !== stored.archive.operationId
            || JSON.stringify(intent.objectStorage?.binding) !== JSON.stringify(context)
            || JSON.stringify(context.retirement) !== JSON.stringify(binding)
            || JSON.stringify(context.state) !== JSON.stringify(state)
            || stored.archive.inventorySha256 !== binding.inventorySha256
            || JSON.stringify(stored.manifest.inventory.root) !== JSON.stringify(binding.root)) throw new Error("Native archive retirement context changed");
        const before = await lstat(record.path, { bigint: true });
        if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) throw new Error("Native archive original record redirected");
        const raw = await readFile(record.path), after = await lstat(record.path, { bigint: true }), saved = JSON.parse(raw);
        if (["dev", "ino", "birthtimeNs", "size", "mtimeNs", "ctimeNs", "nlink"].some(key => before[key] !== after[key])
            || createHash("sha256").update(raw).digest("hex") !== record.sha256
            || !samePath(record.path, this.#nativeIntegrationFile(saved.snapshot?.taskId, saved.snapshot?.repositoryRoot, saved.operationId))
            || saved.operationId !== record.operationId || saved.target !== state.head || saved.targetTree !== record.tree
            || saved.snapshot?.baseCommit !== record.taskBaseCommit || saved.snapshot?.headCommit !== state.identity?.resultCommit
            || saved.snapshot?.taskId !== state.identity?.taskId) throw new Error("Native archive original record changed");
        const staging = this.#nativeIntegrationStaging(saved);
        if (path.basename(staging.root) !== binding.captureId
            || JSON.stringify(staging.identity) !== JSON.stringify(state.identity)
            || !samePath(saved.stageRoot, path.join(staging.root, "repository"))
            || !samePath(stored.manifest.inventory.repository, saved.stageRoot)
            || context.stateHash !== createHash("sha256").update(await readFile(path.join(staging.root, "merge.json"))).digest("hex")
            || JSON.stringify(nativeCaptureRetirementEvidence(this.dataDir, saved.snapshot.taskId, saved.operationId))
              !== JSON.stringify(binding.originalEvidence)) throw new Error("Native archive canonical original custody changed");
        for (const commit of [state.identity.before, state.identity.resultCommit, state.head]) {
          if (!stored.manifest.objects.some(object => object.oid === commit && object.type === "commit")) throw new Error("Native archive original commit missing");
        }
        const tree = await this.#runOwned(["rev-parse", state.head + "^{tree}"], { cwd: stored.repository, lease,
          guardRepositoryRoot: stored.repository, timeoutMs: 60_000 });
        if (String(tree).trim() !== record.tree) throw new Error("Native archive original result tree changed");
        const git = (args, options = {}) => this.#runOwned(args, { ...options, cwd: stored.repository, lease,
          guardRepositoryRoot: stored.repository, timeoutMs: 60_000 });
        await assertNativeMergeGraph({ git, baseCommit: state.identity.before,
          tasks: [{ taskId: state.identity.taskId, baseCommit: record.taskBaseCommit, resultCommit: state.identity.resultCommit }],
          merges: state.merges, head: state.head, tree: record.tree, identity: state.identity,
          verifyReview: this.verifyNativeResolutionReview });
        await lease.assertOwned();
        if (store.getReadonly(retirementOperationId)?.revision !== original.revision
            || createHash("sha256").update(await readFile(record.path)).digest("hex") !== record.sha256) throw new Error("Native archive retirement original drifted");
        // No publication, Integrate/Accept or result-correctness credit.
        // Complete object/tag/raw closure is checked by readArchive under this
        // SAME lease again at the native deletion boundary.
      });
    }
    return objects.withArchiveMath(archive.archive, async math => {
      const git = (args, options = {}) => this.#runOwned(args, { ...options, cwd: math.repository, lease,
        guardRepositoryRoot: math.repository, timeoutMs: 60_000 });
      await assertNativeMergedResults({ git, baseCommit: state.identity.before,
        tasks: [{ taskId: state.identity.taskId, baseCommit: record.taskBaseCommit, resultCommit: state.identity.resultCommit }],
        merges: state.merges, head: state.head, tree: record.tree, identity: state.identity,
        verifyReview: this.verifyNativeResolutionReview });
    });
  }

  async #readNativeTestCapture(record) {
    const { root, identity } = this.#nativeIntegrationStaging(record);
    const captured = record.ordinaryGitObjects
      ? { identity, next: 1, head: record.target, merges: record.ordinaryGitObjects }
      : JSON.parse(await readFile(path.join(root, "merge.json"), "utf8"));
    const repository = record.ordinaryGitObjects ? record.snapshot.repositoryRoot : path.join(root, "repository");
    const step = captured.merges?.[0];
    if (record.preparedTargetRef !== undefined
        && (!record.ordinaryGitObjects || record.target === record.before
          || record.preparedTargetRef !== this.#preparedTestRef(record))) {
      throw new Error("Native Integrate prepared target reference changed");
    }
    if (!samePath(record.stageRoot, repository) || JSON.stringify(captured.identity) !== JSON.stringify(identity)
        || captured.next !== 1 || captured.head !== record.target || captured.conflict || captured.merging
        || captured.merges?.length !== 1 || step.taskId !== record.snapshot.taskId
        || step.resultCommit !== record.snapshot.headCommit || step.commit !== record.target) {
      throw new Error("Native Integrate capture changed");
    }
    return captured;
  }

  async #assertOrdinaryTestStage(record, stage) {
    if (stage.direct) {
      const { composition, record: input } = stage;
      if (record.operationId !== input.operationId || record.before !== input.before || record.mainCommit !== input.mainCommit
          || record.snapshot.headCommit !== input.snapshot.headCommit || record.snapshot.baseCommit !== input.snapshot.baseCommit
          || !samePath(record.snapshot.repositoryRoot, composition.root)
          || (record.target && (record.target !== composition.head || record.targetTree !== composition.tree
            || !samePath(record.stageRoot, composition.root)
            || JSON.stringify(record.ordinaryGitObjects) !== JSON.stringify(composition.merges)))) {
        throw new Error("Ordinary Integrate object proof binding changed");
      }
      return;
    }
    const { root, identity } = this.#nativeIntegrationStaging(record);
    const { composition, journal } = stage;
    const repository = path.join(root, "repository");
    if (!samePath(root, stage.root) || !samePath(repository, composition.root)
        || record.operationId !== stage.record.operationId || record.mainCommit !== stage.record.mainCommit
        || (record.target && (record.target !== composition.head || record.targetTree !== composition.tree
          || !samePath(record.stageRoot, composition.root)))) throw new Error("Detached Integrate binding changed");
    await assertPlainIsolationPath(path.join(repository, ".git"));
    if (await runGit(["--no-replace-objects", "rev-parse", "--verify", "HEAD^{commit}"], { cwd: repository }) !== composition.head) {
      throw new Error("Detached Integrate checkout changed");
    }
    const current = await readFile(path.join(root, "merge.json"));
    if (!journal.equals(current)) throw new Error("Detached Integrate merge journal changed");
    const state = JSON.parse(current);
    if (state.head !== composition.head || state.next !== 1 || state.conflict || state.merging
        || JSON.stringify(state.merges) !== JSON.stringify(composition.merges)) {
      throw new Error("Detached Integrate merge capture changed");
    }
    return new OwnedNativeObjectStore({ dataDir: this.dataDir }).assertConsumer({
      repository, identityHash: taskGitIdentityHash(identity), storage: state.objectStorage,
      inputs: [...new Set([record.before, record.snapshot.headCommit])],
    });
  }

  async #nativeIntegrationComposition(record, lease, { historicalOnly = false, ordinaryStage = null } = {}) {
    const snapshot = record.snapshot;
    const { root, identity } = this.#nativeIntegrationStaging(record);
    if (record.objectStorage && JSON.stringify(record.objectStorage) !== JSON.stringify(nativeObjectStorageDescriptor())) {
      throw new Error("Native Integrate object storage identity changed");
    }
    // The ordinary stage writes only its private checkout and the separately
    // locked object pool. Keep their process fences without blocking source refs.
    const guardScope = historicalOnly || ordinaryStage === "detached" ? "task" : "repository";
    if (ordinaryStage) {
      if (record.target || !record.objectStorage) throw new Error("Detached Integrate requires fresh owned object storage");
      await assertPlainIsolationPath(path.join(root, "repository", ".git"));
    }
    const ownedGitAt = (cwd, args, options = {}) => this.#runOwned(args, { ...options, cwd, lease, guardScope,
      guardRepositoryRoot: snapshot.repositoryRoot, timeoutMs: 300_000 });
    if (record.ordinaryGitObjects) {
      const capture = await this.#readNativeTestCapture(record);
      const git = (args, options) => ownedGitAt(snapshot.repositoryRoot, args, options);
      await assertNativeMergedResults({ git, baseCommit: record.before,
        tasks: [{ taskId: snapshot.taskId, baseCommit: snapshot.baseCommit, resultCommit: snapshot.headCommit }],
        merges: capture.merges, head: record.target, tree: record.targetTree, identity });
      return { root: snapshot.repositoryRoot, head: record.target, tree: record.targetTree, merges: capture.merges };
    }
    const objectStore = record.objectStorage
      ? this.#createNativeObjectStore({ sourceRoot: snapshot.repositoryRoot, lease }, guardScope) : null;
    const retirementDatabase = !record.taskScopedCapture && record.target && await lstat(path.join(this.dataDir, "runtime.sqlite")).catch(error => {
      if (error.code === "ENOENT") return null; throw error;
    });
    const retirement = retirementDatabase ? new MaintenanceOperationStore({ dataDir: this.dataDir })
      .latestStorageArtifactReadonly("native-merge-transport", path.basename(root) + ":repository") : null;
    if (retirement?.metadata?.captureArchive) {
      if (!historicalOnly) throw new Error("Native capture retired; only historical evidence may consume its archive");
      const objects = objectStore ?? this.createNativeObjectStore({ sourceRoot: snapshot.repositoryRoot, lease });
      const archived = await objects.readArchive(retirement.metadata.captureArchive);
      const state = JSON.parse(await readFile(path.join(root, "merge.json"), "utf8"));
      if (archived.manifest.binding.stateHash !== createHash("sha256").update(await readFile(path.join(root, "merge.json"))).digest("hex")
          || JSON.stringify(archived.manifest.binding.state) !== JSON.stringify(state)
          || state.head !== record.target) throw new Error("Historical native archive context changed");
      await this.verifyNativeCaptureArchiveOwned({ state, record: { tree: record.targetTree, taskBaseCommit: record.snapshot.baseCommit }, archive: archived, lease });
      return { root, head: record.target, tree: record.targetTree, merges: state.merges };
    }
    if (record.target) {
      if (!samePath(record.stageRoot, path.join(root, "repository"))) {
        throw new Error("Native Integrate staging root binding changed");
      }
      // A journaled effect cannot reconstruct a missing staging capture.
      await readFile(path.join(root, "merge.json"), "utf8");
    }
    const composition = await mergeSelectedResults({ root, sourceRoot: snapshot.repositoryRoot,
      baseCommit: record.before, tasks: [{ taskId: snapshot.taskId, baseCommit: snapshot.baseCommit, resultCommit: snapshot.headCommit }], identity,


      deliveredHead: record.target ?? null,
      provisionNativeObjects: objectStore ? input => objectStore.provision(input) : null,
      verifyNativeObjects: ordinaryStage ? input => objectStore.assertConsumer(input) : null,
      gitAt: ownedGitAt,
      readJson: async pathname => {
        const state = await readFile(pathname, "utf8").then(JSON.parse, error => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (ordinaryStage === "cutover" && (!state?.objectStorage || state.provisioningObjects)) {
          throw new Error("Detached Integrate object preparation changed before dev cutover");
        }
        return state;
      },
      writeJson: async (pathname, value) => {
        const temporary = `${pathname}.${randomUUID()}.tmp`;
        await writeSelectedRecord(temporary, value);
        await rename(temporary, pathname);
      },
    });
    if (record.target && (record.target !== composition.head || record.targetTree !== composition.tree)) {
      throw new Error("Native Integrate completed merge binding changed");
    }
    return composition;
  }

  async #nativeHistoryOrigin(snapshot, binding, lease) {
    if (binding?.sourcePublication) await this.#assertSourcePublication(snapshot.repositoryRoot, binding.sourcePublication, lease);
    if (binding?.adoptions?.length) await assertNativeUpstreamOrigin({
      git: (args, options = {}) => this.#runOwned(args, { ...options, cwd: snapshot.repositoryRoot, lease }),
      adoptions: binding.adoptions, originCommit: binding.adoptions[0].adoptedCommit });
    else if (binding?.baseline?.ownGitPublication) await assertOwnGitPublicationOrigin({ provenance: binding.baseline,
      repositoryRoot: snapshot.repositoryRoot, tasks: [{ taskId: snapshot.taskId }],
      readOwnGitPublication: input => readOwnGitPublicationOrigin({ dataDir: this.dataDir, ...input }),
      git: (args, options = {}) => this.#runOwned(args, { ...options, cwd: snapshot.repositoryRoot, lease }) });
    else if (binding?.baseline?.adoptions) await assertInstalledAgreedMainOrigin({ provenance: binding.baseline,
      git: (args, options = {}) => this.#runOwned(args, { ...options, cwd: snapshot.repositoryRoot, lease }) });
    const expectedPublication = binding?.publishedMetadata ?? binding?.publishedHistoryMetadata;
    if (expectedPublication) {
      const current = await publishedMetadataContext({ publication: await this.readPublication(), repositoryRoot: snapshot.repositoryRoot,
        git: (args, options = {}) => this.#runOwned(args, { ...options, cwd: snapshot.repositoryRoot, lease }) });
      if (JSON.stringify(current) !== JSON.stringify(expectedPublication)) throw new Error("Native Integrate published metadata authority changed");
    }
  }

  async #assertSourcePublication(repoRoot, binding, lease) {
    const publication = await this.readPublication();
    const entry = publicationStateRepositories(publication ?? {}).find(item => samePath(item.root, repoRoot));
    const source = sourceOnlyGitPublication(entry);
    if (!source || source.revision !== binding.revision || createHash("sha256").update(JSON.stringify(entry)).digest("hex") !== binding.entrySha256) {
      throw new Error("Source-only Git publication changed during native Integrate");
    }
    const git = args => this.#runOwned(args, { cwd: repoRoot, lease });
    const remote = parseGitHubRemote(await git(["config", "--get", "remote.origin.url"]));
    if (remote?.owner.toLowerCase() !== "iiityraeliii" || remote?.repo.toLowerCase() !== "agenthub"
      || String(await git(["ls-remote", "origin", "refs/heads/main"])).split(/\s/u)[0] !== binding.originCommit) {
      throw new Error("Source-only Git publication origin changed");
    }
    await git(["merge-base", "--is-ancestor", source.revision, binding.originCommit]);
    if (source.tree && await git(["rev-parse", `${source.revision}^{tree}`]) !== source.tree) {
      throw new Error("Source-only Git publication tree changed");
    }
  }

  async #nativeHistoryAuthority(snapshot, dev, lease, expected = undefined, savedAbsorption = false, proof = null) {
    const { repeatedTest: expectedTest, ...baseAuthority } = expected ?? {};
    const authority = await this.#nativeHistoryBaseAuthority(snapshot, dev, lease,
      expected === undefined ? undefined : baseAuthority, savedAbsorption, proof);
    if (!authority.binding.agreedMainBase) {
      if (expectedTest) throw new Error("Repeated Test requires the original agreed main authority");
      return authority;
    }
    // Older journals had no repeat evidence. Reading one must never add a
    // promise to its original invocation, even after a later Test succeeds.
    if (expected !== undefined && !expectedTest) return authority;
    const git = (args, options = {}) => this.#runOwned(args, { ...options, cwd: snapshot.repositoryRoot, lease });
    const repeatedTest = await readRepeatedNativeTest({ git, dataDir: this.dataDir, snapshot, dev,
      agreedMainBase: authority.binding.agreedMainBase, expected: expectedTest });
    if (repeatedTest) authority.binding.repeatedTest = repeatedTest;
    return authority;
  }

  async #nativeHistoryBaseAuthority(snapshot, dev, lease, expected, savedAbsorption, proof) {
    const tasks = [{ taskId: snapshot.taskId, baseCommit: snapshot.baseCommit, resultCommit: snapshot.headCommit }];
    const git = (args, options = {}) => this.#runOwned(args, { ...options, cwd: snapshot.repositoryRoot, lease });
    const adoptions = await readNativeUpstreamAdoptions({ git, tasks, repositoryRoot: snapshot.repositoryRoot,
      localMainCommit: dev.mainCommit });
    const belongsToAgreedMain = async () => {
      if (snapshot.baseCommit === dev.mainCommit) return true;
      const mergeBase = async (left, right) => await git(
        ["merge-base", left, right], { acceptableExitCodes: [1] });
      return await mergeBase(snapshot.baseCommit, dev.mainCommit) === snapshot.baseCommit
        && await mergeBase(dev.mainCommit, snapshot.headCommit) === dev.mainCommit
        && await mergeBase(dev.mainCommit, dev.headCommit) === dev.mainCommit;
    };
    const claimAuthority = () => {
      const inheritedMain = snapshot.baseCommit !== dev.mainCommit;
      const binding = { claimBase: snapshot.baseCommit,
        ...(inheritedMain ? { agreedMainBase: dev.mainCommit } : {}), baseline: null, adoptions: [] };
      if (adoptions.length || (expected && JSON.stringify(binding) !== JSON.stringify(expected))) {
        throw new Error("Ordinary Test Claim base or adoption changed");
      }
      return { binding, bases: [dev.headCommit],
        ...(inheritedMain ? { agreedMainMetadataBase: dev.mainCommit } : {}), adoptions: [] };
    };
    if (expected?.claimBase) {
      if (!await belongsToAgreedMain()) throw new Error("Ordinary Test Claim base or adoption changed");
      return claimAuthority();
    }
    if (adoptions.length) await assertNativeUpstreamOrigin({ git, adoptions, originCommit: adoptions[0].adoptedCommit });
    const publication = await this.readPublication();
    const publishedEntry = publicationStateRepositories(publication ?? {})
      .find(entry => samePath(entry.root, snapshot.repositoryRoot));
    const published = publishedEntry?.revision;
    if (expected === undefined && proof && !savedAbsorption && !adoptions.length
        && await belongsToAgreedMain() && (!published
          || await git(["merge-base", published, dev.mainCommit], { acceptableExitCodes: [1] }) === published)) {
      return claimAuthority();
    }
    if (proof) {
      const identity = JSON.stringify([publication?.generation ?? null, publishedEntry ?? null]);
      if (expected === undefined) proof.publicationIdentity = identity;
      else if (proof.detachedConflict && proof.publicationIdentity !== identity) throw staleOrdinaryTestStage;
    }
    const source = sourceOnlyGitPublication(publishedEntry);
    const sourcePublication = source ? { revision: source.revision, entrySha256: createHash("sha256").update(JSON.stringify(publishedEntry)).digest("hex"),
      originCommit: adoptions[0]?.adoptedCommit ?? source.revision } : null;
    if (sourcePublication) await this.#assertSourcePublication(snapshot.repositoryRoot, sourcePublication, lease);
    const runtimeRoot = path.dirname(this.dataDir);
    const planRevision = `native-test:${snapshot.taskId}:${snapshot.headCommit}`;
    let baseline = expected?.baseline ?? null;
    // Ordinary Integrate composes Git inputs. Only an explicitly adopted result may
    // need the installed repair history; earlier originals keep their binding.
    if (expected === undefined && adoptions.length && publication?.generation && published && !sourcePublication) {
      baseline = await installedNativeHistoryBaseline({ git, repositoryRoot: snapshot.repositoryRoot,
        primaryMainCommit: dev.mainCommit, publishedRevision: published, tasks, runtimeRoot, planRevision, adoptions,
        inheritedMainMetadata: [dev.headCommit],
        readOwnGitPublication: input => readOwnGitPublicationOrigin({ dataDir: this.dataDir, ...input }),
        ...(proof ? {
          onVerified: (_verified, recheck) => { proof.installedCurrent = recheck; },
          onNoBaseline: recheck => { proof.installedCurrent = recheck; },
        } : {}),
        sourceGit: (cwd, args, options = {}) => this.#runOwned(args, { ...options, cwd, lease, guardRepositoryRoot: snapshot.repositoryRoot }) });
    } else if (proof?.installedCurrent && (baseline || proof.detachedConflict)) {
      if (baseline && published !== baseline.publishedBaseCommit) throw new Error("Native Integrate published base changed");
      try {
        await proof.installedCurrent();
      } catch (error) {
        if (proof.detachedConflict && error.code === "RELEASE_PREPARATION_REJECTED") throw staleOrdinaryTestStage;
        throw error;
      }
    } else if (baseline) {
      await assertInstalledLocalSourceBaseline({ provenance: baseline, git, repositoryRoot: snapshot.repositoryRoot,
        primaryMainCommit: dev.mainCommit, publishedRevision: published, planRevision, tasks, runtimeRoot,
        inheritedMainMetadata: [dev.headCommit],
        readOwnGitPublication: input => readOwnGitPublicationOrigin({ dataDir: this.dataDir, ...input }) });
    }
    let publishedMetadata = null, publishedHistoryMetadata = null;
    // Older originals retain precisely their captured authority. New admissions
    // may inherit exact already-published metadata only after both source and dev
    // contain that immutable publication; dev alone never grants metadata credit.
    if (!baseline && (expected === undefined || Object.hasOwn(expected, "publishedMetadata")
        || Object.hasOwn(expected, "publishedHistoryMetadata"))) {
      const context = await publishedMetadataContext({ publication, repositoryRoot: snapshot.repositoryRoot, git });
      if (context && await git(["merge-base", context.commit, dev.headCommit]) === context.commit) {
        if (await git(["merge-base", context.commit, snapshot.headCommit]) === context.commit) publishedMetadata = context;
        else if (expected === undefined ? savedAbsorption : Boolean(expected.publishedHistoryMetadata)) publishedHistoryMetadata = context;
      }
    }
    const binding = { baseline, adoptions, ...(sourcePublication ? { sourcePublication } : {}),
      ...(publishedMetadata ? { publishedMetadata } : {}), ...(publishedHistoryMetadata ? { publishedHistoryMetadata } : {}) };
    if (expected !== undefined && JSON.stringify(binding) !== JSON.stringify(expected)) {
      throw new Error("Native Integrate installed source or adoption authority changed");
    }
    const baselineBases = baseline ? [...new Set([baseline.compositionBaseCommit ?? baseline.sourceBaseCommit,
      ...(baseline.ownGitPublication ? [baseline.ownGitPublication.commit] : [])])] : [];
    return { binding, bases: [dev.headCommit, ...baselineBases],
      publishedHistoryBase: baseline?.publishedBaseCommit ?? publishedMetadata?.commit ?? publishedHistoryMetadata?.commit,
      dataDir: this.dataDir,
      metadataBases: [...baselineBases, ...(publishedMetadata ? [publishedMetadata.commit] : [])], adoptions };
  }

  async #replaceNativeIntegrationRecord(file, record) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeSelectedRecord(temporary, record);
    await rename(temporary, file);
  }

  async #prepareNativeIntegrationRecord(snapshot, dev, { lease, operationId,
    nativeAbsorptionInput, nativeAbsorptionHistory, expectedTaskRevision, initialNativeTest, proof = null }) {
    const historyAuthority = await this.#nativeHistoryAuthority(snapshot, dev, lease, undefined,
      Boolean(nativeAbsorptionInput || nativeAbsorptionHistory), proof);
    await assertNativeTaskHistories({
      git: (args, options = {}) => this.#runOwned(args, { ...options, cwd: snapshot.repositoryRoot, lease }),
      baseCommit: dev.mainCommit,
      historyAuthority,
      ...(proof ? { onVerified: recheck => { proof.historyCurrent = recheck; } } : {}),
      tasks: [{ taskId: snapshot.taskId, baseCommit: snapshot.baseCommit, resultCommit: snapshot.headCommit,
        ...(nativeAbsorptionInput ? { nativeAbsorptionInput } : {}),
        ...(nativeAbsorptionHistory ? { nativeAbsorptionHistory } : {}) }],
    });
    if (proof && historyAuthority.binding.claimBase) proof.claimHistoryVerified = true;
    const record = { version: 1, kind: "native-task-integration-v1", operationId, phase: "prepared",
      snapshot, devRoot: dev.projectRoot, before: dev.headCommit, mainCommit: dev.mainCommit,
      objectStorage: nativeObjectStorageDescriptor(),
      nativeHistoryAuthority: historyAuthority.binding,
      ...(initialNativeTest ? { initialNativeTest } : {}),
      ...(nativeAbsorptionInput || nativeAbsorptionHistory ? { expectedTaskRevision,
        ...(nativeAbsorptionInput ? { nativeAbsorptionInput } : {}),
        ...(nativeAbsorptionHistory ? { nativeAbsorptionHistory } : {}) } : {}) };
    // A retry can use the resolution already issued at its pre-upgrade path.
    const { root, identity } = this.#nativeIntegrationStaging(record);
    const legacy = await existingNativeMergeCapture(root, identity);
    return legacy ? record : { ...record, taskScopedCapture: true };
  }

  async #mergeIntoDevOwned(snapshot, { lease, operationId = null, nativeAbsorptionInput = null,
    nativeAbsorptionHistory = null, expectedTaskRevision = null, validateAbsorption = null,
    initialNativeTest = null, validateInitialNativeTest = null, ordinaryTestStage = null, validateOrdinaryTask = null,
  }) {
    await requiredGuardLease(lease).assertOwned();
    await this.#assertNoProcessTreeGuard(snapshot.taskId);
    // Direct private Git callers also receive a stable content identity; public
    // lifecycle calls always supply their original durable operation id.
    operationId ??= `native:${snapshot.taskId}:${snapshot.headCommit}`;
    return this.#withClearDevLock(snapshot.repositoryRoot, lease, async (ownedLease) => {
      if (!ordinaryTestStage?.direct) await this.#importCustodySnapshotOwned(snapshot, ownedLease);
      const file = this.#nativeIntegrationFile(snapshot.taskId, snapshot.repositoryRoot, operationId);
      let record = await this.pendingNativeIntegrationOwned({ taskId: snapshot.taskId,
        projectRoot: snapshot.repositoryRoot, operationId, lease: ownedLease });
      let dev;
      const detached = record?.detachedOrdinaryTest === true;
      if (detached) {
        if (record.phase !== "prepared" || record.target != null || record.targetTree != null || record.stageRoot != null
            || initialNativeTest || nativeAbsorptionInput || nativeAbsorptionHistory
            || record.initialNativeTest || record.nativeAbsorptionInput || record.nativeAbsorptionHistory) {
          throw new Error("Detached Integrate original has unexpected committed or specialized evidence");
        }
        snapshot = record.snapshot;
        // With no admitted target the original snapshot can be prepared
        // against current dev. A journal with a target never takes this path.
        record = null;
      }
      if (initialNativeTest) await validateInitialNativeTest({ record });
      if (record) {
        if (JSON.stringify(record.initialNativeTest ?? null) !== JSON.stringify(initialNativeTest)) throw new Error("Initial native Integrate original Git binding changed");
        if (JSON.stringify(record.nativeAbsorptionInput ?? null) !== JSON.stringify(nativeAbsorptionInput)
            || JSON.stringify(record.nativeAbsorptionHistory ?? null) !== JSON.stringify(nativeAbsorptionHistory)
            || ((nativeAbsorptionInput || nativeAbsorptionHistory) && record.expectedTaskRevision !== expectedTaskRevision)) {
          throw new Error("Native Integrate original absorbed admission changed");
        }
        snapshot = record.snapshot;
        dev = { repositoryRoot: snapshot.repositoryRoot, projectRoot: record.devRoot,
          branch: this.devBranch, headCommit: record.before, mainCommit: record.mainCommit };
      } else {
        dev = await this.#prepareDevOwned(snapshot.repositoryRoot, snapshot.repositoryRoot, ownedLease);
        if (nativeAbsorptionHistory) {
          if (typeof validateAbsorption !== "function") throw new Error("Native accepted absorption authority missing");
          validateAbsorption();
          await this.#nativeSelectedCompositionForResult(nativeAbsorptionHistory, ownedLease);
          if (await gitMaybe(["merge-base", "--is-ancestor", nativeAbsorptionHistory.taskCommit, snapshot.headCommit],
            { cwd: snapshot.repositoryRoot }) === null) throw new Error("Native absorbed history is not this result's ancestor");
        }
        if (nativeAbsorptionInput) {
          normalizedSelectedAbsorption(nativeAbsorptionInput);
          if (typeof validateAbsorption !== "function") throw new Error("Native absorbed Integrate lacks live authority");
          validateAbsorption();
          await this.#assertSelectedAbsorptionGit(nativeAbsorptionInput, snapshot.repositoryRoot, ownedLease);
        }
        if (ordinaryTestStage?.record) {
          const prepared = ordinaryTestStage.record;
          if (dev.headCommit !== prepared.before || dev.mainCommit !== prepared.mainCommit
              || !samePath(dev.projectRoot, prepared.devRoot)) throw staleOrdinaryTestStage;
          record = { ...prepared };
          if (ordinaryTestStage.composition) await this.#assertOrdinaryTestStage(record, ordinaryTestStage);
        } else {
          record = await this.#prepareNativeIntegrationRecord(snapshot, dev, { lease: ownedLease, operationId,
            nativeAbsorptionInput, nativeAbsorptionHistory, expectedTaskRevision, initialNativeTest,
            proof: ownedLease[ordinaryTestCutover] ? {} : null });
        }
        if (ordinaryTestStage && !ordinaryTestStage.composition
            && !samePath(ordinaryTestStage.root, this.#nativeIntegrationStaging(record).root)) {
          throw staleOrdinaryTestStage;
        }
        await mkdir(path.dirname(file), { recursive: true });
        if (detached) await this.#replaceNativeIntegrationRecord(file, { ...record, detachedOrdinaryTest: true });
        else await writeSelectedRecord(file, record);
      }
      const git = (args, cwd = dev.projectRoot, options = {}) => this.#runOwned(args, { ...options, cwd, lease: ownedLease,
        guardRepositoryRoot: snapshot.repositoryRoot, timeoutMs: 300_000 });
      const sourceFence = async () => {
        await ownedLease.assertOwned();
        validateOrdinaryTask?.();
        if (record.nativeHistoryAuthority) {
          const proof = ordinaryTestStage?.proof;
          const historyAuthority = await this.#nativeHistoryAuthority(snapshot, dev, ownedLease,
            record.nativeHistoryAuthority, false, proof);
          if (proof?.historyCurrent) await proof.historyCurrent();
          else if (!proof?.claimHistoryVerified) await assertNativeTaskHistories({ git: (args, options = {}) => git(args, snapshot.repositoryRoot, options),
            baseCommit: record.mainCommit, tasks: [{ taskId: snapshot.taskId, baseCommit: snapshot.baseCommit,
              resultCommit: snapshot.headCommit, ...(nativeAbsorptionInput ? { nativeAbsorptionInput } : {}),
              ...(nativeAbsorptionHistory ? { nativeAbsorptionHistory } : {}) }],
            historyAuthority });
        }
        if (initialNativeTest) await validateInitialNativeTest({ record });
        if (nativeAbsorptionHistory) validateAbsorption();
        if (nativeAbsorptionInput) {
          validateAbsorption();
          await this.#assertSelectedAbsorptionGit(nativeAbsorptionInput, snapshot.repositoryRoot, ownedLease);
        }
        await this.#assertNoProcessTreeGuard(snapshot.taskId);
        const head = await cleanBranchHead((args, options) => git(args, snapshot.projectRoot, options), snapshot.branch);
        const baseRef = snapshot.rebaseBaseRef ?? this.#custodyBaseRef(snapshot.taskId, taskRepositoryKey(snapshot.repositoryRoot));
        if (head !== snapshot.headCommit
            || await git(["rev-parse", "--revs-only", "refs/heads/main^{commit}", `${baseRef}^{commit}`],
              snapshot.repositoryRoot) !== `${record.mainCommit}\n${snapshot.baseCommit}`) {
          throw Object.assign(new Error("Native Integrate source/main changed; original remains unresolved"), { code: "TASK_NATIVE_INTEGRATION_UNKNOWN" });
        }
        await this.#nativeHistoryOrigin(snapshot, record.nativeHistoryAuthority, ownedLease);
      };
      await sourceFence();
      {
        try {
          const composition = ordinaryTestStage?.composition ?? await this.#nativeIntegrationComposition(record, ownedLease,
            { ordinaryStage: ordinaryTestStage ? "cutover" : null });
          const liveStage = ownedLease[ordinaryTestCutover];
          if (liveStage && !liveStage.composition && record.objectStorage && !record.ordinaryGitObjects) {
            const root = this.#nativeIntegrationStaging(record).root;
            const journal = await readFile(path.join(root, "merge.json"));
            const stage = { root, record, composition, journal, proof: ordinaryTestStage?.proof };
            await this.#assertOrdinaryTestStage(record, stage);
            Object.assign(liveStage, stage);
          }
          record.target = composition.head;
          record.targetTree = composition.tree;
          record.stageRoot = composition.root;
          if (record.taskScopedCapture && !ordinaryTestStage?.direct) record.captureMerges = composition.merges;
          if (ordinaryTestStage?.direct) {
            // Preserve the exact admitted commit before the durable journal is
            // written. The dev CAS transfers reachability in one transaction.
            if (record.target !== record.before) {
              record.preparedTargetRef = this.#preparedTestRef(record);
              await git(["update-ref", record.preparedTargetRef, record.target], snapshot.repositoryRoot);
            }
            record.ordinaryGitObjects = composition.merges;
          }
        } catch (error) {
          if (error.code !== "RELEASE_NATIVE_MERGE_CONFLICT") throw error;
          if (await git(["rev-parse", `refs/heads/${this.devBranch}^{commit}`]) !== record.before
              || await git(["rev-parse", "HEAD^{commit}"]) !== record.before
              || await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"])) throw error;
          record.phase = "failed";
          const temporary = `${file}.${randomUUID()}.tmp`;
          await writeSelectedRecord(temporary, record); await rename(temporary, file);
          return { integrated: false, conflicts: error.conflicts, devRestored: true,
            nativeConflictRoot: error.conflictRoot, error: error.message, dev };
        }
        const temporary = `${file}.${randomUUID()}.tmp`;
        await writeSelectedRecord(temporary, record); await rename(temporary, file);
      }
      // The target is journaled before import. Reopen must also finish that
      // import when the process stopped between these two steps.
      if (!ordinaryTestStage?.composition && !record.ordinaryGitObjects) {
        await git(["fetch", "--no-tags", record.stageRoot, record.target]);
        await sourceFence();
      }
      const [head, ref, tree, ...extra] = (await git(["rev-parse", "--revs-only", "HEAD^{commit}",
        `refs/heads/${this.devBranch}^{commit}`, "HEAD^{tree}"])).split(/\r?\n/u);
      if (!tree || extra.length || ![record.before, record.target].includes(head) || ![record.before, record.target].includes(ref)
          || await git(["write-tree"]) !== tree
          || await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"])) {
        throw Object.assign(new Error("Native Integrate materialization is unknown; foreign bytes retained"), { code: "TASK_NATIVE_INTEGRATION_UNKNOWN" });
      }
      try {
        if (head !== record.target) await git(["checkout", "--detach", "--no-overwrite-ignore", record.target]);
        await sourceFence();
        if (ref !== record.target) {
          const devRef = `refs/heads/${this.devBranch}`;
          if (record.preparedTargetRef) {
            const input = `update ${devRef} ${record.target} ${record.before}\n`
              + `delete ${record.preparedTargetRef} ${record.target}\n`;
            await git(["update-ref", "--stdin"], dev.projectRoot, { input });
          } else {
            await git(["update-ref", devRef, record.target, record.before]);
          }
        }
        await git(["symbolic-ref", "HEAD", `refs/heads/${this.devBranch}`]);
        // An ordinary live cutover keeps this dev lease through its single terminal readback.
        if (!ownedLease[ordinaryTestCutover]?.composition) {
          await sourceFence();
          await this.assertNativeIntegrationOwned(snapshot,
            { operationId, lease: ownedLease, nativeAbsorptionInput, nativeAbsorptionHistory, validateAbsorption });
        }
      } catch (error) {
        throw Object.assign(new Error(`Native Integrate original Git effect requires readback: ${error.message}`), { code: "TASK_NATIVE_INTEGRATION_UNKNOWN" });
      }
      return { integrated: true, alreadyIntegrated: record.before === record.target, advisoryBaselineCommit: record.before,
        nativeOperationId: operationId, dev: { ...dev, headCommit: record.target } };
    });
  }

  #withdrawalFile(repoRoot) {
    return path.join(this.dataDir, "dev-withdrawals", `${taskRepositoryKey(repoRoot)}.json`);
  }

  async #isTaskMergeParent(taskId, root, mergeHead) {
    void taskId;
    const currentDev = await runGit(["rev-parse", `refs/heads/${this.devBranch}^{commit}`], { cwd: root });
    return mergeHead === currentDev;
  }

  #releaseWaitRef(taskId, repoRoot) {
    return `refs/agent-hub/task-release-waits/${normalizedTaskId(taskId)}/${taskRepositoryKey(repoRoot)}`;
  }

  async clearDependencyWaitOwned({ taskId, projectRoot, blocker, prior, persist, lease }) {
    const root = await repositoryRoot(projectRoot);
    return this.#withClearDevLock(root, lease, async owner => {
      await owner.assertOwned();
      if (await access(this.#withdrawalFile(root)).then(() => true, error => {
        if (error.code === "ENOENT") return false;
        throw error;
      })) throw new Error("Task withdrawal must settle before cancelling its dependency wait");
      const ref = this.#releaseWaitRef(taskId, root);
      const readRef = () => gitMaybe(["rev-parse", "--verify", ref], { cwd: root });
      const object = await readRef();
      if (prior && (prior.ref !== ref || !samePath(prior.repositoryRoot, root) || (object && object !== prior.object))) {
        throw new Error("Task dependency wait changed after admission");
      }
      if (object) {
        const wait = JSON.parse(await runGit(["cat-file", "blob", object], { cwd: root }));
        if (wait.version !== 1 || wait.taskId !== normalizedTaskId(taskId) || !samePath(wait.repositoryRoot, root)
          || wait.blockedBy?.taskId !== blocker.taskId || wait.blockedBy?.resultCommit !== blocker.resultCommit) {
          throw new Error("Task dependency wait does not match the selected prerequisite");
        }
      }
      const intent = prior ?? { ref, object, repositoryRoot: root };
      if (!prior) await persist(intent);
      await owner.assertOwned();
      if (object) await this.#runOwned(["update-ref", "-d", ref, object], { cwd: root, lease: owner });
      if (await readRef()) throw new Error("Task dependency wait changed during cancellation");
      return intent;
    });
  }

  async pendingWithdrawal({ projectRoot, taskId, operationId, includeRecord = false } = {}) {
    const repoRoot = await repositoryRoot(projectRoot);
    const record = await readFile(this.#withdrawalFile(repoRoot), "utf8").then(JSON.parse, (error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!record) return false;
    if (record.version !== 1 || record.taskId !== normalizedTaskId(taskId)
        || record.operationId !== String(operationId ?? "").trim()
        || !samePath(record.repositoryRoot, repoRoot)) {
      throw new Error("Task withdrawal recovery identity does not match");
    }
    return includeRecord ? record : true;
  }

  async #assertTaskReleaseWait(taskId, repoRoot, { allowIntegratedDependency = false } = {}) {
    taskId = normalizedTaskId(taskId);
    const ref = this.#releaseWaitRef(taskId, repoRoot);
    const object = await gitMaybe(["rev-parse", "--verify", ref], { cwd: repoRoot });
    if (!object) return;
    const wait = JSON.parse(await runGit(["cat-file", "blob", object], { cwd: repoRoot }));
    if (wait.version !== 1 || wait.taskId !== taskId || !samePath(wait.repositoryRoot, repoRoot)
        || !/^[a-f0-9]{40}$/u.test(String(wait.blockedBy?.resultCommit ?? ""))) {
      throw new Error("Task release wait identity is invalid");
    }
    if (allowIntegratedDependency && await gitMaybe([
      "merge-base", "--is-ancestor", wait.blockedBy.resultCommit, `refs/heads/${this.devBranch}`,
    ], { cwd: repoRoot }) !== null) return;
    const publication = await this.readPublication();
    const publishedRepository = publicationStateRepositories(publication ?? {}).find((entry) => samePath(entry.root, repoRoot));
    const remote = await gitMaybe(["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"], { cwd: repoRoot });
    const published = publishedRepository?.revision;
    if (!publication?.generation || !remote || !/^[a-f0-9]{40}$/u.test(String(published ?? ""))
        || await gitMaybe(["merge-base", "--is-ancestor", wait.blockedBy.resultCommit, published], { cwd: repoRoot }) === null
        || await gitMaybe(["merge-base", "--is-ancestor", published, remote], { cwd: repoRoot }) === null) {
      throw new TaskDependencyPendingError(taskId, wait.blockedBy);
    }
  }

  async #resolveDevResultConflict({ taskId, repositoryRoot: repoRoot, lease, base, head, incoming, tree, conflicts }) {
    const identity = { base, head, incoming, tree, conflicts };
    const stage = path.join(this.dataDir, "dev-result-resolutions", taskRepositoryKey(repoRoot), taskId,
      taskGitIdentityHash(identity));
    const checkout = path.join(stage, "checkout");
    const file = path.join(stage, "resolution.json");
    await assertPlainIsolationPath(stage);
    const gitAt = (cwd, args, options = {}) => this.#runOwned(args, {
      ...options, cwd, lease, guardRepositoryRoot: repoRoot,
    });
    const git = (args, options) => gitAt(repoRoot, args, options);
    const pending = () => Object.assign(new Error(
      `Resolve the Git conflicts in ${checkout}, stage the resolved paths and commit the merge, then repeat the Task operation.`,
    ), { code: "TASK_DEV_RESULT_CONFLICT", conflicts, nativeConflictRoot: checkout });
    let record = await readFile(file, "utf8").then(JSON.parse, error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!record) {
      await mkdir(stage, { recursive: true });
      const ancestor = await devCommit(git, await devTree(git, base), [], "Task operation conflict base");
      record = { identity,
        ours: await devCommit(git, await devTree(git, head), [ancestor], "Current dev tree"),
        theirs: await devCommit(git, await devTree(git, incoming), [ancestor], "Task effect tree") };
      await writeSelectedRecord(file, record);
    }
    if (JSON.stringify(identity) !== JSON.stringify(record.identity)) throw new Error("Dev resolution identity changed");
    const exists = await lstat(checkout).then(() => true, error => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (!exists) await git(["worktree", "add", "--detach", checkout, record.ours]);
    const local = (args, options) => gitAt(checkout, args, options);
    if (!samePath(await worktreeRoot(checkout), checkout)
        || !samePath(await repositoryRoot(checkout), repoRoot)) {
      throw new Error("Dev resolution checkout ownership changed");
    }
    const commit = await local(["rev-parse", "HEAD"]);
    const mergeHead = await gitMaybe(["rev-parse", "--verify", "MERGE_HEAD"], { cwd: checkout });
    const dirty = await local(["status", "--porcelain", "--untracked-files=all", "-z"], { rawOutput: true });
    if (commit === record.ours) {
      if (!mergeHead && !String(dirty)) {
        await local(["-c", "user.name=Agent Hub", "-c", "user.email=agent-hub@local.invalid",
          "merge", "--no-commit", "--no-ff", "--no-edit", record.theirs], { acceptableExitCodes: [1] });
      }
      throw pending();
    }
    if (mergeHead || String(dirty)) throw pending();
    const ancestry = await local(["rev-list", "--parents", "-n", "1", commit]);
    if (ancestry !== `${commit} ${record.ours} ${record.theirs}`) throw new Error("Dev resolution must commit the captured merge");
    const changed = String(await local(["diff-tree", "-r", "--no-renames", "--name-only", "-z",
      tree, commit], { rawOutput: true })).split("\0").filter(Boolean);
    if (changed.some(file => !conflicts.includes(file))) {
      throw new Error("Dev resolution changed automatically merged paths");
    }
    return devTree(local, commit);
  }

  acceptDevResultOwned(input, commitWorkflow) {
    return this.#withCurrentDevResult(input, verifyDevIntegrationReceipt, commitWorkflow);
  }

  verifyCombinedDevResultOwned(input, commitClosure) {
    return this.#withCurrentDevResult(input, verifyDevResult, commitClosure);
  }

  async #withCurrentDevResult({ taskId, projectRoot, reference, results, lease }, verify, commitWorkflow) {
    const root = await repositoryRoot(projectRoot);
    return this.#withClearDevLock(root, lease, async owner => {
      const git = (args, options) => this.#runOwned(args, { ...options, cwd: root, lease: owner });
      const head = await git(["rev-parse", "--verify", `refs/heads/${this.devBranch}^{commit}`]);
      const tree = await devTree(git, head);
      const verified = await verify(git, { head, tree, resultCommit: reference.resultCommit, results });
      await owner.assertOwned();
      if (await git(["rev-parse", "--verify", `refs/heads/${this.devBranch}^{commit}`]) !== head) {
        throw new Error("dev changed before recording Accept");
      }
      return commitWorkflow({ taskId, repositoryRoot: root, ...verified, devCommit: head, devTree: tree }, owner);
    });
  }

  async withDevReleaseOwned(projectRoot, operation) {
    const root = await repositoryRoot(projectRoot);
    if (!samePath(root, projectRoot)) throw new Error("Dev release requires the registered primary root");
    return this.#withClearDevLock(root, null, async lease => {
      const dev = await this.inspectForwardPreparationDevOwned(root, { lease });
      let tail = Promise.resolve();
      const gitAt = (cwd, args, options) => {
        const next = tail.then(() => this.#runOwned(args, { ...options, cwd, lease, guardRepositoryRoot: root }));
        tail = next.catch(() => {});
        return next;
      };
      try {
        return await operation({ root, dev, assertOwned: () => lease.assertOwned(), gitAt });
      } finally {
        await tail;
      }
    });
  }

  async restoreDeferredResultOwned({ deferred, commitWorkflow, readWorkflowOutcome, ...input }) {
    const pending = await this.pendingWithdrawal({ ...input, includeRecord: true });
    const snapshot = pending?.sourceSnapshot ?? await this.snapshotOwned({ ...input, [ordinaryTestSnapshot]: true });
    const root = snapshot.repositoryRoot;
    return this.#withClearDevLock(root, input.lease, async lease => {
      await this.#importCustodySnapshotOwned(snapshot, lease);
      const baseAdvisory = input.checkTaskBase ? await this.#integrateBaseAdvisory(snapshot, lease) : null;
      return this.withdrawResultOwned({ ...input, projectRoot: root, resultCommit: snapshot.headCommit, lease,
        devResult: { snapshot, deferred }, readWorkflowOutcome,
        commitWorkflow: proof => commitWorkflow(snapshot, proof, baseAdvisory),
      });
    });
  }

  async withdrawResultOwned({
    taskId, taskNumber = null, projectRoot, resultCommit, operationId, lease,
    tasks = [], blockedBy = null, commitWorkflow, readWorkflowOutcome, devResult = null,
  } = {}) {
    const id = normalizedTaskId(taskId);
    const result = exactCommitId(resultCommit, "withdrawn Task result");
    const operation = String(operationId ?? "").trim();
    if (!operation || typeof commitWorkflow !== "function" || typeof readWorkflowOutcome !== "function") {
      throw new Error("Task withdrawal requires its exact lifecycle operation and outcome readback");
    }
    await requiredGuardLease(lease).assertOwned();
    const repoRoot = await repositoryRoot(projectRoot);
    return this.#withClearDevLock(repoRoot, lease, async (ownedLease) => {
      const file = this.#withdrawalFile(repoRoot);
      try {
        let intent = await readFile(file, "utf8").then(JSON.parse, (error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (intent && (intent.operationId !== operation || intent.taskId !== id)) {
          const error = new Error("Another Task withdrawal requires reconciliation; this Task was not changed");
          error.code = "TASK_WITHDRAWAL_BUSY";
          throw error;
        }
        if (intent && (intent.version !== 1 || intent.operationId !== operation || intent.taskId !== id
            || intent.resultCommit !== result || !samePath(intent.repositoryRoot, repoRoot)
            || !samePath(intent.devRoot, path.join(this.devWorktreesRoot, taskRepositoryKey(repoRoot)))
            || intent.waitRef !== this.#releaseWaitRef(id, repoRoot)
            || ![intent.oldWait, intent.newWait].every((sha) => sha === null || /^[a-f0-9]{40}$/u.test(String(sha)))
            || ![intent.beforeDevCommit, intent.afterDevCommit].every((sha) => /^[a-f0-9]{40}$/u.test(String(sha))))) {
          throw new Error("Task withdrawal recovery identity does not match");
        }
        if (!intent) {
          const dev = await this.#prepareDevOwned(repoRoot, repoRoot, ownedLease);
          const branch = taskBranchName(id, repoRoot, taskNumber);
          const evidence = devResult ? null
            : await this.releaseEvidence({ taskId: id, taskNumber, projectRoot: repoRoot, branch, resultCommit: result });
          const isAncestor = async (a, b) => await gitMaybe(["merge-base", "--is-ancestor", a, b], { cwd: repoRoot }) !== null;
          if (!devResult?.snapshot && !await isAncestor(result, dev.headCommit)) {
            throw new Error("Withdrawn Task result is not present in current dev");
          }
          const published = await isAncestor(result, dev.mainCommit);
          const removed = [];
          const retained = [];
          let candidate = dev.mainCommit;
          if (devResult) {
            const git = (args, options) => this.#runOwned(args, { ...options, cwd: repoRoot, lease: ownedLease });
            const resolveConflict = input => this.#resolveDevResultConflict({
              ...input, taskId: id, repositoryRoot: repoRoot, lease: ownedLease,
            });
            if (devResult.snapshot) {
              const { snapshot, deferred } = devResult;
              if (!samePath(snapshot.repositoryRoot, repoRoot) || snapshot.headCommit !== result
                  || await git(["merge-base", deferred.afterDevCommit, dev.headCommit]) !== deferred.afterDevCommit) {
                throw new Error("The deferred result or its current dev ancestry changed");
              }
              const prior = await taskSourceProjection(git, { baseCommit: deferred.baseCommit, resultCommit: deferred.resultCommit });
              const next = await taskSourceProjection(git, { baseCommit: snapshot.baseCommit, resultCommit: result });
              const tree = await restoreDevResult(git, { head: dev.headCommit,
                deferred: { ...deferred, baseCommit: prior?.base ?? deferred.baseCommit }, resultCommit: result,
                sourceBase: next?.base ?? snapshot.baseCommit, resolveConflict });
              candidate = await devCommit(git, tree, [dev.headCommit, result], `Integrate deferred Task ${taskNumber ?? id}`);
            } else {
              if (published) throw new Error("A published Task result cannot be deferred");
              const effects = await devResultEffects(git, { head: dev.headCommit, main: dev.mainCommit, results: devResult.results });
              const tree = await removeDevResult(git, { head: dev.headCommit, effects, resolveConflict });
              candidate = await devCommit(git, tree, [dev.headCommit], `Defer Task ${taskNumber ?? id}`);
              removed.push(...effects.map(effect => effect.after));
            }
          } else if (published) candidate = dev.headCommit;
          else {
            const lineage = new Set(String(await this.#runOwned([
              "rev-list", "--first-parent", "--max-count=4097", result, `^${evidence.baseCommit}`, `^${dev.mainCommit}`,
            ], { cwd: repoRoot, lease: ownedLease })).split(/\r?\n/u).filter(Boolean));
            if (lineage.size > 4096) throw new Error("Task withdrawal lineage exceeds its bounded proof");
            const owners = [];
            if (tasks.length > 4096) throw new Error("Task withdrawal ownership exceeds its bounded proof");
            for (const task of tasks.filter((item) => item.taskId !== id)) {
              const head = exactCommitId(task.resultCommit, "retained Task result");
              const sideLineage = new Set(String(await this.#runOwned([
                "rev-list", "--first-parent", "--max-count=4097", head, `^${dev.mainCommit}`,
              ], { cwd: repoRoot, lease: ownedLease })).split(/\r?\n/u).filter(Boolean));
              if (sideLineage.size > 4096) throw new Error("Retained Task lineage exceeds its bounded proof");
              owners.push({ taskId: normalizedTaskId(task.taskId), resultCommit: head, lineage: sideLineage });
            }
            // A legacy Task may have been based directly on another Task result.
            // Its first-parent ancestry does not transfer that other Task's ownership.
            const inheritedOwners = owners.filter((owner) => lineage.has(owner.resultCommit));
            for (const owner of inheritedOwners) {
              for (const commit of owner.lineage) lineage.delete(commit);
            }
            const history = String(await this.#runOwned([
              "log", "--first-parent", "--reverse", "--format=%H %P", "--max-count=4097", dev.headCommit, `^${dev.mainCommit}`,
            ], { cwd: repoRoot, lease: ownedLease })).split(/\r?\n/u).filter(Boolean);
            if (history.length > 4096) throw new Error("dev withdrawal history exceeds its bounded proof");
            for (const line of history) {
              const [commit, first, side, ...extra] = line.split(" ");
              if (!side || extra.length) throw new Error(`dev withdrawal cannot attribute non-Task integration ${commit}`);
              if (await isAncestor(side, dev.mainCommit)) continue;
              if (lineage.has(side)) { removed.push(commit); continue; }
              const claims = owners.filter((owner) => owner.lineage.has(side));
              if (claims.length !== 1) throw new Error(`dev withdrawal has no unique Task owner for integration ${commit}`);
              const blocked = (message) => {
                const error = new Error(message);
                error.code = "TASK_WITHDRAWAL_DEPENDENCY";
                error.blockedTaskIds = [claims[0].taskId];
                error.integrationCommit = commit;
                return error;
              };
              const sideHistory = String(await this.#runOwned([
                "rev-list", "--max-count=4097", side, `^${dev.mainCommit}`,
              ], { cwd: repoRoot, lease: ownedLease })).split(/\r?\n/u).filter(Boolean);
              if (sideHistory.length > 4096) throw new Error("Retained Task ancestry exceeds its bounded proof");
              if (sideHistory.some((sha) => lineage.has(sha))) throw blocked(`Task ${claims[0].taskId} contains withdrawn Task ${id}`);
              const originalTree = String(await this.#runOwned(["merge-tree", "--write-tree", first, side], { cwd: repoRoot, lease: ownedLease })).split(/\s/u)[0];
              const recordedTree = await this.#runOwned(["rev-parse", `${commit}^{tree}`], { cwd: repoRoot, lease: ownedLease });
              if (originalTree !== recordedTree) throw new Error(`Task ${claims[0].taskId} has a manual dev resolution that cannot be separated automatically`);
              let nextTree;
              try {
                nextTree = String(await this.#runOwned(["merge-tree", "--write-tree", candidate, side], { cwd: repoRoot, lease: ownedLease })).split(/\s/u)[0];
              } catch (error) {
                if (error.processTreeStopped === false) throw error;
                throw blocked(`Task ${claims[0].taskId} cannot be retained without Task ${id}: ${error.message}`);
              }
              candidate = await this.#runOwned([
                "-c", "user.name=Agent Hub", "-c", "user.email=agent-hub@local.invalid",
                "commit-tree", exactCommitId(nextTree, "retained integration tree"), "-p", candidate, "-p", side,
                "-m", `Retain Task ${claims[0].taskId} after withdrawal of ${id}`,
              ], { cwd: repoRoot, lease: ownedLease });
              retained.push(commit);
            }
            if (!removed.length || await isAncestor(result, candidate)) throw new Error("Task withdrawal did not prove removal of the exact result");
          }
          const waitRef = this.#releaseWaitRef(id, repoRoot);
          const oldWait = await gitMaybe(["rev-parse", "--verify", waitRef], { cwd: repoRoot });
          let newWait = oldWait;
          const waiting = blockedBy ? { taskId: normalizedTaskId(blockedBy.taskId), resultCommit: exactCommitId(blockedBy.resultCommit, "dependency result") } : null;
          if (waiting) {
            newWait = await this.#runOwned(["hash-object", "-w", "--stdin"], {
              cwd: repoRoot, lease: ownedLease,
              input: JSON.stringify({ version: 1, taskId: id, repositoryRoot: repoRoot, blockedBy: waiting }),
            });
          }
          intent = {
            version: 1, operationId: operation, taskId: id, resultCommit: result, repositoryRoot: repoRoot,
            devRoot: dev.projectRoot, beforeDevCommit: dev.headCommit, afterDevCommit: candidate,
            waitRef, oldWait, newWait,
            ...(devResult?.snapshot ? { sourceSnapshot: devResult.snapshot } : {}),
            evidence: {
              outcome: devResult?.snapshot ? "reintegrated" : published ? "already_published" : "withdrawn", taskId: id, resultCommit: result,
              beforeDevCommit: dev.headCommit, afterDevCommit: candidate,
              removedIntegrations: removed, retainedIntegrations: retained,
              ...(devResult ? { baseCommit: devResult.snapshot?.baseCommit ?? devResult.results.at(-1).baseCommit,
                beforeDevTree: await devTree(args => this.#runOwned(args, { cwd: repoRoot, lease: ownedLease }), dev.headCommit),
                afterDevTree: await devTree(args => this.#runOwned(args, { cwd: repoRoot, lease: ownedLease }), candidate),
              } : {}),
              ...(waiting ? { blockedBy: waiting } : {}),
            },
          };
          await ownedLease.assertOwned();
          await mkdir(path.dirname(file), { recursive: true });
          const temporary = `${file}.${randomUUID()}.tmp`;
          const handle = await open(temporary, "wx");
          try {
            try { await handle.writeFile(`${JSON.stringify(intent)}\n`, "utf8"); await handle.sync(); }
            finally { await handle.close(); }
            await ownedLease.assertOwned();
            await rename(temporary, file);
          } finally { await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; }); }
        }
        const gitAtDev = (args, options) => this.#runOwned(args, { ...options, cwd: intent.devRoot, lease: ownedLease });
        const moveCheckout = async commit => {
          if (await gitAtDev(["rev-parse", "HEAD^{commit}"]) !== commit) {
            await gitAtDev(["checkout", "--detach", "--no-overwrite-ignore", commit]);
          }
        };
        const finishCheckout = async commit => {
          if (intent.evidence.beforeDevTree) {
            await moveCheckout(commit);
            await gitAtDev(["symbolic-ref", "HEAD", `refs/heads/${this.devBranch}`]);
          } else await gitAtDev(["reset", "--hard", commit]);
        };
        const exchange = async (reverse = false) => {
          const from = reverse ? intent.afterDevCommit : intent.beforeDevCommit;
          const to = reverse ? intent.beforeDevCommit : intent.afterDevCommit;
          const oldWait = reverse ? intent.newWait : intent.oldWait;
          const newWait = reverse ? intent.oldWait : intent.newWait;
          const commands = [`update refs/heads/${this.devBranch} ${to} ${from}`];
          if (oldWait !== newWait) commands.push(newWait
            ? `update ${intent.waitRef} ${newWait} ${oldWait || "0".repeat(40)}`
            : `delete ${intent.waitRef} ${oldWait}`);
          if (intent.evidence.beforeDevTree) await moveCheckout(to);
          await this.#runOwned(["update-ref", "--stdin"], {
            cwd: repoRoot, lease: ownedLease, input: `start\n${commands.join("\n")}\nprepare\ncommit\n`,
          });
          await finishCheckout(to);
        };
        const current = await this.#runOwned(["rev-parse", `refs/heads/${this.devBranch}^{commit}`], { cwd: repoRoot, lease: ownedLease });
        const currentWait = await gitMaybe(["rev-parse", "--verify", intent.waitRef], { cwd: repoRoot });
        const before = current === intent.beforeDevCommit && currentWait === intent.oldWait;
        const after = current === intent.afterDevCommit && currentWait === intent.newWait;
        if (!before && !after) throw new Error("dev or release wait moved outside the pending withdrawal");
        if (intent.evidence.beforeDevTree) {
          const index = await gitAtDev(["write-tree"]);
          const headRef = await gitAtDev(["symbolic-ref", "-q", "HEAD"], { acceptableExitCodes: [1] });
          const head = await gitAtDev(["rev-parse", "HEAD^{commit}"]);
          if ((headRef && headRef !== `refs/heads/${this.devBranch}`)
              || ![intent.beforeDevCommit, intent.afterDevCommit].includes(head)
              || ![intent.evidence.beforeDevTree, intent.evidence.afterDevTree].includes(index)
              || await gitAtDev(["diff-files", "--name-only"]) || await gitAtDev(["ls-files", "--others", "--exclude-standard"])) {
            throw new Error("Managed dev was edited during the Task operation; its changes have been preserved");
          }
          if (await devTree(gitAtDev, intent.afterDevCommit) !== intent.evidence.afterDevTree
              || await devTree(gitAtDev, intent.beforeDevCommit) !== intent.evidence.beforeDevTree) {
            throw new Error("Pending dev operation tree proof changed");
          }
          const retained = `refs/agent-hub/dev-operations/${id}/${taskGitIdentityHash(operation)}`;
          const pin = await gitAtDev(["rev-parse", "--revs-only", retained]);
          if (pin && pin !== intent.afterDevCommit) throw new Error("Pending dev operation pin changed");
          if (!pin) await gitAtDev(["update-ref", retained, intent.afterDevCommit, "0".repeat(40)]);
        }
        const prior = await readWorkflowOutcome();
        if (prior?.status === "committed") {
          if (!after) throw new Error("Committed withdrawal does not match dev");
          await finishCheckout(intent.afterDevCommit);
          await unlink(file);
          return { workflow: prior.result, withdrawal: intent.evidence };
        }
        if (prior?.status !== "not_committed") throw new Error("Task withdrawal lifecycle outcome is unknown");
        try {
          if (!after) await exchange();
          else await finishCheckout(intent.afterDevCommit);
          if (intent.evidence.afterDevTree && await gitAtDev(["write-tree"]) !== intent.evidence.afterDevTree) {
            throw new Error("Dev operation installed a different tree");
          }
          await ownedLease.assertOwned();
          const workflow = await commitWorkflow(intent.evidence);
          await ownedLease.assertOwned();
          await unlink(file);
          return { workflow, withdrawal: intent.evidence };
        } catch (error) {
          await ownedLease.assertOwned();
          const outcome = await readWorkflowOutcome();
          if (outcome?.status === "committed") {
            await unlink(file);
            return { workflow: outcome.result, withdrawal: intent.evidence };
          }
          if (outcome?.status === "not_committed" && error.processTreeStopped !== false) {
            const head = await this.#runOwned(["rev-parse", `refs/heads/${this.devBranch}^{commit}`], { cwd: repoRoot, lease: ownedLease });
            if (head === intent.afterDevCommit) await exchange(true);
            else if (head !== intent.beforeDevCommit) throw new Error("Task withdrawal rollback found an unrelated dev revision", { cause: error });
            else if (intent.evidence.beforeDevTree) await finishCheckout(intent.beforeDevCommit);
            await unlink(file);
          }
          throw error;
        }
      } catch (error) {
        // Read ownership before releasing the repository lock. A foreign intent
        // cannot turn this operation's proven refusal into an unknown effect.
        const pending = await readFile(file, "utf8").then(JSON.parse, (readError) => {
          if (readError.code === "ENOENT") return null;
          throw readError;
        });
        if (pending?.operationId === operation && pending?.taskId === id) {
          error.code = "TASK_WITHDRAWAL_UNKNOWN";
        }
        throw error;
      }
    });
  }

  async reconcile({ projectRoots = [] } = {}) {
    const repositories = [];
    for (const registration of projectRoots) {
      const projectRoot = typeof registration === "string" ? registration : registration?.projectRoot;
      if (!projectRoot) continue;
      try {
        const repoRoot = await repositoryRoot(projectRoot);
        await this.#withClearDevLock(repoRoot, null, async (lease) => {
          const devRoot = await worktreeForBranch(repoRoot, this.devBranch);
          if (!devRoot) {
            repositories.push({ projectRoot, repositoryRoot: repoRoot, status: "ready", devRoot: null });
            return;
          }
          if (!pathInside(this.devWorktreesRoot, devRoot)) {
            repositories.push({ projectRoot, repositoryRoot: repoRoot, status: "external", devRoot });
            return;
          }
          await this.#assertRecoverableDev(repoRoot, devRoot, { lease });
          repositories.push({ projectRoot, repositoryRoot: repoRoot, status: "ready", devRoot });
        });
      } catch (error) {
        repositories.push({ projectRoot, status: "blocked", reason: error.message });
      }
    }
    return { repositories };
  }

  async snapshotAndMerge(params = {}) {
    return this.withTaskLock(params.taskId, (lease) => this.snapshotAndMergeOwned({ ...params, lease }));
  }

  async snapshotAndMergeOwned(params = {}) {
    const prepared = params[ordinaryTestPreparation];
    await requiredGuardLease(params.lease).assertOwned();
    await this.#assertNoProcessTreeGuard(params.taskId);
    if (params.initialNativeTest) await params.validateInitialNativeTest();
    const repoRoot = await repositoryRoot(params.projectRoot);
    await this.#assertTaskReleaseWait(params.taskId, repoRoot,
      { allowIntegratedDependency: Boolean(params.lease[ordinaryTestCutover]) });
    if (params.nativeAbsorptionHistory) {
      params.validateAbsorption();
      await this.#nativeSelectedCompositionForResult(params.nativeAbsorptionHistory, params.lease);
    }
    if (params.expectedResultReferences) {
      params = { ...params, expectedResultCommit: params.expectedResultReferences
        .find((reference) => samePath(reference.projectRoot, repoRoot))?.resultCommit ?? null };
    }
    if (params.expectedResultCommit) {
      const reused = await this.#reuseTestResultOwned(params);
      if (reused) return reused;
    }
    const pendingNative = params.operationId ? await this.pendingNativeIntegrationOwned({ ...params, projectRoot: repoRoot }) : null;
    const snapshot = pendingNative?.snapshot ?? prepared?.snapshot ?? await this.snapshotOwned(params);
    await params.lease.assertOwned();
    if (!snapshot.changedFiles.length) {
      const dev = await this.#withClearDevLock(snapshot.repositoryRoot, params.lease, (ownedLease) => (
        this.#prepareDevOwned(snapshot.repositoryRoot, snapshot.repositoryRoot, ownedLease)
      ));
      const alreadyIntegrated = await gitMaybe([
        "merge-base", "--is-ancestor", snapshot.headCommit, dev.headCommit,
      ], { cwd: dev.projectRoot }) !== null;
      return {
        snapshot,
        integration: {
          dev,
          alreadyIntegrated,
          outcome: "no_result",
          integrated: false,
          resultProved: false,
          error: "Task has no result relative to its immutable base",
        },
      };
    }
    await params.lease.assertOwned();
    const baseAdvisory = params.checkTaskBase ? await this.#integrateBaseAdvisory(snapshot, params.lease) : null;
    const integration = await this.mergeIntoDevOwned(snapshot, { lease: params.lease, operationId: params.operationId,
      nativeAbsorptionInput: params.nativeAbsorptionInput, expectedTaskRevision: params.expectedTaskRevision,
      nativeAbsorptionHistory: params.nativeAbsorptionHistory,
      initialNativeTest: params.initialNativeTest, validateInitialNativeTest: params.validateInitialNativeTest,
      validateAbsorption: params.validateAbsorption, ordinaryTestStage: prepared?.stage,
      validateOrdinaryTask: params.validateOrdinaryTask });
    if (integration.integrated) {
      await params.lease.assertOwned();
      await this.#withClearDevLock(snapshot.repositoryRoot, params.lease, (ownedLease) => (
        this.#runOwned([
          "update-ref",
          this.#custodyResultRef(snapshot.taskId, taskRepositoryKey(snapshot.repositoryRoot)),
          snapshot.headCommit,
        ], { cwd: snapshot.repositoryRoot, lease: ownedLease })
      ));
      await params.lease.assertOwned();
    }
    return { snapshot, baseAdvisory,
      integration: { ...integration, outcome: integration.integrated ? "integrated" : "conflict", resultProved: integration.integrated } };
  }

  async #reuseTestResultOwned(params) {
    const expectedCommit = exactCommitId(params.expectedResultCommit, "previous Integrate result");
    const workspace = await this.prepareOwned({ ...params,
      allowIntegratedDependency: Boolean(params.lease[ordinaryTestCutover]) });
    if (workspace.headCommit !== expectedCommit) return null;
    const taskRoot = await worktreeRoot(workspace.projectRoot);
    const resultRef = this.#custodyResultRef(workspace.taskId, taskRepositoryKey(workspace.repositoryRoot));
    const recordedCommit = await gitMaybe(["rev-parse", "--verify", `${resultRef}^{commit}`], {
      cwd: workspace.repositoryRoot,
    });
    if (recordedCommit !== expectedCommit) return null;
    const git = (args, options) => this.#runOwned(args, { ...options, cwd: taskRoot, lease: params.lease });
    const rebased = await effectiveRebasedTaskBase(git,
      taskRebaseRefPrefix(workspace.taskId, taskRepositoryKey(workspace.repositoryRoot)), expectedCommit, workspace.baseCommit);
    const baseCommit = rebased?.base ?? workspace.baseCommit;
    const projected = await taskSourceProjection(git, { baseCommit, resultCommit: expectedCommit });
    const diff = await git([
      "-c", "core.quotePath=false", "diff", "--name-status", "--find-renames",
      projected?.base ?? baseCommit, expectedCommit, "--",
    ]);
    const changedFiles = changedFilesFromNameStatus(diff, workspace.repositoryRoot);
    if (!changedFiles.length) return null;
    return this.#withClearDevLock(workspace.repositoryRoot, params.lease, async (ownedLease) => {
      const dev = await this.#prepareDevOwned(workspace.repositoryRoot, workspace.repositoryRoot, ownedLease);
      // Waiting for dev must not turn an earlier clean-worktree observation into current evidence.
      if (await runGit(["rev-parse", "HEAD^{commit}"], { cwd: taskRoot }) !== expectedCommit) return null;
      const status = await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
        cwd: taskRoot,
      });
      if (status) return null;
      const mergeHeadPath = await runGit(["rev-parse", "--git-path", "MERGE_HEAD"], { cwd: taskRoot });
      if (await access(path.resolve(taskRoot, mergeHeadPath)).then(() => true, () => false)) return null;
      const integrated = await gitMaybe([
        "merge-base", "--is-ancestor", expectedCommit, dev.headCommit,
      ], { cwd: dev.projectRoot }) !== null;
      if (!integrated) return null;
      await ownedLease.assertOwned();
      return {
        snapshot: {
          ...workspace,
          baseCommit,
          ...(rebased ? { rebaseBaseRef: rebased.ref, gitBaseline: { repoRoot: workspace.repositoryRoot, tree: projected?.base ?? baseCommit } } : {}),
          changedFiles,
          resultSnapshot: { repoRoot: workspace.repositoryRoot, tree: expectedCommit },
        },
        integration: {
          dev, integrated: true, alreadyIntegrated: true, resultProved: true, advisoryBaselineCommit: dev.headCommit,
          outcome: "integrated", reusedResult: true,
        },
      };
    });
  }

  async releaseEvidence({ taskId, taskNumber = null, projectRoot, branch, resultCommit, previousDiff = null,
    acceptedReferenceOnly = false } = {}) {
    const id = normalizedTaskId(taskId);
    const repoRoot = await repositoryRoot(projectRoot);
    const expectedBranch = taskBranchName(id, repoRoot, taskNumber);
    const legacyBranch = taskBranchName(id, repoRoot);
    // A stored Windows root may use its 8.3 spelling while Git resolves the
    // same repository to the long native path (or vice versa). Branch names
    // created before that canonicalization must remain valid for this exact
    // repository; the commit and repository evidence below are still checked.
    const storedRootBranch = taskBranchName(id, projectRoot, taskNumber);
    const storedRootLegacyBranch = taskBranchName(id, projectRoot);
    const storedBranch = String(branch ?? "").trim();
    if (![expectedBranch, legacyBranch, storedRootBranch, storedRootLegacyBranch].includes(storedBranch)) {
      throw new Error(`Task branch does not match its repository: ${branch}`);
    }
    const repoKeys = [...new Set([taskRepositoryKey(repoRoot), taskRepositoryKey(projectRoot)])];
    const baseRefs = repoKeys.map(repoKey => this.#custodyBaseRef(id, repoKey));
    const adoptionRefs = repoKeys.map(repoKey => taskLegacyAdoptionRef(id, repoKey));
    const branchRef = `refs/heads/${storedBranch}`;
    const custody = this.#claimNamespace(id);
    if (custody && storedBranch !== custody.namespace.workspace.branch) throw new Error("Custody result branch differs");
    const refNames = new Set([...baseRefs, ...adoptionRefs, ...(!custody && !acceptedReferenceOnly ? [branchRef] : [])]);
    const refObjects = new Map();
    const refs = await runGit(["for-each-ref", "--format=%(refname)%00%(objectname)%00%(objecttype)",
      ...refNames], { cwd: repoRoot });
    for (const line of refs.split(/\r?\n/u).filter(Boolean)) {
      const [ref, object, type] = line.split("\0");
      if (refNames.has(ref)) refObjects.set(ref, { object, type });
    }
    const resolveRef = async (ref) => {
      const observed = refObjects.get(ref);
      if (!observed) return null;
      if (observed.type === "commit") return observed.object;
      return gitMaybe(["rev-parse", "--verify", `${ref}^{commit}`], { cwd: repoRoot });
    };
    const existingCommits = async (refList) => {
      const values = [];
      for (const ref of refList) {
        const commit = await resolveRef(ref);
        if (commit && !values.includes(commit)) values.push(commit);
      }
      if (values.length > 1) throw new Error("Task repository path aliases have conflicting Git evidence");
      return values[0] ?? null;
    };
    const claimBaseCommit = await existingCommits(baseRefs);
    if (!claimBaseCommit) {
      await runGit(["rev-parse", "--verify", `${baseRefs[0]}^{commit}`], { cwd: repoRoot });
      throw new Error("Task base reference is unavailable");
    }
    const branchCommit = acceptedReferenceOnly ? null : ((!custody && await resolveRef(branchRef))
      || await runGit(["rev-parse", "--verify", `${branchRef}^{commit}`], { cwd: custody?.namespace.root ?? repoRoot }));
    const acceptedCommit = resultCommit === branchCommit && !custody ? branchCommit
      : await runGit(["rev-parse", "--verify", `${String(resultCommit)}^{commit}`], { cwd: repoRoot });
    const rebased = await effectiveRebasedTaskBase(
      (args, options) => runGit(["--no-replace-objects", ...args], { ...options, cwd: repoRoot }),
      taskRebaseRefPrefix(id, taskRepositoryKey(repoRoot)), acceptedCommit, claimBaseCommit);
    const baseCommit = rebased?.base ?? claimBaseCommit;
    if (custody && !acceptedReferenceOnly
        && await runGit(["rev-parse", `${this.#custodyResultRef(id, taskRepositoryKey(repoRoot))}^{commit}`], { cwd: repoRoot }) !== acceptedCommit) {
      throw new Error("Task result is not the current custody result authority");
    }
    if (branchCommit && acceptedCommit !== branchCommit) {
      await runGit(["merge-base", "--is-ancestor", acceptedCommit, branchCommit], { cwd: repoRoot });
    }
    const adoptedCommit = await existingCommits(adoptionRefs);
    const diffAuthority = JSON.stringify([repoRoot, storedBranch, baseCommit, acceptedCommit, adoptedCommit]);
    if (previousDiff && previousDiff.diffAuthority !== diffAuthority) {
      throw new Error("Task release diff authority changed");
    }
    const pathspecs = adoptedCommit === acceptedCommit
      ? ["--", ".", ":(exclude,glob)**/CHANGELOG.md"]
      : ["--"];
    const projected = previousDiff ? null : await taskSourceProjection(
      (args, options) => runGit(["--no-replace-objects", ...args], { ...options, cwd: repoRoot }),
      { baseCommit, resultCommit: acceptedCommit });
    const changedFiles = previousDiff?.changedFiles ?? changedFilesFromNameStatus(await runGit([
      "--no-replace-objects", "-c", "core.quotePath=false",
      "diff", "--name-status", "--find-renames", projected?.base ?? baseCommit, acceptedCommit, ...pathspecs,
    ], { cwd: repoRoot }), repoRoot);
    return {
      projectRoot: repoRoot,
      branch: storedBranch,
      baseCommit,
      resultCommit: acceptedCommit,
      changedFiles,
      diffAuthority,
    };
  }

  async releaseBaseEvidence({ projectRoot, publishedBaseCommit, tasks = [], lease = null, committedDev = false } = {}) {
    return measureTaskOperation("release:base-evidence", async () => {
    const repoRoot = await repositoryRoot(projectRoot);
    const published = exactCommitId(publishedBaseCommit, "published release base");
    const readEvidence = async (ownedLease) => {
      const mainRef = "refs/heads/main";
      const rows = String(await this.#runOwned(["for-each-ref",
        "--format=%(refname)%00%(objectname)%00%(objecttype)", mainRef,
        ...(tasks.length ? [TASK_UPSTREAM_ADOPTION_REF_PREFIX] : []),
      ], { cwd: repoRoot, lease: ownedLease })).split(/\r?\n/u).filter(Boolean).map(row => row.split("\0"));
      const main = rows.find(([ref]) => ref === mainRef);
      const localMain = main?.[2] === "commit" ? main[1] : await localMainCommit(repoRoot);
      // Main can prove existence of the publication object only when the
      // two independent authorities name the exact same commit.
      if (localMain !== published) {
        await this.#runOwned(["cat-file", "-e", `${published}^{commit}`], { cwd: repoRoot, lease: ownedLease });
      }
      const currentRefs = rows.filter(([ref]) => ref.startsWith(TASK_UPSTREAM_ADOPTION_REF_PREFIX))
        .map(([ref, object]) => `${ref}\0${object}`);
      const adoptions = [];
      for (const task of [...tasks].sort((a, b) => String(a.taskId).localeCompare(String(b.taskId)))) {
        const verified = await this.#recordedUpstreamAdoptionForSnapshot({ taskId: task.taskId,
          repoRoot, snapshotCommit: task.resultCommit, localMain, lease: ownedLease,
          publishedBaseCommit: published, currentRefs });
        if (!verified) continue;
        if (task.baseCommit != null && task.baseCommit !== verified.record.taskBaseCommit) {
          throw new Error("Selected Task adoption registered base changed");
        }
        adoptions.push({ taskId: task.taskId, resultCommit: task.resultCommit,
          recordRef: verified.recordRef, recordHash: verified.recordHash,
          adoptedCommit: verified.record.adoptedCommit, acceptedLocalMainCommit: localMain });
      }
      return { publishedBaseCommit: published, baseCommit: localMain,
        compositionPolicy: "main-selected-git-merge-v1", adoptions };
    };
    return committedDev ? readEvidence({ ...lease, guardScope: "task" })
      : this.#withClearDevLock(repoRoot, lease, readEvidence);
    });
  }

  async #squashTransferPreview({
    source, survivor, projectRoot, baselineResultCommit, newResultCommit, devAfterTree,
    authority, lease, cutover = null,
  } = {}) {
    const repoRoot = await repositoryRoot(projectRoot);
    const sourceId = normalizedTaskId(source?.id);
    const survivorId = normalizedTaskId(survivor?.id);
    if (sourceId === survivorId) throw new Error("Task squash transfer requires two distinct Tasks");
    const referenceFor = (task, label) => {
      const references = (task?.gitReferences ?? []).filter((item) => samePath(item.projectRoot, repoRoot));
      if (references.length !== 1) throw new Error(`${label} requires one exact Integrate result`);
      return references[0];
    };
    const sourceReference = referenceFor(source, "Squash source Task");
    const survivorReference = referenceFor(survivor, "Squash survivor Task");
    const baseline = exactCommitId(baselineResultCommit, "squash baseline result");
    const result = exactCommitId(newResultCommit, "squash survivor result");
    const afterTree = exactCommitId(devAfterTree, "squash dev result tree");
    const previousResult = exactCommitId(
      survivorReference.resultCommit,
      "squash survivor previous result",
    );
    const sourceResult = exactCommitId(sourceReference.resultCommit, "squash source result");
    const sourceBranchHead = await this.#runOwned([
      "rev-parse", "--verify", `refs/heads/${sourceReference.branch}^{commit}`,
    ], { cwd: repoRoot, lease });
    const survivorBranchHead = await this.#runOwned([
      "rev-parse", "--verify", `refs/heads/${survivorReference.branch}^{commit}`,
    ], { cwd: repoRoot, lease });
    if (sourceBranchHead !== sourceResult) throw new Error("Squash source branch changed after Integrate");
    if (cutover) {
      if (survivorBranchHead !== previousResult) {
        throw new Error("Squash cutover survivor branch changed from the accepted prior result");
      }
      const main = await this.#runOwned(["rev-parse", "refs/heads/main^{commit}"], { cwd: repoRoot, lease });
      if (main !== cutover.expectedMainCommit) throw new Error("Squash cutover main identity changed");
      const snapshot = await this.#taskWorktreeSnapshotTree(survivorId, repoRoot, lease);
      if (snapshot.headCommit !== previousResult || snapshot.tree !== cutover.expectedPreservedTree) {
        throw new Error("Squash cutover survivor worktree changed from the reviewed preserved tree");
      }
    } else if (survivorBranchHead !== result) {
      throw new Error("Squash survivor branch must point to the exact new clean result");
    }
    if (await gitMaybe(["merge-base", "--is-ancestor", baseline, result], { cwd: repoRoot }) === null) {
      throw new Error("Squash clean baseline must be an ancestor of the new survivor result");
    }
    for (const [task, expected, label] of [
      [source, sourceResult, "source"], ...(!cutover ? [[survivor, result, "survivor"]] : []),
    ]) {
      const workspaces = await this.describe(task.id);
      const workspace = workspaces.find((item) => samePath(item.repositoryRoot, repoRoot));
      if (!workspace || workspace.dirty || workspace.headCommit !== expected) {
        throw new Error(`Squash ${label} Task requires a clean exact managed worktree`);
      }
    }
    const repoKey = taskRepositoryKey(repoRoot);
    const sourceBase = await this.#runOwned([
      "rev-parse", "--verify", `${this.#custodyBaseRef(sourceId, repoKey)}^{commit}`,
    ], { cwd: repoRoot, lease });
    const survivorBase = await this.#runOwned([
      "rev-parse", "--verify", `${this.#custodyBaseRef(survivorId, repoKey)}^{commit}`,
    ], { cwd: repoRoot, lease });
    await this.#runOwned(["cat-file", "-e", `${afterTree}^{tree}`], { cwd: repoRoot, lease });
    const devRoot = await worktreeForBranch(repoRoot, this.devBranch);
    if (!devRoot) throw new Error("Squash transfer requires the managed dev worktree");
    const devBeforeCommit = await this.#runOwned([
      "rev-parse", `refs/heads/${this.devBranch}^{commit}`,
    ], { cwd: repoRoot, lease });
    const devStatus = await this.#runOwned([
      "status", "--porcelain=v1", "-z", "--untracked-files=all",
    ], { cwd: devRoot, lease });
    if (devStatus) throw new Error("Squash transfer requires a clean managed dev worktree");
    const changedPaths = async (left, right) => String(await this.#runOwned([
      "diff", "--no-renames", "--name-only", "-z", left, right, "--",
      ".", ":(exclude,glob)**/CHANGELOG.md", ":(exclude)CHANGELOG.md",
    ], { cwd: repoRoot, lease })).split("\0").filter(Boolean).sort();
    const sourcePaths = await changedPaths(sourceBase, sourceResult);
    const ownerPaths = await changedPaths(baseline, result);
    if (!sourcePaths.length) throw new Error("Squash source result has no transferable changes");
    if (!ownerPaths.length) throw new Error("Squash survivor result has no replacement delta");
    const actualDevPaths = await changedPaths(devBeforeCommit, afterTree);
    const ownerPathSet = new Set(ownerPaths);
    const foreignChanges = actualDevPaths.filter((name) => !ownerPathSet.has(name));
    if (foreignChanges.length) {
      throw new Error(`Squash transfer changed paths outside its exact owner delta: ${foreignChanges.join(", ")}`);
    }
    const treeEntry = async (treeish, name) => {
      const value = await this.#treeEntryAt(repoRoot, treeish, name, lease);
      return value ? { mode: value.mode, object: value.object } : null;
    };
    const sourceWitnesses = [];
    for (const name of sourcePaths) sourceWitnesses.push({
      path: name,
      source: await treeEntry(sourceResult, name),
      survivor: await treeEntry(result, name),
    });
    const ownerWitnesses = [];
    for (const name of ownerPaths) {
      const witness = {
        path: name,
        baseline: await treeEntry(baseline, name),
        beforeDev: await treeEntry(devBeforeCommit, name),
        newResult: await treeEntry(result, name),
        afterDev: await treeEntry(afterTree, name),
      };
      if (sameTreeEntry(witness.beforeDev, witness.afterDev)
          && !sameTreeEntry(witness.afterDev, witness.newResult)) {
        witness.disposition = LF_NORMALIZATION_ALREADY_PRESENT;
        if (!await this.#isExactLfNormalizationWitness(repoRoot, witness, lease)) {
          delete witness.disposition;
        }
      }
      ownerWitnesses.push(witness);
    }
    const proof = normalizedTaskSquashTransfer({
      version: 1,
      kind: "task-squash-transfer-v1",
      survivor: {
        taskId: survivorId,
        revision: survivor.revision,
        releaseRevision: survivor.releaseRevision ?? survivor.revision,
        resultCommit: result,
        baseCommit: survivorBase,
        branch: survivorReference.branch,
      },
      source: {
        taskId: sourceId,
        revision: source.revision,
        releaseRevision: source.releaseRevision ?? source.revision,
        resultCommit: sourceResult,
        baseCommit: sourceBase,
        branch: sourceReference.branch,
      },
      projectRoot: repoRoot,
      previousResultCommit: previousResult,
      baselineResultCommit: baseline,
      devBeforeCommit,
      devAfterTree: afterTree,
      sourceWitnesses,
      ownerWitnesses,
      authority,
    });
    await this.#verifySquashNormalizationWitnesses(repoRoot, proof, lease);
    return proof;
  }

  async #taskWorktreeSnapshotTree(taskId, repoRoot, lease) {
    const workspace = (await this.describe(taskId))
      .find((item) => samePath(item.repositoryRoot, repoRoot));
    if (!workspace) throw new Error("Squash cutover requires the managed survivor worktree");
    const root = await worktreeRoot(workspace.projectRoot);
    const headCommit = await this.#runOwned(["rev-parse", "HEAD^{commit}"], { cwd: root, lease });
    const indexPath = path.resolve(root, await this.#runOwned(["rev-parse", "--git-path", "index"], {
      cwd: root, lease,
    }));
    const temporaryRoot = path.join(this.taskWorktreesRoot, normalizedTaskId(taskId), "scratch", randomUUID());
    const temporaryIndex = path.join(temporaryRoot, "index");
    await mkdir(temporaryRoot, { recursive: true });
    try {
      await writeFile(temporaryIndex, await readFile(indexPath), { flag: "wx" });
      const env = { GIT_INDEX_FILE: temporaryIndex };
      await this.#runOwned(["add", "-A", "--", "."], { cwd: root, lease, env });
      const tree = await this.#runOwned(["write-tree"], { cwd: root, lease, env });
      return { workspace, root, headCommit, tree };
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  async #squashCutoverMaterializationPlan(cutover, repoRoot, lease) {
    const addedPaths = String(await this.#runOwned([
      "diff", "--no-renames", "--name-only", "--diff-filter=A", "-z",
      cutover.expectedPreservedTree, cutover.reviewedSourceTree,
    ], { cwd: repoRoot, lease })).split("\0").filter(Boolean).sort();
    const temporaryRoot = path.join(this.taskWorktreesRoot, normalizedTaskId(cutover.squashTransfer.survivor.taskId), "scratch", randomUUID());
    const temporaryIndex = path.join(temporaryRoot, "index");
    await mkdir(temporaryRoot, { recursive: true });
    try {
      const env = { GIT_INDEX_FILE: temporaryIndex };
      await this.#runOwned(["read-tree", cutover.reviewedSourceTree], { cwd: repoRoot, lease, env });
      if (addedPaths.length) {
        await this.#runOwned(["update-index", "--force-remove", "-z", "--stdin"], {
          cwd: repoRoot, lease, env, input: `${addedPaths.join("\0")}\0`,
        });
      }
      const withoutAddedTree = await this.#runOwned(["write-tree"], { cwd: repoRoot, lease, env });
      const additions = [];
      for (const name of addedPaths) {
        const entry = await this.#treeEntryAt(repoRoot, cutover.reviewedSourceTree, name, lease);
        if (!entry) throw new Error(`Squash cutover target addition changed: ${name}`);
        additions.push({ path: name, mode: entry.mode, object: entry.object });
      }
      return { additions, withoutAddedTree };
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  async #isSquashCutoverPartialTree(tree, plan, cutover, repoRoot, lease) {
    if (tree === plan.withoutAddedTree) return true;
    const changedPaths = String(await this.#runOwned([
      "diff", "--name-only", "-z", plan.withoutAddedTree, tree,
    ], { cwd: repoRoot, lease })).split("\0").filter(Boolean);
    const additions = new Map(plan.additions.map((entry) => [entry.path, entry]));
    if (!changedPaths.length || changedPaths.some((name) => !additions.has(name))) return false;
    for (const name of changedPaths) {
      const actual = await this.#treeEntryAt(repoRoot, tree, name, lease);
      const expected = additions.get(name);
      if (!actual || actual.mode !== expected.mode || actual.object !== expected.object) return false;
    }
    return true;
  }

  async previewSquashCutoverOwned(params = {}) {
    await requiredGuardLease(params.lease).assertOwned();
    const repoRoot = await repositoryRoot(params.projectRoot);
    return this.#withClearDevLock(repoRoot, params.lease, async (lease) => {
      const sourceRoot = canonicalPath(params.reviewedSourceRoot);
      const result = exactCommitId(params.newResultCommit, "squash survivor result");
      await this.#runOwned(["fetch", "--no-tags", "--no-write-fetch-head", sourceRoot, result], {
        cwd: repoRoot, lease,
      });
      const resultTree = await this.#runOwned(["rev-parse", `${result}^{tree}`], { cwd: repoRoot, lease });
      if (resultTree !== params.cutover?.reviewedSourceTree) {
        throw new Error("Squash cutover reviewed source tree changed");
      }
      return this.#squashTransferPreview({ ...params, projectRoot: repoRoot, lease });
    });
  }

  async readSquashCutoverOwned(cutoverValue, { projectRoot, lease } = {}) {
    const cutover = normalizedTaskSquashCutover(cutoverValue);
    const proof = cutover.squashTransfer;
    const repoRoot = await repositoryRoot(projectRoot);
    return this.#withClearDevLock(repoRoot, lease, async (ownedLease) => {
      const main = await this.#runOwned(["rev-parse", "refs/heads/main^{commit}"], { cwd: repoRoot, lease: ownedLease });
      if (main !== cutover.expectedMainCommit) return { status: "unknown", cutover, reason: "main changed" };
      const branch = await this.#runOwned([
        "rev-parse", `refs/heads/${proof.survivor.branch}^{commit}`,
      ], { cwd: repoRoot, lease: ownedLease });
      const snapshot = await this.#taskWorktreeSnapshotTree(proof.survivor.taskId, repoRoot, ownedLease);
      if (branch === proof.previousResultCommit && snapshot.headCommit === proof.previousResultCommit
          && snapshot.tree === cutover.expectedPreservedTree) {
        const preservedRef = `refs/agent-hub/task-squash-cutovers/${cutover.cutoverHash}/preserved`;
        const preservedCommit = await gitMaybe(["rev-parse", "--verify", `${preservedRef}^{commit}`], { cwd: repoRoot });
        if (preservedCommit) {
          const plan = await this.#squashCutoverMaterializationPlan(cutover, repoRoot, ownedLease);
          const stagedTree = await this.#runOwned(["write-tree"], { cwd: snapshot.root, lease: ownedLease });
          const unstaged = await this.#runOwned(["diff-files", "--name-only", "-z"], {
            cwd: snapshot.root, lease: ownedLease,
          });
          if (plan.additions.length && plan.withoutAddedTree === cutover.expectedPreservedTree
              && stagedTree === plan.withoutAddedTree && !unstaged) {
            return { status: "materializing_additions", cutover };
          }
          return { status: "pending_survivor_index", cutover };
        }
        return { status: "not_staged", cutover };
      }
      if (branch === proof.previousResultCommit && snapshot.headCommit === proof.previousResultCommit
          && snapshot.tree === cutover.reviewedSourceTree) {
        const stagedTree = await this.#runOwned(["write-tree"], { cwd: snapshot.root, lease: ownedLease });
        const unstaged = await this.#runOwned(["diff-files", "--name-only", "-z"], {
          cwd: snapshot.root, lease: ownedLease,
        });
        if (stagedTree === cutover.reviewedSourceTree && !unstaged) {
          return { status: "staged_before_ref", cutover };
        }
      }
      if (branch === proof.previousResultCommit && snapshot.headCommit === proof.previousResultCommit) {
        const plan = await this.#squashCutoverMaterializationPlan(cutover, repoRoot, ownedLease);
        if (await this.#isSquashCutoverPartialTree(
          snapshot.tree, plan, cutover, repoRoot, ownedLease,
        )) return { status: "materializing_additions", cutover };
      }
      if (branch !== proof.survivor.resultCommit || snapshot.headCommit !== proof.survivor.resultCommit
          || snapshot.tree !== cutover.reviewedSourceTree || snapshot.workspace.dirty) {
        return { status: "unknown", cutover, reason: "survivor staging is partial or changed" };
      }
      const squash = await this.readSquashTransferOwned(proof, { projectRoot: repoRoot, lease: ownedLease });
      return { ...squash, cutover };
    });
  }

  async applySquashCutoverOwned({ cutover: cutoverValue, source, survivor, lease } = {}) {
    await requiredGuardLease(lease).assertOwned();
    const cutover = normalizedTaskSquashCutover(cutoverValue);
    const proof = cutover.squashTransfer;
    const repoRoot = await repositoryRoot(proof.projectRoot);
    return this.#withClearDevLock(repoRoot, lease, async (ownedLease) => {
      const preservedRef = `refs/agent-hub/task-squash-cutovers/${cutover.cutoverHash}/preserved`;
      const preservedMessage = `task squash cutover preserved ${cutover.cutoverHash}`;
      const readPreservedCommit = async () => {
        const existing = await gitMaybe(["rev-parse", "--verify", `${preservedRef}^{commit}`], { cwd: repoRoot });
        if (!existing) return null;
        const existingTree = await this.#runOwned(["rev-parse", `${existing}^{tree}`], {
          cwd: repoRoot, lease: ownedLease,
        });
        const existingParent = await this.#runOwned(["rev-parse", `${existing}^`], {
          cwd: repoRoot, lease: ownedLease,
        });
        const existingMessage = await this.#runOwned(["show", "-s", "--format=%B", existing], {
          cwd: repoRoot, lease: ownedLease,
        });
        if (existingTree !== cutover.expectedPreservedTree
            || existingParent !== proof.previousResultCommit
            || existingMessage !== preservedMessage) {
          throw new Error("Squash cutover preserved ref changed");
        }
        return existing;
      };
      let readback = await this.readSquashCutoverOwned(cutover, { projectRoot: repoRoot, lease: ownedLease });
      if (["not_staged", "pending_survivor_index"].includes(readback.status)) {
        const snapshot = await this.#taskWorktreeSnapshotTree(proof.survivor.taskId, repoRoot, ownedLease);
        if (snapshot.headCommit !== proof.previousResultCommit
            || snapshot.tree !== cutover.expectedPreservedTree) {
          throw new Error("Squash cutover survivor changed after preservation readback");
        }
        const ignoredPaths = String(await this.#runOwned([
          "ls-files", "--others", "--ignored", "--exclude-standard", "-z",
        ], { cwd: snapshot.root, lease: ownedLease })).split("\0").filter(Boolean);
        const targetPaths = String(await this.#runOwned([
          "ls-tree", "-r", "--name-only", "-z", proof.survivor.resultCommit,
        ], { cwd: repoRoot, lease: ownedLease })).split("\0").filter(Boolean);
        const ignoreCase = await this.#runOwned(["config", "--bool", "core.ignorecase"], {
          cwd: snapshot.root, lease: ownedLease,
        }).catch(() => "false") === "true";
        const comparablePath = (value) => ignoreCase ? value.toLocaleLowerCase("en-US") : value;
        const ignoredCollision = ignoredPaths.find((ignoredPath) => targetPaths.some((targetPath) => (
          comparablePath(ignoredPath) === comparablePath(targetPath)
          || comparablePath(ignoredPath).startsWith(`${comparablePath(targetPath)}/`)
          || comparablePath(targetPath).startsWith(`${comparablePath(ignoredPath)}/`)
        )));
        if (ignoredCollision) {
          throw new Error(`Squash cutover target collides with ignored bytes: ${ignoredCollision}`);
        }
        let preservedCommit = await readPreservedCommit();
        if (!preservedCommit) {
          preservedCommit = await this.#runOwned([
            "-c", "user.name=Agent Hub", "-c", "user.email=agent-hub@local.invalid",
            "commit-tree", cutover.expectedPreservedTree, "-p", proof.previousResultCommit,
          ], { cwd: repoRoot, lease: ownedLease, input: `${preservedMessage}\n` });
          await this.#runOwned([
            "update-ref", preservedRef, preservedCommit, "0000000000000000000000000000000000000000",
          ], { cwd: repoRoot, lease: ownedLease });
        }
        const actualTree = await this.#runOwned(["rev-parse", `${proof.survivor.resultCommit}^{tree}`], { cwd: repoRoot, lease: ownedLease });
        if (actualTree !== cutover.reviewedSourceTree) throw new Error("Squash cutover imported result tree changed");
        const plan = await this.#squashCutoverMaterializationPlan(cutover, repoRoot, ownedLease);
        await this.#runOwned(["read-tree", cutover.expectedPreservedTree], { cwd: snapshot.root, lease: ownedLease });
        await this.#runOwned(["update-index", "--refresh"], { cwd: snapshot.root, lease: ownedLease });
        await this.#runOwned([
          "read-tree", "-m", "-u", cutover.expectedPreservedTree, plan.withoutAddedTree,
        ], { cwd: snapshot.root, lease: ownedLease });
        readback = await this.readSquashCutoverOwned(cutover, { projectRoot: repoRoot, lease: ownedLease });
      }
      if (readback.status === "materializing_additions") {
        if (!await readPreservedCommit()) throw new Error("Squash cutover preserved ref is missing");
        const actualTree = await this.#runOwned(["rev-parse", `${proof.survivor.resultCommit}^{tree}`], {
          cwd: repoRoot, lease: ownedLease,
        });
        if (actualTree !== cutover.reviewedSourceTree) throw new Error("Squash cutover imported result tree changed");
        const plan = await this.#squashCutoverMaterializationPlan(cutover, repoRoot, ownedLease);
        const snapshot = await this.#taskWorktreeSnapshotTree(proof.survivor.taskId, repoRoot, ownedLease);
        const temporaryRoot = path.join(this.taskWorktreesRoot, normalizedTaskId(proof.survivor.taskId), "scratch", randomUUID());
        const temporaryIndex = path.join(temporaryRoot, "index");
        const sourceRoot = path.join(temporaryRoot, "source");
        await mkdir(sourceRoot, { recursive: true });
        try {
          if (plan.additions.length) {
            const env = { GIT_INDEX_FILE: temporaryIndex };
            await this.#runOwned(["read-tree", cutover.reviewedSourceTree], {
              cwd: repoRoot, lease: ownedLease, env,
            });
            const prefix = `${sourceRoot.replaceAll("\\", "/")}/`;
            await this.#runOwned(["checkout-index", "-z", "--stdin", `--prefix=${prefix}`], {
              cwd: repoRoot,
              lease: ownedLease,
              env,
              input: `${plan.additions.map((entry) => entry.path).join("\0")}\0`,
            });
            for (const entry of plan.additions) {
              await this.#runOwned(["cat-file", "-e", `${cutover.reviewedSourceTree}:${entry.path}`], {
                cwd: snapshot.root, lease: ownedLease,
              });
              await materializePathWithoutOverwrite(sourceRoot, snapshot.root, entry.path);
              await this.#runOwned([
                "update-index", "--add", "--cacheinfo", entry.mode, entry.object, entry.path,
              ], { cwd: snapshot.root, lease: ownedLease });
            }
          }
        } finally {
          await rm(temporaryRoot, { recursive: true, force: true }).catch(() => {});
        }
        await this.#runOwned(["update-index", "--refresh"], { cwd: snapshot.root, lease: ownedLease });
        const stagedTree = await this.#runOwned(["write-tree"], { cwd: snapshot.root, lease: ownedLease });
        const unstaged = await this.#runOwned(["diff-files", "--name-only", "-z"], { cwd: snapshot.root, lease: ownedLease });
        if (stagedTree !== cutover.reviewedSourceTree || unstaged) {
          throw new Error(`Squash cutover could not materialize the exact reviewed survivor tree: staged ${stagedTree}, expected ${cutover.reviewedSourceTree}, unstaged ${unstaged || "<none>"}`);
        }
        const materialized = await this.#taskWorktreeSnapshotTree(proof.survivor.taskId, repoRoot, ownedLease);
        if (materialized.headCommit !== proof.previousResultCommit
            || materialized.tree !== cutover.reviewedSourceTree) {
          throw new Error("Squash cutover survivor changed during safe materialization");
        }
        readback = await this.readSquashCutoverOwned(cutover, { projectRoot: repoRoot, lease: ownedLease });
      }
      if (readback.status === "staged_before_ref") {
        const survivorRef = `refs/heads/${proof.survivor.branch}`;
        await this.#runOwned([
          "update-ref", survivorRef,
          proof.survivor.resultCommit, proof.previousResultCommit,
        ], { cwd: repoRoot, lease: ownedLease });
        readback = await this.readSquashCutoverOwned(cutover, { projectRoot: repoRoot, lease: ownedLease });
      }
      if (readback.status === "not_applied") {
        const applied = await this.applySquashTransferOwned({
          source, survivor, projectRoot: repoRoot,
          baselineResultCommit: proof.baselineResultCommit,
          newResultCommit: proof.survivor.resultCommit,
          devAfterTree: proof.devAfterTree,
          authority: proof.authority,
          expectedTransferHash: proof.transferHash,
          lease: ownedLease,
        });
        return { cutover, squashTransfer: applied };
      }
      if (readback.status === "pending_materialization") {
        const applied = await this.materializeSquashTransferOwned(readback.proof, { projectRoot: repoRoot, lease: ownedLease });
        return { cutover, squashTransfer: applied };
      }
      if (readback.status === "applied") return { cutover, squashTransfer: readback.proof };
      throw new Error(`Squash cutover Git outcome is unknown: ${readback.reason ?? readback.status}`);
    });
  }

  async previewSquashTransferOwned(params = {}) {
    await requiredGuardLease(params.lease).assertOwned();
    const repoRoot = await repositoryRoot(params.projectRoot);
    return this.#withClearDevLock(repoRoot, params.lease, (lease) => (
      this.#squashTransferPreview({ ...params, projectRoot: repoRoot, lease })
    ));
  }

  async readSquashTransferOwned(proofValue, { projectRoot, lease } = {}) {
    const proof = normalizedTaskSquashTransfer(proofValue);
    const repoRoot = await repositoryRoot(projectRoot);
    return this.#withClearDevLock(repoRoot, lease, async (ownedLease) => {
      await this.#verifySquashNormalizationWitnesses(repoRoot, proof, ownedLease);
      const sourceBranch = await this.#runOwned([
        "rev-parse", "--verify", `refs/heads/${proof.source.branch}^{commit}`,
      ], { cwd: repoRoot, lease: ownedLease });
      const survivorBranch = await this.#runOwned([
        "rev-parse", "--verify", `refs/heads/${proof.survivor.branch}^{commit}`,
      ], { cwd: repoRoot, lease: ownedLease });
      const exactWorktree = async (taskId, expectedHead) => {
        const workspaces = await this.describe(taskId);
        const workspace = workspaces.find((item) => samePath(item.repositoryRoot, repoRoot));
        return Boolean(workspace && !workspace.dirty && workspace.headCommit === expectedHead);
      };
      if (sourceBranch !== proof.source.resultCommit
          || survivorBranch !== proof.survivor.resultCommit
          || !await exactWorktree(proof.source.taskId, proof.source.resultCommit)
          || !await exactWorktree(proof.survivor.taskId, proof.survivor.resultCommit)) {
        return { status: "unknown", proof, reason: "Task branch or clean worktree changed" };
      }
      const current = await this.#runOwned([
        "rev-parse", `refs/heads/${this.devBranch}^{commit}`,
      ], { cwd: repoRoot, lease: ownedLease });
      if (current === proof.devBeforeCommit) return { status: "not_applied", proof };
      const parents = String(await this.#runOwned([
        "show", "-s", "--format=%P", current,
      ], { cwd: repoRoot, lease: ownedLease })).split(" ").filter(Boolean);
      const tree = await this.#runOwned(["rev-parse", `${current}^{tree}`], { cwd: repoRoot, lease: ownedLease });
      if (parents.length === 2 && parents[0] === proof.devBeforeCommit
          && parents[1] === proof.survivor.resultCommit && tree === proof.devAfterTree) {
        const integratedProof = normalizedTaskSquashTransfer({ ...proof, integrationCommit: current });
        const devRoot = await worktreeForBranch(repoRoot, this.devBranch);
        if (!devRoot) return {
          status: "pending_materialization", proof: integratedProof,
          reason: "managed dev worktree is unavailable",
        };
        const head = await this.#runOwned(["rev-parse", "HEAD^{commit}"], {
          cwd: devRoot, lease: ownedLease,
        });
        const indexTree = await this.#runOwned(["write-tree"], { cwd: devRoot, lease: ownedLease });
        const status = await this.#runOwned([
          "status", "--porcelain=v1", "-z", "--untracked-files=all",
        ], { cwd: devRoot, lease: ownedLease });
        let deletedPathExists = false;
        for (const witness of proof.ownerWitnesses.filter((item) => item.afterDev == null)) {
          const exists = await stat(path.join(devRoot, witness.path)).then(
            () => true,
            (error) => {
              if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
              throw error;
            },
          );
          if (exists) {
            deletedPathExists = true;
            break;
          }
        }
        if (head !== current || indexTree !== proof.devAfterTree || status || deletedPathExists) return {
          status: "pending_materialization", proof: integratedProof,
          reason: "managed dev worktree or index does not exactly materialize the accepted integration",
        };
        return { status: "applied", proof: integratedProof };
      }
      return { status: "unknown", proof, currentDevCommit: current };
    });
  }

  async materializeSquashTransferOwned(proofValue, { projectRoot, lease } = {}) {
    await requiredGuardLease(lease).assertOwned();
    const proof = normalizedTaskSquashTransfer(proofValue);
    if (!proof.integrationCommit) throw new Error("Squash transfer materialization requires the exact integration commit");
    const repoRoot = await repositoryRoot(projectRoot);
    return this.#withClearDevLock(repoRoot, lease, async (ownedLease) => {
      const current = await this.#runOwned([
        "rev-parse", `refs/heads/${this.devBranch}^{commit}`,
      ], { cwd: repoRoot, lease: ownedLease });
      if (current !== proof.integrationCommit) {
        throw new Error("Squash transfer materialization ref changed");
      }
      const existing = await this.readSquashTransferOwned(proof, {
        projectRoot: repoRoot, lease: ownedLease,
      });
      if (existing.status === "applied") return existing.proof;
      if (existing.status !== "pending_materialization") {
        throw new Error(`Squash transfer materialization identity is unknown: ${existing.reason ?? existing.status}`);
      }
      const devRoot = await worktreeForBranch(repoRoot, this.devBranch);
      if (!devRoot) throw new Error("Squash transfer requires the managed dev worktree");
      const beforeTree = await this.#runOwned(["rev-parse", `${proof.devBeforeCommit}^{tree}`], {
        cwd: repoRoot, lease: ownedLease,
      });
      const indexTree = await this.#runOwned(["write-tree"], { cwd: devRoot, lease: ownedLease });
      const indexPathValue = await this.#runOwned(["rev-parse", "--git-path", "index"], {
        cwd: devRoot, lease: ownedLease,
      });
      const commonDirValue = await this.#runOwned(["rev-parse", "--git-common-dir"], {
        cwd: devRoot, lease: ownedLease,
      });
      if (indexTree === proof.devAfterTree) {
        throw new Error(`Squash transfer materialization remains incomplete: ${existing.reason}`);
      }
      if (indexTree !== beforeTree) {
        throw new Error("Squash transfer materialization found a changed managed dev index");
      }
      const shadowRoot = path.join(
        this.dataDir,
        "task-squash-materializations",
        proof.transferHash,
      );
      const shadowIndex = path.join(shadowRoot, "index");
      const shadowHead = path.join(shadowRoot, "HEAD");
      const indexPath = path.resolve(devRoot, indexPathValue);
      const commonDir = path.resolve(devRoot, commonDirValue);
      const originalIndex = await readFile(indexPath);
      const shadowEnv = {
        GIT_DIR: shadowRoot,
        GIT_COMMON_DIR: commonDir,
        GIT_WORK_TREE: devRoot,
        GIT_INDEX_FILE: shadowIndex,
      };
      const deletedPathExists = async () => {
        for (const witness of proof.ownerWitnesses.filter((item) => item.afterDev == null)) {
          const exists = await stat(path.join(devRoot, witness.path)).then(
            () => true,
            (error) => {
              if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
              throw error;
            },
          );
          if (exists) return true;
        }
        return false;
      };
      await rm(shadowRoot, { recursive: true, force: true });
      await mkdir(shadowRoot, { recursive: true });
      try {
        await writeFile(shadowHead, `${proof.devBeforeCommit}\n`, { flag: "wx" });
        await writeFile(shadowIndex, originalIndex, { flag: "wx" });
        await this.#runOwned(["read-tree", proof.integrationCommit], {
          cwd: devRoot, lease: ownedLease, env: shadowEnv,
        });
        await this.#runOwned([
          "status", "--porcelain=v1", "-z", "--untracked-files=no",
        ], { cwd: devRoot, lease: ownedLease, env: shadowEnv });
        const targetDiff = await this.#runOwned(["diff-files", "--name-only", "-z"], {
          cwd: devRoot, lease: ownedLease, env: shadowEnv,
        });
        const alreadyMaterialized = !targetDiff && !await deletedPathExists();
        if (!alreadyMaterialized) {
          await writeFile(shadowHead, `${proof.devBeforeCommit}\n`);
          await writeFile(shadowIndex, originalIndex);
          await this.#runOwned([
            "checkout", "--detach", "--no-overwrite-ignore", proof.integrationCommit,
          ], { cwd: devRoot, lease: ownedLease, env: shadowEnv });
        }
        await this.#runOwned([
          "read-tree", "-i", "-m", proof.devBeforeCommit, proof.integrationCommit,
        ], { cwd: devRoot, lease: ownedLease });
      } finally {
        await rm(shadowRoot, { recursive: true, force: true }).catch(() => {});
      }
      const readback = await this.readSquashTransferOwned(proof, { projectRoot: repoRoot, lease: ownedLease });
      if (readback.status !== "applied") {
        throw new Error(`Squash transfer materialization remains incomplete: ${readback.reason ?? readback.status}`);
      }
      return readback.proof;
    });
  }

  async applySquashTransferOwned(params = {}) {
    await requiredGuardLease(params.lease).assertOwned();
    const repoRoot = await repositoryRoot(params.projectRoot);
    return this.#withClearDevLock(repoRoot, params.lease, async (lease) => {
      const proof = await this.#squashTransferPreview({ ...params, projectRoot: repoRoot, lease });
      if (params.expectedTransferHash && proof.transferHash !== params.expectedTransferHash) {
        throw new Error("Squash transfer changed after confirmation");
      }
      const integrationCommit = await this.#runOwned([
        "-c", "user.name=Agent Hub", "-c", "user.email=agent-hub@local.invalid",
        "commit-tree", proof.devAfterTree, "-p", proof.devBeforeCommit,
        "-p", proof.survivor.resultCommit,
      ], {
        cwd: repoRoot,
        lease,
        input: `merge(agent-hub): exact squash transfer ${proof.transferHash}\n`,
      });
      await this.#runOwned([
        "update-ref", `refs/heads/${this.devBranch}`, integrationCommit, proof.devBeforeCommit,
      ], { cwd: repoRoot, lease });
      const integratedProof = normalizedTaskSquashTransfer({ ...proof, integrationCommit });
      await this.materializeSquashTransferOwned(integratedProof, { projectRoot: repoRoot, lease });
      const readback = await this.readSquashTransferOwned(integratedProof, { projectRoot: repoRoot, lease });
      if (readback.status !== "applied" || readback.proof.integrationCommit !== integrationCommit) {
        throw new Error("Squash transfer Git readback did not match the exact accepted effect");
      }
      return readback.proof;
    });
  }

  async releaseIntegrationEvidence({ projectRoot, tasks = [], lease = null, forwardPreparation = false,
    synchronizeAcceptedMain = false, committedDev = false, acceptedReferenceOnly = false,
    confirmedAwaitPrefix = false } = {}) {
    return measureTaskOperation("release:integration-evidence", async () => {
    let dev;
    if (committedDev) {
      lease = { ...requiredGuardLease(lease), guardScope: "task" };
      const root = await repositoryRoot(projectRoot);
      const headCommit = await this.#runOwned(["rev-parse", "--verify", `refs/heads/${this.devBranch}^{commit}`], {
        cwd: root, lease,
      });
      const mainCommit = confirmedAwaitPrefix ? null : await localMainCommit(root);
      if (mainCommit && await gitMaybe(["merge-base", "--is-ancestor", mainCommit, headCommit], { cwd: root }) === null) {
        throw new Error("Committed dev does not contain accepted local main");
      }
      dev = { repositoryRoot: root, projectRoot: root, branch: this.devBranch,
        mainCommit, headCommit, acceptedMainIntegrated: true };
    } else {
      dev = forwardPreparation ? await this.inspectForwardPreparationDevOwned(projectRoot, { lease })
        : await this.prepareDev(projectRoot, { lease, synchronizeAcceptedMain });
    }
    const firstParentHistory = tasks.every(task => task.integrateReceipt && !task.squashTransfer) ? [] : String(await runGit([
      "log", "--first-parent", "--reverse", "--format=%H%x00%P", dev.headCommit,
    ], { cwd: dev.projectRoot })).split(/\r?\n/u).filter(Boolean).map((line, order) => {
      const [commit, parentsText = ""] = line.split("\0");
      return { commit, parents: parentsText.split(" ").filter(Boolean), order };
    });
    const resolvedTasks = [];
    const receiptTasks = [];
    for (const task of tasks) {
      const taskRevision = Number(task.taskRevision);
      if (!Number.isInteger(taskRevision) || taskRevision < 1) {
        throw new Error(`Task ${task.taskId} requires an exact positive revision for release integration evidence`);
      }
      if (task.integrateReceipt && !task.squashTransfer) {
        const receipt = task.integrateReceipt;
        const git = (args, options = {}) => this.#runOwned(args, { ...options, cwd: dev.repositoryRoot, lease });
        if (!samePath(receipt.projectRoot, dev.repositoryRoot) || receipt.resultCommit !== task.resultCommit) {
          throw new Error("Committed Integrate receipt does not match the release result");
        }
        await git(["merge-base", "--is-ancestor", receipt.devCommit, dev.headCommit]);
        const parents = String(await git(["show", "-s", "--format=%P", receipt.devCommit])).split(" ").filter(Boolean);
        const exactMerge = parents.length === 2 && parents[1] === task.resultCommit;
        const proof = selectedCompositionFields(task);
        if (!exactMerge) {
          if (!receipt.alreadyIntegrated && !proof.selectedCompositionRequired) {
            throw new Error("Committed Integrate receipt has no exact result parent");
          }
          await git(["merge-base", "--is-ancestor", task.resultCommit, receipt.devCommit]);
        }
        if (proof.selectedCompositionRequired) {
          const selected = proof.selectedComposition?.kind === "native-task-integration-v1"
            ? await this.#nativeSelectedCompositionForResult(proof.selectedComposition, lease)
            : await this.#selectedCompositionForResult({ taskId: task.taskId, repositoryRoot: dev.repositoryRoot,
              resultCommit: task.resultCommit, devHeadCommit: dev.headCommit });
          if (!selected || selectedCompositionIdentity({ ...task, selectedComposition: selected })
              !== selectedCompositionIdentity({ ...task, ...proof })) {
            throw selectedCompositionRequiredError("selected Test filesystem proof missing or differs from durable outcome");
          }
        }
        const history = firstParentHistory.find(step => step.commit === receipt.devCommit);
        receiptTasks.push({ taskId: String(task.taskId), taskRevision,
          baseCommit: receipt.baseCommit, resultCommit: task.resultCommit, ...proof,
          integrations: exactMerge ? [{ commit: receipt.devCommit, parent: parents[0],
            order: history?.order ?? receipt.order }] : [] });
        continue;
      }
      const evidence = await this.releaseEvidence({ ...task, acceptedReferenceOnly });
      const authoritative = selectedCompositionFields(task);
      const selectedComposition = authoritative.selectedComposition?.kind === "native-task-integration-v1"
        ? await this.#nativeSelectedCompositionForResult(authoritative.selectedComposition, lease)
        : await this.#selectedCompositionForResult({
        taskId: task.taskId, repositoryRoot: evidence.projectRoot,
        resultCommit: evidence.resultCommit, devHeadCommit: dev.headCommit,
      });
      if (authoritative.selectedCompositionRequired && (!selectedComposition
          || selectedCompositionIdentity({ ...task, selectedComposition })
            !== selectedCompositionIdentity({ ...task, ...authoritative }))) {
        throw selectedCompositionRequiredError("selected Integrate filesystem proof missing or differs from durable outcome");
      }
      const squashTransfer = task.squashTransfer
        ? normalizedTaskSquashTransfer(task.squashTransfer)
        : null;
      if (squashTransfer && (
        squashTransfer.survivor.taskId !== String(task.taskId)
        || squashTransfer.survivor.releaseRevision + 1 !== Number(task.resultReleaseRevision)
        || !samePath(squashTransfer.projectRoot, evidence.projectRoot)
      )) throw new Error(`Task ${task.taskId} squash transfer does not match its frozen result`);
      const lineage = new Set(String(await runGit([
        "rev-list", "--first-parent", evidence.resultCommit, `^${evidence.baseCommit}`,
      ], { cwd: dev.projectRoot })).split(/\r?\n/u).filter(Boolean));
      if (squashTransfer && !lineage.has(squashTransfer.survivor.resultCommit)) {
        throw new Error(`Task ${task.taskId} squash transfer does not match its frozen result lineage`);
      }
      const integrations = firstParentHistory.filter((entry) => (
        entry.parents.slice(1).some((parent) => lineage.has(parent))
      )).map((entry) => ({
        commit: entry.commit,
        parent: entry.parents[0],
        order: entry.order,
      }));
      if (squashTransfer) {
        const exactIntegration = firstParentHistory.find((entry) => (
          entry.commit === squashTransfer.integrationCommit
        ));
        const exactTree = exactIntegration
          ? await runGit(["rev-parse", `${exactIntegration.commit}^{tree}`], { cwd: dev.projectRoot })
          : null;
        if (!exactIntegration || exactIntegration.parents.length !== 2
            || exactIntegration.parents[0] !== squashTransfer.devBeforeCommit
            || exactIntegration.parents[1] !== squashTransfer.survivor.resultCommit
            || exactTree !== squashTransfer.devAfterTree
            || !integrations.some((entry) => entry.commit === exactIntegration.commit)) {
          throw new Error(`Task ${task.taskId} squash transfer has no exact dev integration readback`);
        }
      }
      const resultIntegrated = await gitMaybe([
        "merge-base", "--is-ancestor", evidence.resultCommit, dev.headCommit,
      ], { cwd: dev.projectRoot }) !== null;
      if (!resultIntegrated) {
        throw new Error(`Task result commit ${evidence.resultCommit} is not integrated into dev ${dev.headCommit}`);
      }
      if (!integrations.length) {
        const mainCommit = await localMainCommit(evidence.projectRoot);
        const includedInMain = await gitMaybe([
          "merge-base", "--is-ancestor", evidence.resultCommit, mainCommit,
        ], { cwd: dev.projectRoot }) !== null;
        if (!includedInMain) {
          throw new Error(`Task ${task.taskId} has no exact first-parent integration in dev`);
        }
      }
      resolvedTasks.push({
        taskId: String(task.taskId),
        taskRevision,
        baseCommit: evidence.baseCommit,
        resultCommit: evidence.resultCommit,
        ...selectedCompositionFields({ taskId: String(task.taskId), resultCommit: evidence.resultCommit,
          ...(selectedComposition ? { selectedComposition } : authoritative) }),
        integrations,
        lineage,
        ...(squashTransfer ? {
          resultReleaseRevision: Number(task.resultReleaseRevision),
          squashTransfer,
        } : {}),
      });
    }
    const integrationClaims = new Map();
    for (const task of resolvedTasks) {
      for (const integration of task.integrations) {
        const claims = integrationClaims.get(integration.commit) ?? [];
        claims.push(task);
        integrationClaims.set(integration.commit, claims);
      }
    }
    const integrationParents = new Map(firstParentHistory.map((entry) => [entry.commit, entry.parents]));
    const integrationOwners = new Map();
    const sharedHistory = [];
    for (const [integrationCommit, claims] of integrationClaims) {
      if (claims.length === 1) {
        integrationOwners.set(integrationCommit, claims[0].taskId);
        continue;
      }
      const nestedOwners = claims.filter((candidate) => claims.every((claimant) => (
        claimant.taskId === candidate.taskId || claimant.lineage.has(candidate.resultCommit)
      )));
      if (nestedOwners.length !== 1) {
        sharedHistory.push([integrationCommit, claims]);
        continue;
      }
      integrationOwners.set(integrationCommit, nestedOwners[0].taskId);
    }
    const ownsCurrentResult = (task) => task.integrations.some((integration) => (
      integrationOwners.get(integration.commit) === task.taskId
      && integrationParents.get(integration.commit).slice(1).includes(task.resultCommit)
    ));
    for (const [integrationCommit, claims] of sharedHistory) {
      // A common historical prefix is not another integration of each current
      // Task. Leave it unassigned only after every claimant independently proves
      // its own exact current result in an unambiguous dev integration. Ancestry,
      // equal trees and foreign wrapper integrations cannot supply that proof.
      if (!claims.every(ownsCurrentResult)) {
        throw new Error(`dev integration ${integrationCommit} is ambiguously owned by Tasks ${claims
          .map((claim) => claim.taskId).join(" and ")}`);
      }
    }
    for (const task of resolvedTasks) {
      // Dev ancestry alone can come from another Task's nested merge while this
      // Task's effective integrations still carry only an earlier result.
      const owned = task.integrations.filter((integration) => (
        integrationOwners.get(integration.commit) === task.taskId
      ));
      if (!task.integrations.length) continue; // Already proved contained in local main above.
      const carriedResults = new Set(owned.flatMap((integration) => (
        integrationParents.get(integration.commit).slice(1).filter((parent) => task.lineage.has(parent))
      )));
      if (!carriedResults.has(task.resultCommit)) {
        const error = new Error(`Task ${task.taskId} latest result ${task.resultCommit} is not covered by its owned dev integrations; submit the exact result for Integrate before release acceptance`);
        error.code = "TASK_RELEASE_RESULT_NOT_COVERED";
        throw error;
      }
    }
    return {
      ...dev,
      ...(confirmedAwaitPrefix ? { verifyCommittedDev: async () => {
        const git = args => this.#runOwned(["--no-replace-objects", ...args], { cwd: dev.repositoryRoot, lease });
        const head = await git(["rev-parse", "--verify", "refs/heads/" + this.devBranch + "^{commit}"]);
        if (head !== dev.headCommit) {
          for (const { integrateReceipt } of tasks) {
            await git(["merge-base", "--is-ancestor", integrateReceipt.devCommit, head]);
          }
        }
      } } : {}),
      tasks: [...receiptTasks, ...resolvedTasks.map(({ lineage, ...task }) => ({
        ...task,
        integrations: task.integrations.filter((integration) => (
          integrationOwners.get(integration.commit) === task.taskId
        )),
      }))].sort((left, right) => (
        (left.integrations[0]?.order ?? Number.MAX_SAFE_INTEGER)
        - (right.integrations[0]?.order ?? Number.MAX_SAFE_INTEGER)
        || left.taskId.localeCompare(right.taskId)
      )),
    };
    });
  }

  async adoptLegacyResult(params = {}) {
    return this.withTaskLock(params.taskId, (lease) => this.#adoptLegacyResultOwned({ ...params, lease }));
  }

  async #adoptLegacyResultOwned({
    taskId, taskNumber = null, projectRoot, reportedResultCommit, mainResultCommit, lease = null,
  } = {}) {
    const id = normalizedTaskId(taskId);
    await requiredGuardLease(lease).assertOwned();
    await this.#assertNoProcessTreeGuard(id);
    const repoRoot = await repositoryRoot(projectRoot);
    return this.#withClearDevLock(repoRoot, lease, async (ownedLease) => {
    const reportedResultId = exactCommitId(reportedResultCommit, "reported result commit");
    const mainResultId = exactCommitId(mainResultCommit, "main result commit");
    const reportedCommit = await runGit([
      "rev-parse", "--verify", `${reportedResultId}^{commit}`,
    ], { cwd: repoRoot });
    const adoptedCommit = await runGit([
      "rev-parse", "--verify", `${mainResultId}^{commit}`,
    ], { cwd: repoRoot });
    const mainCommit = await localMainCommit(repoRoot);
    await runGit(["merge-base", "--is-ancestor", adoptedCommit, mainCommit], { cwd: repoRoot });
    const reportedParent = await singleParentCommit(repoRoot, reportedCommit);
    const adoptedParent = await singleParentCommit(repoRoot, adoptedCommit);
    const [reportedEvidence, adoptedEvidence] = await Promise.all([
      commitPatchEvidence(repoRoot, reportedParent, reportedCommit),
      commitPatchEvidence(repoRoot, adoptedParent, adoptedCommit),
    ]);
    if (
      reportedEvidence.patchId !== adoptedEvidence.patchId
      || reportedEvidence.nameStatus !== adoptedEvidence.nameStatus
    ) throw new Error("Legacy result does not match the selected main commit");

    const repoKey = taskRepositoryKey(repoRoot);
    const branch = taskBranchName(id, repoRoot, taskNumber);
    const branchRef = `refs/heads/${branch}`;
    const baseRef = this.#custodyBaseRef(id, repoKey);
    const adoptionRef = taskLegacyAdoptionRef(id, repoKey);
    const existingBranch = await gitMaybe(["rev-parse", "--verify", `${branchRef}^{commit}`], { cwd: repoRoot });
    const existingBase = await gitMaybe(["rev-parse", "--verify", `${baseRef}^{commit}`], { cwd: repoRoot });
    const existingAdoption = await gitMaybe(["rev-parse", "--verify", `${adoptionRef}^{commit}`], { cwd: repoRoot });
    const pristinePreparedBranch = existingBranch === mainCommit && existingBase === mainCommit;
    if (existingBranch && existingBranch !== adoptedCommit && !pristinePreparedBranch) {
      throw new Error(`Task branch ${branch} already points to another commit`);
    }
    if (existingBase && existingBase !== adoptedParent && !pristinePreparedBranch) {
      throw new Error(`Task base ref for ${id} already points to another commit`);
    }
    if (existingAdoption && existingAdoption !== adoptedCommit) {
      throw new Error(`Legacy adoption ref for ${id} already points to another commit`);
    }
    const updates = [];
    const zeroCommit = "0".repeat(40);
    let branchRealignedInWorktree = false;
    if (pristinePreparedBranch && existingBranch !== adoptedCommit) {
      const taskWorktree = await worktreeForBranch(repoRoot, branch);
      if (taskWorktree) {
        if (!pathInside(path.join(this.taskWorktreesRoot, id), taskWorktree)) {
          throw new Error(`Task branch ${branch} is checked out outside its managed worktree`);
        }
        const dirty = await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
          cwd: taskWorktree,
        });
        if (dirty) throw new Error(`Task branch ${branch} has uncommitted changes`);
        await this.#runOwned(["reset", "--hard", adoptedCommit], {
          cwd: taskWorktree, timeoutMs: 120_000, lease: ownedLease,
        });
        branchRealignedInWorktree = true;
      }
    }
    if (!branchRealignedInWorktree && existingBranch !== adoptedCommit) {
      updates.push(`update ${branchRef} ${adoptedCommit} ${existingBranch || zeroCommit}`);
    }
    if (existingBase !== adoptedParent) {
      updates.push(`update ${baseRef} ${adoptedParent} ${existingBase || zeroCommit}`);
    }
    if (!existingAdoption) updates.push(`update ${adoptionRef} ${adoptedCommit} ${zeroCommit}`);
    if (updates.length) {
      await this.#runOwned(["update-ref", "--stdin"], {
        cwd: repoRoot,
        input: `start\n${updates.join("\n")}\nprepare\ncommit\n`,
        lease: ownedLease,
      });
    }
    await ownedLease.assertOwned();
    return {
      taskId: id,
      projectRoot: repoRoot,
      branch,
      baseCommit: adoptedParent,
      reportedResultCommit: reportedCommit,
      resultCommit: adoptedCommit,
      mainCommit,
      patchId: adoptedEvidence.patchId,
      changedFiles: changedFilesFromNameStatus(adoptedEvidence.nameStatus, repoRoot),
    };
    });
  }

  async verifyReleaseResultsInDev({ projectRoot, resultCommits = [] } = {}) {
    const dev = await this.prepareDev(projectRoot);
    const commits = [...new Set(resultCommits.map((value) => String(value ?? "").trim()).filter(Boolean))].sort();
    if (!commits.length) throw new Error("release preflight requires Task result commits");
    const verified = [];
    for (const resultCommit of commits) {
      const acceptedCommit = await runGit(["rev-parse", "--verify", `${resultCommit}^{commit}`], {
        cwd: dev.projectRoot,
      });
      const integrated = await gitMaybe(["merge-base", "--is-ancestor", acceptedCommit, dev.headCommit], {
        cwd: dev.projectRoot,
      }) !== null;
      if (!integrated) {
        throw new Error(`Task result commit ${acceptedCommit} is not integrated into dev ${dev.headCommit}`);
      }
      verified.push(acceptedCommit);
    }
    return { ...dev, resultCommits: verified };
  }

  async assertExplicitUpstreamAdoption({
    projectRoot, acceptedLocalMainCommit, approvedUpstreamCommit, frozenTasks = [],
  } = {}) {
    const repoRoot = await repositoryRoot(projectRoot);
    const localMain = await localMainCommit(repoRoot);
    const acceptedLocal = exactCommitId(acceptedLocalMainCommit, "accepted local main");
    const approvedUpstream = exactCommitId(approvedUpstreamCommit, "approved upstream main");
    if (localMain !== acceptedLocal) {
      throw new Error(`accepted local main changed from ${acceptedLocal} to ${localMain}`);
    }
    if (approvedUpstream === localMain) {
      return { projectRoot: repoRoot, localMain, approvedUpstream, adoptedByResultCommit: null };
    }
    await runGit(["rev-parse", "--verify", `${approvedUpstream}^{commit}`], { cwd: repoRoot });
    await runGit(["merge-base", "--is-ancestor", localMain, approvedUpstream], { cwd: repoRoot });
    const dev = await this.prepareDev(repoRoot);
    const adoptedInDev = await gitMaybe([
      "merge-base", "--is-ancestor", approvedUpstream, dev.headCommit,
    ], { cwd: dev.projectRoot }) !== null;
    const adoptedResults = [];
    for (const task of frozenTasks) {
      const exactResult = await runGit([
        "rev-parse", "--verify", `${exactCommitId(task?.resultCommit, "Task result commit")}^{commit}`,
      ], { cwd: repoRoot });
      try {
        const receipt = await this.withTaskLock(task.taskId, async (lease) => (
          this.#withClearDevLock(repoRoot, lease, async (ownedLease) => this.#requireExplicitUpstreamAdoption({
            taskId: task.taskId,
            taskNumber: task.taskNumber,
            repoRoot,
            branch: task.branch,
            baseCommit: await this.#runOwned([
              "rev-parse", "--verify", `${this.#custodyBaseRef(task.taskId, taskRepositoryKey(repoRoot))}^{commit}`,
            ], { cwd: repoRoot, lease: ownedLease }),
            snapshotCommit: exactResult,
            localMain,
            adoptedCommit: approvedUpstream,
            lease: ownedLease,
          }))
        ));
        adoptedResults.push({ resultCommit: exactResult, receipt });
      } catch {}
    }
    if (!adoptedInDev || adoptedResults.length === 0) {
      throw new Error(
        `approved upstream ${approvedUpstream} requires explicit adoption by a selected Task result and managed dev`,
      );
    }
    return {
      projectRoot: repoRoot,
      localMain,
      approvedUpstream,
      adoptedByResultCommit: adoptedResults.sort((left, right) => (
        left.resultCommit.localeCompare(right.resultCommit)
      ))[0].resultCommit,
      adoptionReceipt: adoptedResults[0].receipt,
      devHeadCommit: dev.headCommit,
    };
  }

  async describe(taskId, { omitWorktrees = [] } = {}) {
    const id = normalizedTaskId(taskId);
    const custody = this.#claimNamespace(id);
    if (custody) {
      const root = custody.namespace.root;
      const status = await runGit(["status", "--porcelain=v1", "--untracked-files=all"], { cwd: root });
      const entries = status.split(/\r?\n/u).filter(Boolean);
      return [{ ...custody.namespace.workspace, repositoryKey: custody.namespace.repositoryKey,
        projectRoot: root, headCommit: await runGit(["rev-parse", "HEAD^{commit}"], { cwd: root }),
        dirty: entries.length > 0, changedPaths: entries.map(line => line.slice(3)),
        untrackedPaths: entries.filter(line => line.startsWith("?? ")).map(line => line.slice(3)) }];
    }
    const root = path.join(this.taskWorktreesRoot, id);
    const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
      if (error?.code === "ENOENT") return [];
      throw error;
    });
    const workspaces = [];
    for (const entry of entries.filter(item => item.isDirectory() && /^[a-f0-9]{12}$/u.test(item.name))) {
      const projectRoot = path.join(root, entry.name);
      if (omitWorktrees.some(item => samePath(item.projectRoot, projectRoot))) continue;
      const branch = await gitMaybe(["branch", "--show-current"], { cwd: projectRoot });
      if (!branch) continue;
      const status = await runGit(["status", "--porcelain=v1", "--untracked-files=all"], { cwd: projectRoot });
      const entries = status.split(/\r?\n/u).filter(Boolean);
      const repoRoot = await repositoryRoot(projectRoot);
      workspaces.push({
        taskId: id,
        repositoryKey: entry.name,
        projectRoot,
        repositoryRoot: repoRoot,
        branch,
        headCommit: await runGit(["rev-parse", "HEAD^{commit}"], { cwd: projectRoot }),
        dirty: entries.length > 0,
        changedPaths: entries.map((line) => line.slice(3)),
        untrackedPaths: entries.filter((line) => line.startsWith("?? ")).map((line) => line.slice(3)),
      });
    }
    return workspaces;
  }

  async reviewDiff({ taskId, taskNumber } = {}) {
    const workspaces = await this.describe(taskId);
    if (!workspaces.length) throw new Error("Рабочая папка Task недоступна");
    const repositories = [];
    let remainingBytes = 64 * 1024;
    for (const workspace of workspaces) {
      const root = await this.managedRepositoryRoot(workspace.projectRoot, { taskId, taskNumber });
      if (!root) throw new Error("Рабочая папка больше не принадлежит этой Task");
      const baseCommit = await runGit(["rev-parse", "--verify",
        `${this.#custodyBaseRef(taskId, taskRepositoryKey(root))}^{commit}`], { cwd: workspace.projectRoot });
      if (remainingBytes <= 0) return { repositories, truncated: true };
      const diff = await taskWorkingTreeDiff(workspace.projectRoot, baseCommit, { maxOutputBytes: remainingBytes });
      const head = await runGit(["rev-parse", "HEAD^{commit}"], { cwd: workspace.projectRoot });
      if (head !== workspace.headCommit) throw new Error("Task изменилась во время чтения; откройте diff ещё раз");
      repositories.push({ projectRoot: workspace.projectRoot, branch: workspace.branch, baseCommit, ...diff });
      remainingBytes -= Buffer.byteLength(diff.text, "utf8");
      if (diff.truncated) return { repositories, truncated: true };
    }
    return { repositories, truncated: false };
  }

  async withAbsorptionEvidenceOwned({ source, target, lease, nativeAbsorption = null } = {}, operation) {
    await requiredGuardLease(lease).assertOwned();
    const workspaces = await this.describe(source.id);
    if (!workspaces.length) throw new Error("Combined closure requires the source Task worktree");
    if (workspaces.some((workspace) => workspace.dirty)) throw new Error("Save the source Task changes before closing it");
    for (const reference of source.gitReferences ?? []) {
      if (!workspaces.some((workspace) => samePath(workspace.repositoryRoot, reference.projectRoot))) {
        throw new Error("Source Task result has no managed worktree");
      }
    }
    const evidence = [];
    const visit = async (index, ownedLease) => {
      if (index === workspaces.length) return operation({ taskId: target.id, repositories: evidence }, ownedLease);
      const workspace = workspaces[index];
      const repoRoot = workspace.repositoryRoot;
      return this.#withDevLock(repoRoot, ownedLease, async (devLease) => {
        await this.#assertNoProcessTreeGuard(source.id);
        await this.#assertNoProcessTreeGuard(target.id);
        await this.#assertRepositoryProcessTreeClear(repoRoot);
        if (await access(this.#withdrawalFile(repoRoot)).then(() => true, () => false)) {
          throw new Error("Repository has a pending Task withdrawal");
        }
        if (!await this.managedRepositoryRoot(workspace.projectRoot, { taskId: source.id, taskNumber: source.taskNumber })) {
          throw new Error("Source Task worktree ownership changed");
        }
        const references = (target.gitReferences ?? []).filter((ref) => samePath(ref.projectRoot, repoRoot));
        if (references.length !== 1) throw new Error("Surviving Task requires one exact Integrate result per repository");
        const reference = references[0];
        const targetHead = await runGit(["rev-parse", `refs/heads/${reference.branch}^{commit}`], { cwd: repoRoot });
        if (targetHead !== reference.resultCommit) throw new Error("Surviving Task changed after Integrate");
        const targetWorkspaces = await this.describe(target.id);
        const targetWorkspace = targetWorkspaces.find((item) => samePath(item.repositoryRoot, repoRoot));
        if (!targetWorkspace || targetWorkspace.dirty || targetWorkspace.headCommit !== targetHead) {
          throw new Error("Surviving Task must have a clean tested worktree");
        }
        const sourceHead = await runGit(["rev-parse", "HEAD^{commit}"], { cwd: workspace.projectRoot });
        if (sourceHead !== workspace.headCommit) throw new Error("Source Task changed during combined closure");
        let priorNativeSource = null;
        let selectedSourceCommit = sourceHead;
        if (nativeAbsorption) {
          const proof = selectedCompositionFields({ taskId: target.id, resultCommit: targetHead,
            selectedComposition: nativeAbsorption }).selectedComposition;
          if (proof.kind !== "native-task-integration-v1" || proof.taskId !== target.id
              || proof.taskCommit !== targetHead || !samePath(proof.repositoryRoot, repoRoot)) {
            throw selectedCompositionRequiredError("combined native absorption result changed");
          }
          await this.#nativeSelectedCompositionForResult(proof, devLease);
          const input = nativeAbsorptionInputs(proof).find(binding => (
            selectedAbsorptionHandoff({ requestId: binding.requestId, text: binding.text }).declaration.sourceTaskId === source.id
          ));
          if (!input || selectedAbsorptionHandoff({ requestId: input.requestId, text: input.text })
            .declaration.sourceTaskRevision !== source.revision) {
            throw selectedCompositionRequiredError("combined native absorbed source changed");
          }
          const selection = await this.#assertSelectedAbsorptionGit(input, repoRoot, devLease);
          if (selection.head !== sourceHead) throw selectedCompositionRequiredError("combined native source HEAD changed");
          selectedSourceCommit = selection.sourceCommit;
          const prior = input.priorResults?.find(result => result.taskId === source.id);
          const sourceRefs = (source.gitReferences ?? []).filter(ref => samePath(ref.projectRoot, repoRoot));
          if (sourceRefs.length ? sourceRefs.length !== 1 || !prior || sourceRefs[0].resultCommit !== prior.resultCommit
            : Boolean(prior)) throw selectedCompositionRequiredError("combined native prior source result changed");
          priorNativeSource = prior ? { ...prior, devCommit: proof.devCommit } : null;
        }
        const results = [...new Set([selectedSourceCommit, ...(source.gitReferences ?? [])
          .filter((ref) => samePath(ref.projectRoot, repoRoot)).map((ref) => ref.resultCommit)])];
        let squashTransfer = null;
        try {
          const candidate = target.squashTransfer
            ? normalizedTaskSquashTransfer(target.squashTransfer)
            : null;
          if (candidate
              && candidate.source.taskId === source.id
              && candidate.survivor.taskId === target.id
              && candidate.survivor.resultCommit === targetHead
              && candidate.source.resultCommit === sourceHead
              && candidate.transferHash === source.squashAbsorbedBy?.transferHash
              && samePath(candidate.projectRoot, repoRoot)) squashTransfer = candidate;
        } catch { squashTransfer = null; }
        if (!squashTransfer) {
          for (const result of results) {
            if (await gitMaybe(["merge-base", "--is-ancestor", result, targetHead], { cwd: repoRoot }) === null) {
              throw new Error("Surviving Task does not contain all source Task commits");
            }
          }
        }
        const main = await localMainCommit(repoRoot);
        const dev = await runGit(["rev-parse", `refs/heads/${this.devBranch}^{commit}`], { cwd: repoRoot });
        if (squashTransfer) {
          const integration = squashTransfer.integrationCommit;
          const parents = String(await runGit(["show", "-s", "--format=%P", integration], { cwd: repoRoot }))
            .split(" ").filter(Boolean);
          const tree = await runGit(["rev-parse", `${integration}^{tree}`], { cwd: repoRoot });
          if (parents.length !== 2 || parents[0] !== squashTransfer.devBeforeCommit
              || parents[1] !== targetHead || tree !== squashTransfer.devAfterTree
              || await gitMaybe(["merge-base", "--is-ancestor", integration, dev], { cwd: repoRoot }) === null) {
            throw new Error("Surviving Task squash transfer is not the exact current dev ownership proof");
          }
        } else if (await gitMaybe(["merge-base", "--is-ancestor", targetHead, dev], { cwd: repoRoot }) === null) {
          throw new Error("Surviving Task result is not integrated into dev");
        }
        const sourceBase = await runGit(["rev-parse", `${this.#custodyBaseRef(source.id, workspace.repositoryKey)}^{commit}`], { cwd: repoRoot });
        const targetBase = await runGit(["rev-parse", `${this.#custodyBaseRef(target.id, workspace.repositoryKey)}^{commit}`], { cwd: repoRoot });
        const lineage = new Set(String(await runGit([
          "rev-list", "--first-parent", "--max-count=4097", sourceHead, `^${sourceBase}`, `^${main}`,
        ], { cwd: repoRoot })).split(/\r?\n/u).filter(Boolean));
        const targetLineage = new Set(String(await runGit([
          "rev-list", "--first-parent", "--max-count=4097", targetHead, `^${targetBase}`, `^${main}`,
        ], { cwd: repoRoot })).split(/\r?\n/u).filter(Boolean));
        if (targetLineage.size > 4096) throw new Error("Surviving Task lineage exceeds the bounded proof");
        if (lineage.size > 4096) throw new Error("Source Task lineage exceeds the bounded proof");
        const history = String(await runGit([
          "log", "--first-parent", "--format=%H %P", "--max-count=4097", dev, `^${main}`,
        ], { cwd: repoRoot })).split(/\r?\n/u).filter(Boolean);
        if (history.length > 4096) throw new Error("dev history exceeds the bounded proof");
        if (!squashTransfer) {
          for (const entry of history) {
            const [commit, , ...parents] = entry.split(" ");
            for (const parent of parents.filter(parent => lineage.has(parent) && !targetLineage.has(parent))) {
              if (!priorNativeSource
                  || await gitMaybe(["merge-base", "--is-ancestor", parent, priorNativeSource.resultCommit], { cwd: repoRoot }) === null
                  || await gitMaybe(["merge-base", "--is-ancestor", commit, priorNativeSource.devCommit], { cwd: repoRoot }) === null) {
                throw new Error(`Source Task still has a separate dev integration ${commit}; return it before integrating the combined Task`);
              }
            }
          }
        }
        evidence.push({
          projectRoot: repoRoot, sourceHead, targetHead, results,
          ...(selectedSourceCommit !== sourceHead ? { selectedSourceCommit } : {}),
          ...(squashTransfer ? { squashTransferHash: squashTransfer.transferHash } : {}),
          ...(nativeAbsorption ? { nativeAbsorptionHash: nativeAbsorption.descriptorHash } : {}),
        });
        return visit(index + 1, devLease);
      });
    };
    workspaces.sort((a, b) => a.repositoryRoot.localeCompare(b.repositoryRoot));
    return visit(0, lease);
  }

  assertHistoricalReleaseInactive(operationId) {
    return assertHistoricalReleaseInactive({ dataDir: this.dataDir, operationId });
  }

  async abandonedReleaseServiceEvidenceOwned({ source, input, lease } = {}) {
    await requiredGuardLease(lease).assertOwned();
    if ((source.gitReferences ?? []).length || (source.gitAdoptions ?? []).length || source.squashTransfer || source.squashAbsorbedBy) {
      throw new Error("Abandoned release service must not own implementation evidence");
    }
    const readOriginal = () => readAbandonedReleaseServiceGeneration({ dataDir: this.dataDir,
      workspaceId: source.workspaceId, input, checklist: source.checklist });
    const { streamId, ...original } = readOriginal();
    const workspaces = await this.describe(source.id);
    if (workspaces.length > 1 || workspaces.some(item => item.dirty)) throw new Error("Abandoned release source custody is not clean");
    if (!workspaces.length) {
      const unexpected = await lstat(path.join(this.taskWorktreesRoot, normalizedTaskId(source.id))).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (unexpected) throw new Error("Abandoned release has unregistered source custody");
      for (const repositoryRoot of original.repositoryRoots) {
        const refs = String(await runGit(["for-each-ref", "--format=%(refname)"], { cwd: repositoryRoot })).split(/\r?\n/u);
        const branches = [taskBranchName(source.id, repositoryRoot), taskBranchName(source.id, repositoryRoot, source.taskNumber)];
        if (refs.some(ref => branches.some(branch => ref === `refs/heads/${branch}`)
            || ref.includes(`/${source.id}/`) || ref.endsWith(`/${source.id}`))) {
          throw new Error("Abandoned release has unregistered source references");
        }
      }
    }
    for (const workspace of workspaces) {
      if (!original.repositoryRoots.some(root => samePath(root, workspace.repositoryRoot))
          || !samePath(await this.managedRepositoryRoot(workspace.projectRoot, { taskId: source.id, taskNumber: source.taskNumber }), workspace.repositoryRoot)
          || workspace.headCommit !== await runGit(["rev-parse", `${this.#custodyBaseRef(source.id, workspace.repositoryKey)}^{commit}`], { cwd: workspace.repositoryRoot })) {
        throw new Error("Abandoned release service has own source work");
      }
    }
    if (JSON.stringify(await this.describe(source.id)) !== JSON.stringify(workspaces)
        || JSON.stringify(readOriginal()) !== JSON.stringify({ streamId, ...original })) throw new Error("Abandoned release custody changed");
    await lease.assertOwned();
    return { version: 1, mode: "abandoned_release_service", disposition: "abandoned",
      source: { taskId: source.id, taskRevision: source.revision, workflowStatus: source.workflowStatus, streamId: source.streamId ?? null },
      actor: { workspaceId: source.workspaceId, streamId },
      original, cleanupPlan: { strategy: workspaces.length ? "preserve_managed_source" : "metadata_only", deleting: [] },
      preserving: workspaces.map(item => ({ kind: "managed_source", projectRoot: item.projectRoot, headCommit: item.headCommit })) };
  }

  async publishedReleaseServiceEvidenceOwned({ source, selectedTasks, lease } = {}) {
    await requiredGuardLease(lease).assertOwned();
    if ((source.gitReferences ?? []).length || (source.gitAdoptions ?? []).length
        || source.squashTransfer || source.squashAbsorbedBy) {
      throw new Error("Release service Task must not claim an implementation result");
    }
    const workspaces = await this.describe(source.id);
    if (workspaces.length > 1 || workspaces.some(workspace => workspace.dirty)) {
      throw new Error("Release service Task requires one clean managed worktree to preserve");
    }
    const selectedReferences = (selectedTasks ?? []).map(task => {
      if (task.workspaceId !== source.workspaceId) throw new Error("Release service selected Task Workspace changed");
      if (task.gitReferences?.length !== 1) throw new Error("Release service requires one exact repository result per selected Task");
      return task.gitReferences[0];
    });
    const repositoryRoot = workspaces[0]?.repositoryRoot ?? selectedReferences[0]?.projectRoot;
    if (!repositoryRoot || selectedReferences.some(ref => !samePath(ref.projectRoot, repositoryRoot))) {
      throw new Error("Release service requires one exact repository for its published selection");
    }
    const assertSourceCustody = async () => {
      const current = await this.describe(source.id);
      if (JSON.stringify(current) !== JSON.stringify(workspaces)) throw new Error("Release service source custody changed");
      if (workspaces.length) {
        if (!samePath(await this.managedRepositoryRoot(workspaces[0].projectRoot,
          { taskId: source.id, taskNumber: source.taskNumber }), repositoryRoot)) {
          throw new Error("Release service managed source custody changed");
        }
        return;
      }
      // describe intentionally omits detached/non-Git directories. They are not
      // proof that a metadata-only card has no source to preserve.
      const root = await lstat(path.join(this.taskWorktreesRoot, normalizedTaskId(source.id))).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      const refs = String(await runGit(["for-each-ref", "--format=%(refname)"], { cwd: repositoryRoot })).split(/\r?\n/u);
      const branches = [taskBranchName(source.id, repositoryRoot), taskBranchName(source.id, repositoryRoot, source.taskNumber)];
      if (root || refs.some(ref => branches.some(branch => ref === `refs/heads/${branch}`)
          || ref.includes(`/${source.id}/`) || ref.endsWith(`/${source.id}`))) {
        throw new Error("Release service metadata-only source custody is not absent");
      }
    };
    await assertSourceCustody();
    const completed = readPublishedReleaseServiceGeneration({ dataDir: this.dataDir,
      workspaceId: source.workspaceId, repositoryRoot,
      selectedTasks: (selectedTasks ?? []).map(task => ({ id: task.id,
        resultCommit: (task.gitReferences ?? []).find(ref => samePath(ref.projectRoot, repositoryRoot))?.resultCommit })) });
    if (!completed && !workspaces.length) throw new Error("Metadata-only release service requires its exact completed original");
    const publication = completed ? null : await this.readPublication();
    const published = completed ? { root: completed.candidate.repositoryRoot,
      revision: completed.candidate.commit, manifestHash: completed.candidate.manifestHash,
      planRevision: completed.candidate.planRevision } :
      publicationStateRepositories(publication ?? {}).find((item) => samePath(item.root, repositoryRoot));
    const generation = completed ? `${completed.operationId}:${completed.generation}` : String(publication?.generation ?? "").trim();
    const publishedRevision = exactCommitId(published?.revision, "published repository revision");
    const manifestHash = String(published?.manifestHash ?? "").trim();
    if (!generation || !/^[a-f0-9]{64}$/u.test(manifestHash) || !published?.planRevision) {
      throw new Error("Release service Task requires exact durable publication and manifest evidence");
    }
    const repositoryKeys = [...new Set([
      taskRepositoryKey(repositoryRoot),
      taskRepositoryKey(published.root),
      ...(workspaces.length ? [taskRepositoryKey(workspaces[0].projectRoot)] : []),
    ])];
    const manifestCopies = [];
    const manifestFiles = [];
    for (const repositoryKey of repositoryKeys) {
      const owner = path.join(this.dataDir, "release-repositories", repositoryKey);
      manifestFiles.push(path.join(owner, "evidence", `${manifestHash}.json`),
        path.join(sharedReleaseLayout(owner).evidenceRoot, `${manifestHash}.json`));
    }
    if (completed) {
      const identityHash = createHash("sha256").update(
        `${completed.operationId}:${completed.generation}:${completed.candidate.repositoryRoot}`).digest("hex");
      const key = identityHash.slice(0, 24);
      const generationRoot = path.join(this.dataDir, "release-gens", key);
      if (!completed.candidate.generationRoot || !samePath(completed.candidate.generationRoot, generationRoot)) {
        throw new Error("Published release generation root changed");
      }
      for (const [root, evidence] of [
        [generationRoot, path.join("release-repositories", taskRepositoryKey(completed.candidate.repositoryRoot), "evidence")],
        [path.join(this.dataDir, "release-generation-evidence", key), "evidence"],
      ]) {
        const identityBytes = await readFile(path.join(root, "identity.json")).catch(error => {
          if (error?.code === "ENOENT") return null;
          throw error;
        });
        if (!identityBytes) continue;
        const identity = JSON.parse(identityBytes.toString("utf8"));
        if (identity.operationId !== completed.operationId || identity.generation !== completed.generation
            || !samePath(identity.repositoryRoot, completed.candidate.repositoryRoot)
            || identity.identitySha256 !== identityHash) throw new Error("Published release archive identity changed");
        manifestFiles.push(path.join(root, evidence, `${manifestHash}.json`));
      }
    }
    for (const manifestFile of [...new Set(manifestFiles)]) {
      const bytes = await readFile(manifestFile).catch((error) => {
        if (error?.code === "ENOENT") return null;
        throw error;
      });
      if (bytes) manifestCopies.push(bytes);
    }
    if (!manifestCopies.length) throw new Error("Published release manifest evidence is unavailable");
    if (manifestCopies.some((bytes) => !bytes.equals(manifestCopies[0]))) {
      throw new Error("Published release repository path aliases have conflicting manifest evidence");
    }
    const manifestBytes = manifestCopies[0];
    if (createHash("sha256").update(manifestBytes).digest("hex") !== manifestHash) {
      throw new Error("Published release manifest bytes changed");
    }
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    if (manifest.workspaceId !== source.workspaceId || manifest.planRevision !== published.planRevision
        || !Array.isArray(manifest.tasks)) {
      throw new Error("Published release manifest does not bind the service Task Workspace and plan");
    }
    const selected = [...(selectedTasks ?? [])].sort((left, right) => left.id.localeCompare(right.id));
    const manifestTasks = [...manifest.tasks].sort((left, right) => String(left.taskId).localeCompare(String(right.taskId)));
    if (!selected.length || selected.length !== manifestTasks.length
        || selected.some((task, index) => task.id !== manifestTasks[index].taskId
          || task.status !== "done" || task.workflowStatus !== "done"
          || (task.gitReferences ?? []).filter((ref) => samePath(ref.projectRoot, repositoryRoot)
            && ref.resultCommit === manifestTasks[index].resultCommit).length !== 1)) {
      throw new Error("Release service checklist does not match exact published Done results");
    }
    if (completed && await runGit(["rev-parse", `${publishedRevision}^{tree}`], { cwd: repositoryRoot }) !== completed.candidate.tree) {
      throw new Error("Published release candidate tree changed");
    }
    for (const task of manifestTasks) {
      if (await gitMaybe(["merge-base", "--is-ancestor", exactCommitId(task.resultCommit, "published selected result"), publishedRevision],
        { cwd: repositoryRoot }) === null) throw new Error("Published release candidate does not contain its selected result");
    }
    if (workspaces.length && await gitMaybe(["merge-base", "--is-ancestor", workspaces[0].headCommit, publishedRevision],
      { cwd: repositoryRoot }) === null) throw new Error("Release service managed source has unpublished commits");
    const localMain = await localMainCommit(repositoryRoot);
    const remoteMain = await gitMaybe(["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"], { cwd: repositoryRoot });
    const approved = completed?.approvedTarget;
    const approvedLaggingMain = approved?.approvedLocalMainCommit === localMain
      && /^[a-f0-9]{40}$/u.test(approved?.approvedOriginMainCommit ?? "")
      && await gitMaybe(["merge-base", "--is-ancestor", localMain, publishedRevision], { cwd: repositoryRoot }) !== null
      && await gitMaybe(["merge-base", "--is-ancestor", approved.approvedOriginMainCommit, publishedRevision], { cwd: repositoryRoot }) !== null;
    if ((!approvedLaggingMain && await gitMaybe(["merge-base", "--is-ancestor", publishedRevision, localMain], { cwd: repositoryRoot }) === null)
        || !remoteMain || await gitMaybe(["merge-base", "--is-ancestor", publishedRevision, remoteMain],
          { cwd: repositoryRoot }) === null) {
      throw new Error("Durable published revision is not contained in local and tracked main");
    }
    await assertSourceCustody();
    if (completed && JSON.stringify(readPublishedReleaseServiceGeneration({ dataDir: this.dataDir,
      workspaceId: source.workspaceId, repositoryRoot,
      selectedTasks: selected.map(task => ({ id: task.id, resultCommit: task.gitReferences[0].resultCommit })) })) !== JSON.stringify(completed)) {
      throw new Error("Published release completed original changed during verification");
    }
    await lease.assertOwned();
    return {
      version: 1, mode: "published_release_service",
      source: { taskId: source.id, taskRevision: source.revision },
      publicationGeneration: generation, publishedRevision,
      ...(completed ? { releaseOperation: { operationId: completed.operationId,
        generation: completed.generation, identitySha256: completed.identitySha256 } } : {}),
      planRevision: published.planRevision, manifestHash,
      selectedResults: selected.map((task, index) => ({ taskId: task.id, revision: task.revision,
        resultCommit: manifestTasks[index].resultCommit })),
      cleanupPlan: { strategy: workspaces.length ? "preserve_managed_source" : "metadata_only", deleting: [] },
      preserving: workspaces.map(workspace => ({ kind: "managed_source", projectRoot: repositoryRoot,
        branch: workspace.branch, headCommit: workspace.headCommit })),
    };
  }

  async withPublishedDuplicateEvidenceOwned({ source, target, lease } = {}, operation) {
    await requiredGuardLease(lease).assertOwned();
    if ((source.gitReferences ?? []).length || (source.gitAdoptions ?? []).length
        || source.squashTransfer || source.squashAbsorbedBy) {
      throw new Error("Published duplicate closure requires a source without independent Git result evidence");
    }
    const workspaces = await this.describe(source.id);
    if (!workspaces.length) throw new Error("Published duplicate closure requires the source Task worktree");
    if (workspaces.some((workspace) => workspace.dirty)) {
      throw new Error("Published duplicate closure requires a clean source Task worktree");
    }
    if ((target.gitReferences ?? []).length !== workspaces.length) {
      throw new Error("Published survivor requires one exact result per source repository");
    }
    const publication = await this.readPublication();
    const generation = String(publication?.generation ?? "").trim();
    if (!generation) throw new Error("Published duplicate closure requires durable publication evidence");
    const publishedRepositories = publicationStateRepositories(publication);
    const repositories = [];
    const visit = async (index, ownedLease) => {
      if (index === workspaces.length) {
        return operation({
          version: 1,
          mode: "published_duplicate",
          source: { taskId: source.id, taskRevision: source.revision },
          survivor: { taskId: target.id, taskRevision: target.revision },
          publicationGeneration: generation,
          cleanupPlan: { strategy: "preserve_managed_source", deleting: [] },
          repositories,
        }, ownedLease);
      }
      const workspace = workspaces[index];
      const repoRoot = workspace.repositoryRoot;
      return this.#withDevLock(repoRoot, ownedLease, async (devLease) => {
        await this.#assertNoProcessTreeGuard(source.id);
        await this.#assertNoProcessTreeGuard(target.id);
        await this.#assertRepositoryProcessTreeClear(repoRoot);
        if (await access(this.#withdrawalFile(repoRoot)).then(() => true, () => false)) {
          throw new Error("Repository has a pending Task withdrawal");
        }
        if (!await this.managedRepositoryRoot(workspace.projectRoot, {
          taskId: source.id, taskNumber: source.taskNumber,
        })) throw new Error("Source Task worktree ownership changed");
        const current = (await this.describe(source.id)).find((item) => (
          samePath(item.repositoryRoot, repoRoot)
        ));
        if (!current || current.dirty || current.headCommit !== workspace.headCommit) {
          throw new Error("Source Task changed during published duplicate validation");
        }
        const published = publishedRepositories.find((item) => samePath(item.root, repoRoot));
        const publishedRevision = exactCommitId(published?.revision, "published repository revision");
        const localMain = await localMainCommit(repoRoot);
        const remoteMain = await gitMaybe([
          "rev-parse", "--verify", "refs/remotes/origin/main^{commit}",
        ], { cwd: repoRoot });
        if (publishedRevision !== localMain || publishedRevision !== remoteMain
            || publishedRevision !== current.headCommit) {
          throw new Error("Source Task HEAD must equal exact durable local and origin published main");
        }
        const references = (target.gitReferences ?? []).filter((reference) => (
          samePath(reference.projectRoot, repoRoot)
        ));
        if (references.length !== 1) {
          throw new Error("Published survivor requires one exact result per source repository");
        }
        const survivorResult = exactCommitId(references[0].resultCommit, "published survivor result");
        if (await gitMaybe(["rev-parse", "--verify", `${survivorResult}^{commit}`], { cwd: repoRoot }) !== survivorResult
            || await gitMaybe(["merge-base", "--is-ancestor", survivorResult, publishedRevision], { cwd: repoRoot }) === null) {
          throw new Error("Surviving Task exact result is not contained in published main");
        }
        const baseCommit = await runGit([
          "rev-parse", `${this.#custodyBaseRef(source.id, workspace.repositoryKey)}^{commit}`,
        ], { cwd: repoRoot });
        repositories.push({
          projectRoot: repoRoot,
          sourceBranch: current.branch,
          sourceBaseCommit: baseCommit,
          sourceHead: current.headCommit,
          survivorBranch: String(references[0].branch ?? ""),
          survivorResult,
          publishedRevision,
        });
        return visit(index + 1, devLease);
      });
    };
    workspaces.sort((left, right) => left.repositoryRoot.localeCompare(right.repositoryRoot));
    return visit(0, lease);
  }

  async #operationalCleanupProof({ taskId, source, input }) {
    if (source.headCommit !== source.immutableBaseCommit) throw Error("Operational cleanup requires zero own source commits");
    const publication = input?.publication;
    const revision = exactCommitId(publication?.revision, "operational published revision");
    if (!publication.generation) throw Error("Operational cleanup requires durable publication evidence");
    await runGit(["merge-base", "--is-ancestor", source.headCommit, revision], { cwd: source.repositoryRoot });
    await runGit(["merge-base", "--is-ancestor", revision, "refs/remotes/origin/main"], { cwd: source.repositoryRoot });
    return { version: 1, kind: "operational-zero-own-cleanup-v1", taskId, source: { ...source }, input,
      publication: { ...publication } };
  }

  async publishedDeliveryPreviewOwned(params = {}) {
    const { task, input: originalInput, lease, admitted = null, operational = false, operationalAuthority = null } = params;
    let input = originalInput;
    await requiredGuardLease(lease).assertOwned();
    const workspaces = await this.describe(task.id);
    if (workspaces.length > 1 || (!admitted && workspaces.length !== 1)) throw Error("Direct delivery requires one exact managed source");
    const source = admitted?.source ?? workspaces[0];
    if (operational && ((task.gitReferences ?? []).length || (task.gitAdoptions ?? []).length
        || task.squashTransfer || task.squashAbsorbedBy)) throw Error("Operational cleanup cannot discard implementation evidence");
    const baseRef = this.#custodyBaseRef(task.id, source.repositoryKey);
    const base = await gitMaybe(["rev-parse", "--verify", `${baseRef}^{commit}`], { cwd: source.repositoryRoot });
    if (!admitted && !base || base && admitted && base !== admitted.source.immutableBaseCommit) throw Error("Immutable Task cleanup baseline changed");
    const pinned = { ...source, immutableBaseCommit: admitted?.source.immutableBaseCommit ?? base };
    if (operational) {
      if (admitted && admitted.kind !== "operational-zero-own-cleanup-v1") throw Error("Operational cleanup admission mode changed");
      const publication = admitted ? null : await this.readPublication();
      const entry = operationalAuthority?.publication
        ?? (publication && publicationStateRepositories(publication).find(r => samePath(r.root, source.repositoryRoot)));
      if (operationalAuthority && (!samePath(entry.root, source.repositoryRoot) || source.headCommit !== operationalAuthority.requiredHead)) {
        throw Error("Historical closed source differs from its canonical completion");
      }
      const currentInput = operationalAuthority ? { publication: { revision: entry.revision, generation: entry.generation },
        completedOperation: operationalAuthority.completedOperation } : null;
      if (admitted?.input.completedOperation && JSON.stringify(admitted.input) !== JSON.stringify(currentInput)) throw Error("Historical closure outcome changed");
      input = currentInput ?? admitted?.input ?? { publication: { revision: entry?.revision, generation: publication?.generation } };
    } else if (admitted && admitted.kind !== "direct-published-task-cleanup-v1") throw Error("Direct cleanup admission mode changed");
    const proof = operational ? await this.#operationalCleanupProof({ taskId: task.id, source: pinned, input })
      : await readDirectTaskPublication({ taskId: task.id, source: pinned, input,
        git: (args, options = {}) => runGit(args, { cwd: source.repositoryRoot, ...options }) });
    if (admitted && JSON.stringify(proof) !== JSON.stringify(admitted)) throw Error("Admitted direct publication evidence changed");
    this.#publishedDeliveryProofs.set(proof, { taskId: task.id, source: pinned, input, operational, allowMissing: Boolean(admitted) });
    await requiredGuardLease(lease).assertOwned();
    return this.cleanupPreview(task.id, { gitReferences: task.gitReferences, publishedDelivery: proof });
  }

  async #checkedPublishedDelivery(taskId, proof, workspaces, gitReferences) {
    const state = this.#publishedDeliveryProofs.get(proof);
    if (!state || state.taskId !== taskId) throw Error("Direct cleanup requires the live publication owner proof");
    const source = state.source;
    if (workspaces.length > 1 || !state.allowMissing && workspaces.length !== 1
        || workspaces.some(w => w.dirty || !samePath(w.projectRoot, source.projectRoot)
          || !samePath(w.repositoryRoot, source.repositoryRoot) || w.branch !== source.branch || w.headCommit !== source.headCommit)
        || gitReferences.some(r => !samePath(r.projectRoot, source.repositoryRoot)
          || r.branch !== source.branch || r.resultCommit !== source.headCommit)) throw Error("Direct published source changed or has later work");
    const branchHead = await gitMaybe(["rev-parse", "--verify", `refs/heads/${source.branch}^{commit}`], { cwd: source.repositoryRoot });
    if (branchHead && branchHead !== source.headCommit || !branchHead && !state.allowMissing) throw Error("Direct published branch changed");
    const base = await gitMaybe(["rev-parse", "--verify", `${this.#custodyBaseRef(taskId, source.repositoryKey)}^{commit}`], { cwd: source.repositoryRoot });
    if (base && base !== source.immutableBaseCommit || !base && !state.allowMissing) throw Error("Direct published Task baseline changed");
    const current = state.operational ? await this.#operationalCleanupProof({ taskId, source, input: state.input })
      : await readDirectTaskPublication({ taskId, source, input: state.input,
        git: (args, options = {}) => runGit(args, { cwd: source.repositoryRoot, ...options }) });
    if (JSON.stringify(current) !== JSON.stringify(proof)) throw Error("Direct publication proof changed");
    return state;
  }

  async #readManualDeliveryOwned(repoRoot, input, resultCommits, lease, onVerified = null) {
    return this.measureOperation("manual-delivery-proof", async () => {
      // One process-tree guard owns one child at a time. The reader can request
      // independent facts together; drain this invocation's children on refusal.
      let gitTail = Promise.resolve();
      let readLease = lease;
      const gitAt = (cwd, args, options = {}) => {
        const next = gitTail.then(() => this.#runOwned(args, { ...options, cwd, lease: readLease,
          guardRepositoryRoot: repoRoot }));
        gitTail = next.catch(() => {});
        return next;
      };
      const inspect = () => readManualPublishedRepository({ dataDir: this.dataDir,
        repositoryRoot: repoRoot, revision: input?.revision, gitAt });
      try {
        await lease.assertOwned();
        const publishedRepository = await inspect();
        let assertCurrent;
        const delivery = await this.readManualDelivery({ runtimeRoot: this.runtimeRoot, input, resultCommits,
          ...(onVerified ? { onVerified: check => { assertCurrent = check; } } : {}),
          ...(!samePath(publishedRepository.root, repoRoot) ? { hostSourceRoot: path.join(publishedRepository.root, "AgentHub") } : {}),
          git: (args, options) => gitAt(publishedRepository.root, args, options) });
        if (JSON.stringify(await inspect()) !== JSON.stringify(publishedRepository)) {
          throw Error("Manual published repository changed during verification");
        }
        await lease.assertOwned();
        if (onVerified && assertCurrent) onVerified((currentLease = lease) =>
          this.measureOperation("manual-delivery-current", async () => {
            readLease = currentLease;
            try {
              await readLease.assertOwned();
              if (JSON.stringify(await inspect()) !== JSON.stringify(publishedRepository)) {
                throw Error("Manual published repository changed after content proof");
              }
              await assertCurrent();
              await readLease.assertOwned();
            } finally { await gitTail; }
          }));
        return { ...delivery, publishedRepository };
      } finally { await gitTail; }
    });
  }

  async #readManualCleanupPublicationOwned(repoRoot, input, results, lease, onVerified) {
    return this.measureOperation("manual-cleanup-publication", async () => {
      const revision = exactCommitId(input?.revision, "published cleanup revision");
      const gitAt = (cwd, args, options) => runGit(args, { ...options, cwd });
      const inspect = async (verifyOrigin) => {
        const published = await readManualPublishedRepository({ dataDir: this.dataDir, repositoryRoot: repoRoot,
          revision, gitAt, verifyOrigin });
        if (samePath(published.root, repoRoot)) {
          const [main, origin] = await Promise.all([
            gitAt(repoRoot, ["rev-parse", "--verify", "refs/heads/main^{commit}"]),
            gitAt(repoRoot, ["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"]),
          ]);
          if (main !== revision || origin !== revision) throw Error("Manual cleanup requires exact published main/origin");
        }
        return published;
      };
      await lease.assertOwned();
      const publishedRepository = await inspect(true);
      for (const result of results) {
        await gitAt(publishedRepository.root, ["merge-base", "--is-ancestor", exactCommitId(result, "Task result"), revision]);
      }
      await lease.assertOwned();
      onVerified?.(async currentLease => {
        await currentLease.assertOwned();
        if (JSON.stringify(await inspect(false)) !== JSON.stringify(publishedRepository)) {
          throw Error("Manual cleanup published repository changed");
        }
      });
      return { kind: "verified-manual-cleanup-publication-v1", ...input, resultCommits: results, publishedRepository };
    });
  }

  async #readManualDeliveryForOperation(repoRoot, input, results, lease, operationProofs, publicationOnly = false) {
    const key = canonicalPath(repoRoot);
    const identity = taskGitIdentityHash({ input, results, publicationOnly });
    const previous = operationProofs?.get(key);
    if (previous) {
      if (previous.identity !== identity) throw Error("Manual delivery result changed after content proof");
      await previous.assertCurrent(lease);
      return previous.delivery;
    }
    let assertCurrent;
    const reader = publicationOnly ? this.#readManualCleanupPublicationOwned : this.#readManualDeliveryOwned;
    const delivery = await reader.call(this, repoRoot, input, results, lease,
      operationProofs ? check => { assertCurrent = check; } : null);
    if (operationProofs) {
      if (!assertCurrent) throw Error("Manual delivery content proof is absent");
      operationProofs.set(key, { identity, delivery, assertCurrent });
    }
    return delivery;
  }

  async verifyManualDeliveryReferenceSourceOwned({ task, accepted, lease }) {
    return this.measureOperation("manual-release-reference-source", async () => {
      await requiredGuardLease(lease).assertOwned();
      if (task.id !== accepted?.taskId) throw Error("Manual release reference source Task changed");
      const expected = manualDeliveryReferenceSourceBinding(accepted);
      const workspaces = await this.describe(task.id);
      if (!workspaces.length && accepted.completedCleanup && task.status === "done") {
        // Canonical Complete has already verified and retired this exact source.
        // A new branch/worktree is later work, never covered by that old outcome.
        for (const w of accepted.workspaces) {
          const present = await lstat(w.projectRoot).then(() => true, error => {
            if (error.code === "ENOENT") return false;
            throw error;
          });
          if (present || await branchExists(w.repositoryRoot, w.branch)) {
            throw Error("Manual release reference current source or delivery changed");
          }
        }
        await requiredGuardLease(lease).assertOwned();
        return;
      }
      for (const w of workspaces) {
        if (!samePath(await this.managedRepositoryRoot(w.projectRoot, { taskId: task.id, taskNumber: task.taskNumber }), w.repositoryRoot)) {
          throw Error("Manual release reference source ownership changed");
        }
      }
      const current = manualDeliveryReferenceSourceBinding({ ...accepted, workspaces,
        gitReferences: task.gitReferences ?? [], dirty: workspaces.some(w => w.dirty) });
      if (taskGitIdentityHash(current) !== taskGitIdentityHash(expected)) {
        throw Error("Manual release reference current source or delivery changed");
      }
      await requiredGuardLease(lease).assertOwned();
    });
  }

  async manualDeliveryPreviewOwned({ task, input, lease, retainedRepositories = [], operationProofs = null,
    publicationOnly = false, confirmedRelease = false }) {
    await requiredGuardLease(lease).assertOwned();
    const references = task.gitReferences ?? [];
    const workspaces = await this.describe(task.id);
    if (!references.length && !workspaces.length) throw Error("Manual delivery requires exact Task results or owned managed source");
    if (workspaces.some(w => w.dirty)) throw Error("Manual delivery preserves unfinished Task work; clean it before closing");
    const roots = [...new Set((references.length ? references.map(r => r.projectRoot) : workspaces.map(w => w.repositoryRoot)).map(canonicalPath))];
    const extra = workspaces.filter(w => !roots.some(root => samePath(root, w.repositoryRoot)));
    if (!Array.isArray(retainedRepositories) || retainedRepositories.length !== extra.length
        || new Set(retainedRepositories.map(r => r.project_root)).size !== retainedRepositories.length
        || extra.some(w => !retainedRepositories.some(r => samePath(r.project_root, w.projectRoot) && r.head_commit === w.headCommit))) {
      throw Error("Manual delivery has an unrepresented Task repository; exact preservation pins are required");
    }
    for (const w of workspaces) {
      const managedRoot = await this.managedRepositoryRoot(w.projectRoot, { taskId: task.id, taskNumber: task.taskNumber });
      if (!managedRoot || !samePath(managedRoot, w.repositoryRoot)) {
        throw Error("Manual delivery managed source or retained repository ownership changed");
      }
    }
    const deliveries = [];
    for (const root of roots) {
      const results = references.filter(r => samePath(r.projectRoot, root)).map(r => r.resultCommit);
      const owned = workspaces.filter(w => samePath(w.repositoryRoot, root));
      const sourceCommits = [...new Set([...results, ...owned.map(w => w.headCommit)])];
      let delivery;
      if (confirmedRelease) {
        delivery = await this.measureOperation("manual-delivery-proof", async () => {
          const git = args => gitMaybe(["--no-lazy-fetch", "--no-replace-objects", ...args], { cwd: root });
          const proof = await readConfirmedManualDelivery({ dataDir: this.dataDir, repositoryRoot: root,
            runtimeRoot: this.runtimeRoot, workspaceId: task.workspaceId, input, devBranch: this.devBranch,
            blockFile: await this.#integrationBlockFile(root), git });
          for (const commit of sourceCommits) {
            if (await git(["merge-base", "--is-ancestor", exactCommitId(commit, "Task result"), proof.revision]) === null) {
              throw Error("Exact Task result is not contained in the confirmed manual delivery");
            }
          }
          return { ...proof, resultCommits: sourceCommits };
        });
      } else if (publicationOnly) {
        delivery = await this.#readManualDeliveryForOperation(root, input, sourceCommits, lease, operationProofs, true);
      } else {
        delivery = await withInterprocessLocks([path.join(this.dataDir, "locks", `release-git-${taskRepositoryKey(root)}`)],
          releaseLease => this.#readManualDeliveryForOperation(root, input, sourceCommits, combinedLease(lease, releaseLease), operationProofs),
          { signal: taskOperationExecution()?.signal });
      }
      const releaseSource = delivery.publishedRepository?.devReleaseSource;
      if (releaseSource && task.id !== releaseSource.releaseTaskId
          && (releaseSource.workspaceId !== task.workspaceId
            || !["testing", "awaiting_implementation", "done"].includes(task.releaseWorkflowStatus ?? task.workflowStatus)
            || !releaseSource.tasks.some(item => item.taskId === task.id && results.includes(item.resultCommit)))) {
        throw Error("The current Task result is outside the pinned dev release");
      }
      deliveries.push({ repositoryRoot: root, delivery, ...(!references.length ? { sourceKind: "owned-managed-source-without-test-ref" } : {}) });
    }
    for (const w of workspaces) w.ignoredPaths = String(await runGit([
      "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory", "-z",
    ], { cwd: w.projectRoot })).split("\0").filter(Boolean);
    await requiredGuardLease(lease).assertOwned();
    return { taskId: task.id, workspaces, gitReferences: references, manualDelivery: deliveries,
      retainedUnrepresented: extra.map(w => ({ projectRoot: w.projectRoot, repositoryRoot: w.repositoryRoot, headCommit: w.headCommit })),
      dirty: false, unpublished: [], deleting: [], retainedIgnored: workspaces.flatMap(w =>
        w.ignoredPaths.map(name => ({ projectRoot: w.projectRoot, path: name }))) };
  }

  async manualDeliveryCleanupPreviewOwned({ task, input, lease, retainedRepositories = [],
    admitted = null, acceptedSource = null, operationProofs = null }) {
    await requiredGuardLease(lease).assertOwned();
    let source = admitted?.source ?? acceptedSource
      ?? await this.manualDeliveryPreviewOwned({ task, input, lease, retainedRepositories, operationProofs,
        publicationOnly: true });
    if (source.taskId !== task.id || JSON.stringify(source.gitReferences) !== JSON.stringify(task.gitReferences ?? [])) {
      throw Error("Manual cleanup Task results changed");
    }
    if (source.retainedUnrepresented?.length) return { ...source,
      unpublished: source.retainedUnrepresented.map(w => ({ ...w, reason: "unrepresented historical repository must be retained" })) };
    if (acceptedSource) {
      const pin = w => JSON.stringify([w.projectRoot, w.repositoryRoot, w.branch, w.headCommit]);
      const current = await this.describe(task.id);
      if (current.some(w => !acceptedSource.workspaces.some(p => pin(p) === pin(w)))
          || JSON.stringify(source.gitReferences) !== JSON.stringify(acceptedSource.gitReferences)) {
        throw Error("Manual cleanup source differs from its original completed delivery");
      }
    }
    if (admitted && (admitted.kind !== "verified-manual-task-cleanup-v1" || admitted.taskId !== task.id
        || JSON.stringify(admitted.input) !== JSON.stringify(input)
        || Boolean(admitted.historicalSource) !== Boolean(acceptedSource))) throw Error("Manual cleanup original delivery changed");
    // An admitted legacy cleanup keeps its exact original proof. New cleanup
    // checks only publication and the Task's source pins.
    const deliveries = [];
    for (const d of admitted || acceptedSource ? source.manualDelivery : []) {
      const results = [...source.gitReferences.filter(r => samePath(r.projectRoot, d.repositoryRoot)).map(r => r.resultCommit),
        ...source.workspaces.filter(w => samePath(w.repositoryRoot, d.repositoryRoot)).map(w => w.headCommit)];
      const publicationOnly = !admitted || d.delivery.kind === "verified-manual-cleanup-publication-v1";
      const current = publicationOnly
        ? await this.#readManualDeliveryForOperation(d.repositoryRoot, input, [...new Set(results)], lease, operationProofs, true)
        : await withInterprocessLocks([path.join(this.dataDir, "locks", `release-git-${taskRepositoryKey(d.repositoryRoot)}`)],
          releaseLease => this.#readManualDeliveryForOperation(d.repositoryRoot, input,
            [...new Set(results)], combinedLease(lease, releaseLease), operationProofs),
          { signal: taskOperationExecution()?.signal });
      if (admitted && JSON.stringify(current) !== JSON.stringify(d.delivery)) throw Error("Manual cleanup publication or runtime changed");
      deliveries.push({ ...d, delivery: current });
    }
    if (!admitted && acceptedSource) source = { ...source, manualDelivery: deliveries };
    const proof = admitted ?? { kind: "verified-manual-task-cleanup-v1", taskId: task.id, input, source,
      ...(acceptedSource ? { historicalSource: true } : {}) };
    this.#manualCleanupProofs.set(proof, { lease, taskNumber: task.taskNumber, allowMissing: Boolean(admitted || acceptedSource) });
    return this.cleanupPreview(task.id, { gitReferences: task.gitReferences, manualCleanup: proof });
  }

  async #checkedManualCleanup(taskId, proof, workspaces, gitReferences) {
    const state = this.#manualCleanupProofs.get(proof), source = proof?.source;
    if (!state || proof.taskId !== taskId || source?.taskId !== taskId
        || JSON.stringify(source.gitReferences) !== JSON.stringify(gitReferences)) throw Error("Missing manual cleanup owner or changed Task results");
    await state.lease.assertOwned();
    // Publication and retained source pins bind content, not ownership of a
    // live checkout. Recheck even represented repositories and old outcomes.
    for (const w of workspaces) {
      const managedRoot = await this.managedRepositoryRoot(w.projectRoot, { taskId, taskNumber: state.taskNumber });
      if (!managedRoot || !samePath(managedRoot, w.repositoryRoot)) {
        throw Error("Manual cleanup live worktree ownership changed");
      }
    }
    const pin = w => JSON.stringify([w.projectRoot, w.repositoryRoot, w.branch, w.headCommit]);
    if (workspaces.some(w => !source.workspaces.some(p => pin(p) === pin(w)))
        || !state.allowMissing && source.workspaces.some(p => !workspaces.some(w => pin(p) === pin(w)))) {
      throw Error("Manual cleanup worktree changed or has later work");
    }
    for (const old of source.workspaces.filter(p => !workspaces.some(w => pin(p) === pin(w)))) {
      const present = await lstat(old.projectRoot).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });
      if (present) throw Error("Manual cleanup worktree changed or has later work");
    }
    const references = [...gitReferences];
    for (const w of source.workspaces) {
      // Old Complete evidence could capture a foreign live branch. Once its
      // directory is absent, neither the old pin nor a published HEAD owns it.
      if (w.branch !== taskBranchName(taskId, w.repositoryRoot)
          && !(isTaskNumberBranch(state.taskNumber) && w.branch === state.taskNumber)) {
        throw Error("Manual cleanup historical branch ownership changed");
      }
      if (!references.some(r => samePath(r.projectRoot, w.repositoryRoot) && r.branch === w.branch)) {
        references.push({ projectRoot: w.repositoryRoot, branch: w.branch, resultCommit: w.headCommit, artifactOnly: true });
      }
    }
    const staleWorktrees = [];
    for (const r of references) {
      const head = await gitMaybe(["rev-parse", "--verify", `refs/heads/${r.branch}^{commit}`], { cwd: r.projectRoot });
      const expected = source.workspaces.find(w => samePath(w.repositoryRoot, r.projectRoot) && w.branch === r.branch)?.headCommit ?? r.resultCommit;
      if (head && (head !== expected || !proof.historicalSource && head !== r.resultCommit) || !head && !state.allowMissing) {
        throw Error("Manual cleanup branch changed or has later work");
      }
      const checkedOut = await worktreeForBranch(r.projectRoot, r.branch);
      if (checkedOut && !workspaces.some(w => samePath(w.projectRoot, checkedOut))) {
        const taskRoot = path.join(this.taskWorktreesRoot, taskId);
        const expectedRoot = path.join(taskRoot, taskRepositoryKey(r.projectRoot));
        const absent = await lstat(checkedOut).then(() => false, error => {
          if (error.code === "ENOENT") return true;
          throw error;
        });
        const parent = await lstat(taskRoot).catch(error => { if (error.code === "ENOENT") return null; throw error; });
        const anchor = parent ? taskRoot : this.taskWorktreesRoot;
        const anchorInfo = parent ?? await lstat(anchor);
        if (!absent || !samePath(checkedOut, expectedRoot) || !anchorInfo.isDirectory() || anchorInfo.isSymbolicLink()
            || !samePath(await realpath(anchor), anchor)) throw Error("Manual cleanup branch is checked out in a foreign worktree");
        // Only this Task's exact missing registered path. Native Git removes its
        // registration; no global prune, force removal or guessed legacy path.
        staleWorktrees.push({ projectRoot: checkedOut, repositoryRoot: r.projectRoot, branch: r.branch, headCommit: head });
      }
    }
    return { references, staleWorktrees };
  }

  async archiveCleanupPreview(task, { retainArtifacts = false, registeredProjectRoot = null } = {}) {
    const id = normalizedTaskId(task.id);
    const root = path.join(this.taskWorktreesRoot, id);
    const missing = error => { if (error.code === "ENOENT") return null; throw error; };
    const rootStat = await lstat(root).catch(missing);
    const opaqueRoot = rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink());
    const entries = rootStat && !opaqueRoot ? await readdir(root) : [];
    const custody = this.#claimNamespace(id);
    const workspaces = opaqueRoot ? [] : await this.describe(id);
    const artifacts = [];
    if (opaqueRoot) artifacts.push({ kind: "path", path: root });
    for (const entry of entries.sort()) artifacts.push({ kind: "path", path: path.join(root, entry) });
    const addBranch = (repositoryRoot, name, headCommit) => {
      if (name && !artifacts.some(item => item.kind === "branch" && samePath(item.repositoryRoot, repositoryRoot) && item.name === name)) {
        artifacts.push({ kind: "branch", repositoryRoot, name, headCommit });
      }
    };
    for (const workspace of workspaces) {
      if (!artifacts.some(item => item.path && samePath(item.path, workspace.projectRoot))) {
        artifacts.push({ kind: "path", path: workspace.projectRoot });
      }
      addBranch(workspace.repositoryRoot, workspace.branch, workspace.headCommit);
    }
    let safe = !opaqueRoot && !custody && entries.length === workspaces.length;
    const references = task.gitReferences ?? [];
    const registered = registeredProjectRoot ? await repositoryRoot(registeredProjectRoot).catch(() => null) : null;
    const repositories = new Set([registered, ...workspaces.map(w => w.repositoryRoot)].filter(Boolean));
    for (const repository of repositories) {
      const registrations = parseWorktrees(await runGit(["worktree", "list", "--porcelain"], { cwd: repository }));
      const managedRoot = path.join(root, taskRepositoryKey(repository));
      const missingRegistration = registrations.find(w => samePath(w.path, managedRoot)
        && !workspaces.some(live => samePath(live.projectRoot, w.path)));
      if (missingRegistration) {
        const present = await lstat(missingRegistration.path).catch(missing);
        artifacts.push({ kind: present ? "path" : "worktree_registration",
          path: missingRegistration.path, repositoryRoot: repository });
        if (missingRegistration.branchRef?.startsWith("refs/heads/")) {
          const branch = missingRegistration.branchRef.slice("refs/heads/".length);
          const head = await gitMaybe(["rev-parse", "--verify", missingRegistration.branchRef + "^{commit}"], { cwd: repository });
          if (head) addBranch(repository, branch, head);
        }
        safe = false;
      }
      const ownedBranches = new Set([taskBranchName(id, repository), taskBranchName(id, repository, task.taskNumber)]);
      for (const branch of ownedBranches) {
        if (workspaces.some(w => samePath(w.repositoryRoot, repository) && w.branch === branch)
            || references.some(r => samePath(r.projectRoot, repository) && r.branch === branch)) continue;
        const head = await gitMaybe(["rev-parse", "--verify", "refs/heads/" + branch + "^{commit}"], { cwd: repository });
        if (!head) continue;
        addBranch(repository, branch, head);
        const checkout = registrations.find(w => w.branchRef === "refs/heads/" + branch)?.path;
        if (checkout) artifacts.push({ kind: await lstat(checkout).catch(missing) ? "path" : "worktree_registration",
          path: checkout, repositoryRoot: repository });
        safe = false;
      }
    }
    for (const reference of references) {
      const repository = canonicalPath(reference.projectRoot);
      const branch = reference.branch;
      const owner = await repositoryRoot(repository).catch(() => null);
      if (!owner || !samePath(owner, repository)) {
        artifacts.push({ kind: "unverified_repository", path: repository, name: branch ?? null });
        safe = false;
        continue;
      }
      const head = branch ? await gitMaybe(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], { cwd: repository }) : null;
      if (head && head !== reference.resultCommit) safe = false;
      if (head) {
        addBranch(repository, branch, head);
        const checkout = await worktreeForBranch(repository, branch);
        if (checkout && !workspaces.some(w => samePath(checkout, w.projectRoot))) {
          if (await lstat(checkout).catch(missing)) artifacts.push({ kind: "path", path: checkout });
          else artifacts.push({ kind: "worktree_registration", path: checkout, repositoryRoot: repository });
          safe = false;
        }
      }
      if (branch !== taskBranchName(id, repository)
          && !(isTaskNumberBranch(task.taskNumber) && branch === task.taskNumber)) safe = false;
      const repoKey = taskRepositoryKey(repository);
      const internalRefs = [this.#custodyBaseRef(id, repoKey), this.#custodyResultRef(id, repoKey),
        taskLegacyAdoptionRef(id, repoKey), this.#releaseWaitRef(id, repository),
        ...await taskUpstreamAdoptionRefs(repository, id, repoKey)];
      for (const name of internalRefs) {
        const headCommit = await gitMaybe(["rev-parse", "--verify", name], { cwd: repository });
        if (headCommit) artifacts.push({ kind: "ref", repositoryRoot: repository, name, headCommit });
      }
    }
    for (const workspace of workspaces) {
      const owner = await this.managedRepositoryRoot(workspace.projectRoot, { taskId: id, taskNumber: task.taskNumber });
      if (!owner || !samePath(owner, workspace.repositoryRoot)
          || !references.some(r => samePath(r.projectRoot, owner) && r.branch === workspace.branch)) safe = false;
    }
    const options = { gitReferences: references, squashAbsorbedBy: task.squashAbsorbedBy, archiveTaskNumber: task.taskNumber ?? "" };
    const cleanup = safe && references.length && !retainArtifacts ? await this.cleanupPreview(id, options) : null;
    const allowed = cleanup && !cleanup.dirty && !cleanup.unpublished.length && !cleanup.retainedIgnored.length;
    if (allowed) return { cleanup, remainingArtifacts: [] };
    for (const workspace of workspaces) {
      const status = await runGit(["diff", "--name-only", "-z", "HEAD"], { cwd: workspace.projectRoot });
      const untracked = await runGit(["ls-files", "--others", "--exclude-standard", "--directory", "--no-empty-directory", "-z"],
        { cwd: workspace.projectRoot });
      const ignored = await runGit(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory", "-z"],
        { cwd: workspace.projectRoot });
      for (const relative of [status, untracked, ignored].flatMap(value => value.split("\0")).filter(Boolean).sort()) {
        artifacts.push({ kind: "path", path: path.join(workspace.projectRoot, relative) });
      }
    }
    const unique = new Map(artifacts.map(item => [JSON.stringify(item), item]));
    return { cleanup: null, remainingArtifacts: [...unique.values()] };
  }

  async cleanupPreview(taskId, { gitReferences = [], squashAbsorbedBy = null, publishedDelivery = null, manualCleanup = null,
    archiveTaskNumber = null, confirmedDelete = null } = {}) {
    const id = normalizedTaskId(taskId);
    if (this.#claimNamespace(id)) {
      throw new Error("Task cleanup blocked: independent custody history/WIP requires its artifact owner's verified retirement");
    }
    if (confirmedDelete) await assertPlainIsolationPath(path.join(this.taskWorktreesRoot, id));
    const workspaces = await this.describe(id, { omitWorktrees: confirmedDelete?.startedWorktrees });
    if (archiveTaskNumber !== null) {
      for (const reference of gitReferences) {
        if (reference.branch !== taskBranchName(id, reference.projectRoot)
            && !(isTaskNumberBranch(archiveTaskNumber) && reference.branch === archiveTaskNumber)) {
          throw new Error("Archive branch ownership changed");
        }
      }
      for (const workspace of workspaces) {
        const owner = await this.managedRepositoryRoot(workspace.projectRoot, { taskId: id, taskNumber: archiveTaskNumber });
        if (!owner || !samePath(owner, workspace.repositoryRoot)
            || !gitReferences.some(ref => samePath(ref.projectRoot, owner) && ref.branch === workspace.branch)) {
          throw new Error("Archive worktree ownership changed");
        }
      }
    }
    const delivery = publishedDelivery ? await this.#checkedPublishedDelivery(id, publishedDelivery, workspaces, gitReferences) : null;
    const manual = manualCleanup ? await this.#checkedManualCleanup(id, manualCleanup, workspaces, gitReferences) : null;
    // This is an artifact cleanup pin, never a fabricated Task/Integrate reference.
    const cleanupReferences = manual ? manual.references.filter(r => r.artifactOnly)
      : delivery && !gitReferences.length ? [{ projectRoot: delivery.source.repositoryRoot,
        branch: delivery.source.branch, resultCommit: delivery.source.headCommit, artifactOnly: true }] : [];
    // A clean Git status excludes ignored data. Native worktree remove can
    // discard that data even without --force, so it is a separate cleanup pin.
    for (const workspace of workspaces) {
      workspace.ignoredPaths = String(await runGit([
        "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory", "-z",
      ], { cwd: workspace.projectRoot })).split("\0").filter(Boolean);
    }
    const references = [];
    const publication = await this.readPublication();
    const publishedRepositories = publicationStateRepositories(publication ?? {});
    let squashTransfer = null;
    try {
      const candidate = squashAbsorbedBy
        ? normalizedTaskSquashTransfer(squashAbsorbedBy)
        : null;
      if (candidate?.source.taskId === id) squashTransfer = candidate;
    } catch { squashTransfer = null; }
    for (const reference of [...gitReferences, ...cleanupReferences]) {
      const repoRoot = canonicalPath(reference.projectRoot);
      const resultCommit = String(reference.resultCommit ?? "").trim();
      let published = false;
      const remoteRevision = await gitMaybe([
        "rev-parse", "--verify", "refs/remotes/origin/main^{commit}",
      ], { cwd: repoRoot });
      const repositoryPublication = publishedRepositories.find(entry => samePath(entry.root, repoRoot));
      // A multi-repository publication's top-level revision belongs to only one
      // repository. Later origin work does not unpublish the recorded ancestor.
      const durableRevision = String(repositoryPublication?.revision
        ?? (publishedRepositories.length ? "" : publication?.revision) ?? "").trim();
      const durableGeneration = String(publication?.generation ?? "").trim();
      const publishedRevision = manual ? manualCleanup.input.revision : delivery ? publishedDelivery.publication.revision
        : (durableGeneration && durableRevision && remoteRevision
          && (durableRevision === remoteRevision || await gitMaybe([
            "merge-base", "--is-ancestor", durableRevision, remoteRevision,
          ], { cwd: repoRoot }) !== null) ? durableRevision : null);
      if (publishedRevision && resultCommit && await gitMaybe([
        "merge-base", "--is-ancestor", resultCommit, publishedRevision,
      ], { cwd: repoRoot }) !== null) published = true;
      const transferredPublished = Boolean(
        squashTransfer
        && samePath(squashTransfer.projectRoot, repoRoot)
        && squashTransfer.source.resultCommit === resultCommit
        && publishedRevision
        && await gitMaybe([
          "merge-base", "--is-ancestor", squashTransfer.survivor.resultCommit, publishedRevision,
        ], { cwd: repoRoot }) !== null,
      );
      if (transferredPublished) published = true;
      if (delivery && resultCommit === delivery.source.headCommit) published = true;
      if (manual) published = true; // Exact result/head containment was verified in the bound published ODB.
      const branch = String(reference.branch ?? "").trim();
      const branchHeadCommit = branch ? await gitMaybe([
        "rev-parse", "--verify", `refs/heads/${branch}^{commit}`,
      ], { cwd: repoRoot }) : null;
      if (archiveTaskNumber !== null && branchHeadCommit && branchHeadCommit !== resultCommit) {
        throw new Error("Archive branch HEAD changed");
      }
      const branchPublished = !branchHeadCommit
        || Boolean(manual)
        || Boolean(delivery && branchHeadCommit === delivery.source.headCommit)
        || (transferredPublished && branchHeadCommit === squashTransfer.source.resultCommit)
        || Boolean(publishedRevision && await gitMaybe([
          "merge-base", "--is-ancestor", branchHeadCommit, publishedRevision,
        ], { cwd: repoRoot }) !== null);
      references.push({
        ...reference,
        projectRoot: repoRoot,
        resultCommit,
        published,
        publishedRevision,
        publicationGeneration: manual ? null : delivery ? publishedDelivery.publication.generation : publishedRevision ? durableGeneration : null,
        branchHeadCommit,
        branchPublished,
        ...(transferredPublished ? { publishedBySquashTransfer: squashTransfer.transferHash } : {}),
      });
    }
    const unpublishedWorktrees = [];
    for (const workspace of workspaces) {
      const reference = references.find((item) => samePath(item.projectRoot, workspace.repositoryRoot)
        && item.branch === workspace.branch);
      const transferredWorktree = reference?.publishedBySquashTransfer
        && workspace.headCommit === squashTransfer?.source.resultCommit;
      if (!reference?.publishedRevision || (!manual && !delivery && !transferredWorktree && await gitMaybe([
        "merge-base", "--is-ancestor", workspace.headCommit, reference.publishedRevision,
      ], { cwd: workspace.repositoryRoot }) === null)) {
        unpublishedWorktrees.push({ ...workspace, reason: "current worktree head is not published" });
      }
    }
    const deleting = [];
    for (const workspace of workspaces) {
      deleting.push(
        { kind: "worktree", path: workspace.projectRoot },
        { kind: "branch", name: workspace.branch, repositoryRoot: workspace.repositoryRoot },
        { kind: "base_ref", name: this.#custodyBaseRef(id, workspace.repositoryKey), repositoryRoot: workspace.repositoryRoot },
        { kind: "result_ref", name: this.#custodyResultRef(id, workspace.repositoryKey), repositoryRoot: workspace.repositoryRoot },
        { kind: "adoption_ref", name: taskLegacyAdoptionRef(id, workspace.repositoryKey), repositoryRoot: workspace.repositoryRoot },
      );
      for (const name of await taskUpstreamAdoptionRefs(
        workspace.repositoryRoot, id, workspace.repositoryKey,
      )) deleting.push({ kind: "upstream_adoption_ref", name, repositoryRoot: workspace.repositoryRoot });
      const waitRef = this.#releaseWaitRef(id, workspace.repositoryRoot);
      if (await gitMaybe(["rev-parse", "--verify", waitRef], { cwd: workspace.repositoryRoot })) {
        deleting.push({ kind: "release_wait_ref", name: waitRef, repositoryRoot: workspace.repositoryRoot });
      }
    }
    for (const reference of references) {
      const repoKey = taskRepositoryKey(reference.projectRoot);
      if (reference.branch) deleting.push({ kind: "branch", name: reference.branch, repositoryRoot: reference.projectRoot });
      deleting.push(
        { kind: "base_ref", name: this.#custodyBaseRef(id, repoKey), repositoryRoot: reference.projectRoot },
        { kind: "result_ref", name: this.#custodyResultRef(id, repoKey), repositoryRoot: reference.projectRoot },
        { kind: "adoption_ref", name: taskLegacyAdoptionRef(id, repoKey), repositoryRoot: reference.projectRoot },
      );
      for (const name of await taskUpstreamAdoptionRefs(reference.projectRoot, id, repoKey)) {
        deleting.push({ kind: "upstream_adoption_ref", name, repositoryRoot: reference.projectRoot });
      }
      const waitRef = this.#releaseWaitRef(id, reference.projectRoot);
      if (await gitMaybe(["rev-parse", "--verify", waitRef], { cwd: reference.projectRoot })) {
        deleting.push({ kind: "release_wait_ref", name: waitRef, repositoryRoot: reference.projectRoot });
      }
    }
    for (const stale of manual?.staleWorktrees ?? []) deleting.push({ kind: "worktree_registration", ...stale });
    const uniqueDeleting = [...new Map(deleting.map((item) => [
      `${item.kind}\0${item.repositoryRoot ?? ""}\0${item.path ?? item.name ?? ""}`, item,
    ])).values()];
    return {
      taskId: id,
      workspaces,
      gitReferences: references.filter(r => !r.artifactOnly),
      ...(delivery ? { publishedCleanupReferences: references.filter(r => r.artifactOnly), publishedDelivery } : {}),
      ...(manual ? { publishedCleanupReferences: references.filter(r => r.artifactOnly), manualCleanup,
        manualDelivery: manualCleanup.source.manualDelivery, staleWorktrees: manual.staleWorktrees } : {}),
      dirty: workspaces.some((item) => item.dirty),
      retainedIgnored: confirmedDelete ? [] : workspaces.filter(item => item.ignoredPaths.length)
        .map(item => ({ projectRoot: item.projectRoot, paths: item.ignoredPaths })),
      ...(confirmedDelete ? { deleteWorktreeContents: true } : {}),
      unpublished: [...references.filter((item) => !item.published || !item.branchPublished), ...unpublishedWorktrees],
      deleting: uniqueDeleting,
      ...(squashTransfer ? { squashTransfer } : {}),
    };
  }

  async confirmedDeleteResumePreviewOwned(params = {}) {
    const { task, prior, preservedFiles, startedWorktrees = [], lease } = params;
    await requiredGuardLease(lease).assertOwned();
    const cleanupReferences = [...task.gitReferences];
    for (const w of prior.workspaces) if (!cleanupReferences.some(r => samePath(r.projectRoot, w.repositoryRoot) && r.branch === w.branch)) {
      cleanupReferences.push({ projectRoot: w.repositoryRoot, branch: w.branch, resultCommit: w.headCommit, cleanupOnly: true });
    }
    const confirmedDelete = prior.deleteWorktreeContents ? { taskNumber: task.taskNumber, startedWorktrees } : null;
    for (const pin of startedWorktrees) {
      if (!confirmedDelete || !prior.workspaces.some(w => samePath(w.projectRoot, pin.projectRoot)
          && samePath(w.repositoryRoot, pin.repositoryRoot) && w.branch === pin.branch && w.headCommit === pin.headCommit)) {
        throw Error("Original Delete worktree is outside the confirmed plan");
      }
      const remaining = await deleteDirectoryIdentity(pin.projectRoot);
      if (remaining) {
        if (JSON.stringify(remaining) !== JSON.stringify(pin.directoryIdentity)) throw Error("Task Delete directory identity changed");
        await assertDeleteRegistration(pin);
        await assertDeleteAdmin(pin);
      }
    }
    const cleanup = await this.cleanupPreview(task.id, {
      gitReferences: cleanupReferences, squashAbsorbedBy: task.squashAbsorbedBy, confirmedDelete,
    });
    const withoutIgnored = value => { const { ignoredPaths, ...rest } = value; return rest; };
    const refPin = r => JSON.stringify([r.projectRoot, r.branch, r.resultCommit]);
    if (cleanup.retainedIgnored.length || cleanup.workspaces.some(w => !prior.workspaces.some(p =>
      JSON.stringify(withoutIgnored(w)) === JSON.stringify(withoutIgnored(p))
      && (!confirmedDelete || w.ignoredPaths.every(item => p.ignoredPaths.includes(item)))))
        || cleanup.deleting.some(d => !prior.deleting.some(p => JSON.stringify(d) === JSON.stringify(p)))
        || cleanup.gitReferences.some(r => ![...prior.gitReferences, ...prior.workspaces.map(w => ({
          projectRoot: w.repositoryRoot, branch: w.branch, resultCommit: w.headCommit, branchHeadCommit: w.headCommit,
        }))].some(p => refPin(p) === refPin(r)
          && (!r.branchHeadCommit || r.branchHeadCommit === p.branchHeadCommit)))) throw Error("Original Delete source or remaining artifacts changed");
    await verifyCleanupPreservation({ allowedWorkspaces: prior.workspaces, workspaces: cleanup.workspaces, files: preservedFiles,
      git: (cwd, args, options = {}) => runGit(args, { cwd, ...options }) });
    await requiredGuardLease(lease).assertOwned();
    return cleanup;
  }

  async cleanup(taskId, options = {}) {
    return this.withTaskLock(taskId, (lease) => this.cleanupOwned(taskId, { ...options, lease }));
  }

  async #removeConfirmedDeleteWorktree(pin, lease) {
    await assertDeleteRegistration(pin);
    await assertDeleteAdmin(pin);
    const remaining = await deleteDirectoryIdentity(pin.projectRoot);
    if (remaining) {
      if (JSON.stringify(remaining) !== JSON.stringify(pin.directoryIdentity)) throw Error("Task Delete directory identity changed");
      await lease.assertOwned();
      // Git for Windows follows directory junctions during recursive removal.
      await rm(pin.projectRoot, { recursive: true });
    }
    await assertMissingDeleteWorktree(pin.projectRoot);
  }

  async #legacyCloseIntegrateCaptures(id, repositories) {
    const captures = new Set();
    for (const repository of repositories) {
      const prefix = path.join(this.dataDir, "task-native-integrations", id, taskRepositoryKey(repository));
      await assertPlainIsolationPath(prefix);
      const entries = await readdir(prefix, { withFileTypes: true }).catch(error => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      for (const entry of entries) {
        if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/u.test(entry.name)) continue;
        const record = JSON.parse(await readFile(path.join(prefix, entry.name), "utf8"));
        if (record?.version !== 1 || record.kind !== "native-task-integration-v1"
            || record.taskScopedCapture || record.ordinaryGitObjects
            || record.snapshot?.taskId !== id || !samePath(record.snapshot.repositoryRoot, repository)
            || path.basename(this.#nativeIntegrationFile(id, repository, record.operationId)) !== entry.name) continue;
        const { root, identity } = this.#nativeIntegrationStaging(record);
        await assertPlainIsolationPath(root);
        const state = await readFile(path.join(root, "merge.json"), "utf8").then(JSON.parse, error => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (state && JSON.stringify(state.identity) !== JSON.stringify(identity)) {
          throw Error("Legacy Integrate capture belongs to a different original");
        }
        captures.add(path.basename(root));
      }
    }
    return [...captures];
  }

  async planCloseArtifactsOwned(task, { registeredProjectRoot, lease } = {}) {
    await requiredGuardLease(lease).assertOwned();
    const id = normalizedTaskId(task.id);
    await this.#assertNoProcessTreeGuard(id);
    const root = path.join(this.taskWorktreesRoot, id);
    const missing = error => {
      if (error.code === "ENOENT") return null;
      throw error;
    };
    const plainDirectory = async directory => {
      const info = await lstat(directory).catch(missing);
      if (!info) return false;
      if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(directory), directory)) {
        throw Error("Task cleanup path is not its managed directory");
      }
      return true;
    };

    const present = await plainDirectory(root);
    const repositories = new Set((task.gitReferences ?? []).map(ref => canonicalPath(ref.projectRoot)));
    if (registeredProjectRoot) {
      const registered = await repositoryIdentityFromPath(registeredProjectRoot);
      if (await lstat(path.join(registered, ".git")).catch(missing)) repositories.add(registered);
    }
    if (present) {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[a-f0-9]{12}$/u.test(entry.name)) continue;
        const directory = path.join(root, entry.name);
        if (!await plainDirectory(directory) || !await lstat(path.join(directory, ".git")).catch(missing)) continue;
        const repository = await repositoryRoot(directory);
        if (taskRepositoryKey(repository) !== entry.name) throw Error("Task worktree points to a different repository");
        repositories.add(repository);
      }
    }
    return { repositories: [...repositories], legacyIntegrateCaptures: await this.#legacyCloseIntegrateCaptures(id, repositories) };
  }

  async #isOwnedCloseWorktreeAlias({ linked, checkout, repository, lease }) {
    // Older Git registrations can retain an installation-root junction above the managed suffix.
    const suffix = path.relative(this.dataDir, checkout);
    const aliasRoot = path.resolve(linked, ...suffix.split(path.sep).map(() => ".."));
    if (path.relative(path.join(aliasRoot, suffix), linked) !== "") return false;
    const physicalRoot = await realpath(aliasRoot);
    if (path.relative(this.dataDir, physicalRoot) !== "") {
      throw Error("Registered Task worktree belongs to another installation path");
    }
    await assertPlainIsolationPath(checkout);
    const git = (cwd, args) => this.#runOwned(args, { cwd, lease });
    if (path.relative(checkout, await realpath(linked)) !== ""
        || !(await lstat(path.join(checkout, ".git"))).isFile()) {
      throw Error("Registered Task worktree no longer matches its physical checkout");
    }
    const common = (await git(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
    const admin = (await git(checkout, ["rev-parse", "--absolute-git-dir"])).trim();
    if (path.relative(path.join(common, "worktrees"), path.dirname(admin)) !== "") {
      throw Error("Task checkout does not own the registered Git worktree");
    }
    await assertPlainIsolationPath(admin);
    const registration = path.join(admin, "gitdir");
    if (!(await lstat(registration)).isFile()
        || path.relative(path.join(linked, ".git"), (await readFile(registration, "utf8")).trim()) !== "") {
      throw Error("Task checkout does not own the registered Git worktree");
    }
    return true;
  }

  async closedWorktreeDestination(repository, { identity = null, legacyCommit = null, closedAtMs = null } = {}) {
    const physical = await plainGitRepositoryIdentity(repository);
    if (!physical || (identity && JSON.stringify(physical) !== JSON.stringify(identity))) return null;
    if (!identity && (!/^[a-f0-9]{40}$/u.test(legacyCommit ?? "") || !Number.isSafeInteger(closedAtMs)
        || [physical.root, physical.admin].some(entry => {
          const birth = BigInt(entry.birthtimeNs);
          return birth <= 0n || birth / 1_000_000n > BigInt(closedAtMs);
        }))) return null;
    const git = args => gitMaybe(args, { cwd: repository, timeoutMs: 3_000 });
    const roots = await git(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
    const [checkout, admin] = roots?.split(/\r?\n/u) ?? [];
    if (!checkout || !admin || path.relative(repository, checkout) !== ""
        || path.relative(path.join(repository, ".git"), admin) !== "") return null;
    // Historical Close receipts lack file IDs. Only the registered primary checkout's
    // published lineage can establish continuity for an already closed legacy worktree.
    if (!identity && await git(["merge-base", "--is-ancestor", legacyCommit, "refs/heads/main"]) === null) return null;
    const current = await plainGitRepositoryIdentity(repository);
    return JSON.stringify(current) === JSON.stringify(physical) ? physical : null;
  }

  async removeClosedTaskArtifactsOwned(task, { targets, lease } = {}) {
    await requiredGuardLease(lease).assertOwned();
    const id = normalizedTaskId(task.id);
    await this.#assertNoProcessTreeGuard(id);
    const root = path.join(this.taskWorktreesRoot, id);
    const missing = error => {
      if (error.code === "ENOENT") return null;
      throw error;
    };
    const plainDirectory = async directory => {
      const info = await lstat(directory).catch(missing);
      if (!info) return false;
      if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(directory), directory)) {
        throw Error("Task cleanup path is not its managed directory");
      }
      return true;
    };
    const removed = { worktrees: [], branches: [], repositoryIdentities: [] };
    await plainDirectory(root);
    for (const repository of targets.repositories) {
      if (!await lstat(repository).catch(missing)) continue;
      const key = taskRepositoryKey(repository);
      const directory = path.join(root, key);
      const branches = new Set([taskBranchName(id, repository), taskBranchName(id, repository, task.taskNumber)]);
      await this.#withDevLock(repository, lease, async owner => {
        await this.#assertRepositoryProcessTreeClear(repository);
        const registrations = parseWorktrees(await this.#runOwned(["worktree", "list", "--porcelain"], { cwd: repository, lease: owner }));
        for (const registration of registrations) {
          const linked = path.resolve(registration.path);
          const leaf = path.basename(linked);
          const parent = path.basename(path.dirname(linked));
          let checkout = directory;
          if (/^[a-f0-9]{24}$/u.test(parent) && leaf === "repository") {
            checkout = path.join(root, "accept", key, parent, leaf);
          } else if (/^[a-f0-9]{24}$/u.test(parent) && /^[a-f0-9]{16}$/u.test(leaf)) {
            checkout = path.join(root, "rebase", key, parent, leaf);
          }
          if (path.relative(checkout, linked) === "") {
            await assertPlainIsolationPath(checkout);
          } else if (!await this.#isOwnedCloseWorktreeAlias({ linked, checkout, repository, lease: owner })) {
            continue;
          }
          // Use the verified registration path. Git's repair command also visits unrelated worktrees.
          const repositoryIdentity = samePath(checkout, directory) ? await plainGitRepositoryIdentity(repository) : null;
          await this.#runOwned(["worktree", "remove", "--force", "--force", "--", linked], {
            cwd: repository, lease: owner, timeoutMs: 120_000,
          });
          removed.worktrees.push(checkout);
          if (repositoryIdentity) removed.repositoryIdentities.push({ repository, identity: repositoryIdentity });
        }
        for (const branch of branches) {
          if (!await branchExists(repository, branch)) continue;
          await this.#runOwned(["branch", "-D", "--", branch], { cwd: repository, lease: owner });
          removed.branches.push({ repository, branch });
        }
        const refs = [taskBaseRef(id, key), taskResultRef(id, key), taskLegacyAdoptionRef(id, key),
          this.#releaseWaitRef(id, repository)];
        const rebaseRefs = await this.#runOwned(["for-each-ref", "--format=%(refname)", taskRebaseRefPrefix(id, key)],
          { cwd: repository, lease: owner });
        refs.push(...rebaseRefs.split("\n").filter(Boolean));
        await this.#runOwned(["update-ref", "--stdin"], {
          cwd: repository, lease: owner, input: refs.map(ref => "delete " + ref + "\n").join(""),
        });
      });
    }
    await lease.assertOwned();
    for (const captureId of targets.legacyIntegrateCaptures ?? []) {
      if (!/^[a-f0-9]{24}$/u.test(captureId)) throw Error("Invalid legacy Integrate capture ID");
      const capture = path.join(this.dataDir, "task-native-merges", captureId);
      const checkout = path.join(capture, "repository");
      if (await plainDirectory(checkout)) {
        await rm(checkout, { recursive: true });
        removed.worktrees.push(checkout);
      }
      const bundle = path.join(capture, "source.bundle");
      await assertPlainIsolationPath(capture);
      await rm(bundle, { force: true });
    }
    const custody = this.#claimNamespace(id);
    if (custody && await plainDirectory(path.dirname(custody.namespace.root))) {
      // The deterministic custody directory is a private repository of this Task.
      await rm(path.dirname(custody.namespace.root), { recursive: true });
      removed.worktrees.push(custody.namespace.root);
    }
    if (await plainDirectory(root)) await rm(root, { recursive: true });
    return removed;
  }

  async cleanupOwned(taskId, {
    allowDirty = false, requirePublished = false, gitReferences = [], squashAbsorbedBy = null,
    expectedPreview = null, lease = null, publishedDelivery = null, preservation = null, manualCleanup = null,
    archiveTaskNumber = null, confirmedDelete = null,
  } = {}) {
    await requiredGuardLease(lease).assertOwned();
    const id = normalizedTaskId(taskId);
    await this.#assertNoProcessTreeGuard(id);
    const root = path.join(this.taskWorktreesRoot, id);
    if (!pathInside(this.taskWorktreesRoot, root)) throw new Error("Task worktree cleanup escaped its managed root");
    if (publishedDelivery) {
      const state = this.#publishedDeliveryProofs.get(publishedDelivery);
      if (!state || state.taskId !== id) throw Error("Missing direct cleanup owner");
      state.allowMissing = true; // Caller has durably admitted this exact cleanup.
    }
    if (manualCleanup) {
      const state = this.#manualCleanupProofs.get(manualCleanup);
      if (!state) throw Error("Missing manual cleanup owner");
      state.allowMissing = true; // Only after the caller persisted the original cleanup intent.
    }
    const previewOptions = { gitReferences, squashAbsorbedBy, publishedDelivery, manualCleanup, archiveTaskNumber, confirmedDelete };
    const preview = await this.cleanupPreview(id, previewOptions);
    if (expectedPreview) {
      const expectedPublication = JSON.stringify((expectedPreview.gitReferences ?? []).map((item) => ({
        projectRoot: item.projectRoot,
        resultCommit: item.resultCommit,
        publishedRevision: item.publishedRevision,
        publicationGeneration: item.publicationGeneration,
      })));
      const actualPublication = JSON.stringify((preview.gitReferences ?? []).map((item) => ({
        projectRoot: item.projectRoot,
        resultCommit: item.resultCommit,
        publishedRevision: item.publishedRevision,
        publicationGeneration: item.publicationGeneration,
      })));
      if (actualPublication !== expectedPublication) {
        throw new Error("Task cleanup blocked: durable publication generation changed after confirmation");
      }
    }
    const workspaces = preview.workspaces;
    if (preview.retainedIgnored.length) {
      throw new Error("Task cleanup blocked: ignored local data requires its artifact owner's verified retirement");
    }
    if (!allowDirty && preview.dirty) throw new Error("Task cleanup blocked: managed worktree is dirty");
    if (requirePublished && preview.unpublished.length) {
      throw new Error("Task cleanup blocked: exact result or current branch/worktree head is not contained in published main");
    }
    const repositoryEvidence = (value, repoRoot) => ({
      workspaces: value.workspaces.filter((item) => samePath(item.repositoryRoot, repoRoot)),
      gitReferences: value.gitReferences.filter((item) => samePath(item.projectRoot, repoRoot)),
      deleting: value.deleting.filter((item) => item.repositoryRoot && samePath(item.repositoryRoot, repoRoot)),
      ...(manualCleanup ? { staleWorktrees: value.staleWorktrees.filter(item => samePath(item.repositoryRoot, repoRoot)) } : {}),
    });
    const assertCurrentRepository = async (repoRoot) => {
      const current = await this.cleanupPreview(id, previewOptions);
      if (JSON.stringify(repositoryEvidence(current, repoRoot)) !== JSON.stringify(repositoryEvidence(preview, repoRoot))) {
        throw new Error("Task cleanup blocked: branch or worktree changed after confirmation");
      }
      if (preservation) await verifyCleanupPreservation({ allowedWorkspaces: preservation.workspaces,
        workspaces: current.workspaces, files: preservation.files, git: (cwd, args, options = {}) => runGit(args, { cwd, ...options }) });
    };
    if (expectedPreview && JSON.stringify(expectedPreview) !== JSON.stringify(preview)) {
      throw new Error("Task cleanup blocked: branch or worktree changed after confirmation");
    }
    if (confirmedDelete) {
      for (const workspace of workspaces) await assertDeleteRegistration(workspace);
    }
    const cleanedRepositories = new Set();
    for (const workspace of workspaces) {
      await lease.assertOwned();
      if (!pathInside(root, workspace.projectRoot)) throw new Error("Task worktree is outside its managed Task root");
      const repoRoot = await repositoryRoot(workspace.projectRoot);
      const repoKey = taskRepositoryKey(repoRoot);
      await this.#withClearDevLock(repoRoot, lease, async (ownedLease) => {
        await assertCurrentRepository(repoRoot);
        if (confirmedDelete) {
          await assertPlainIsolationPath(workspace.projectRoot);
          const repository = await this.managedRepositoryRoot(workspace.projectRoot, { taskId: id, taskNumber: confirmedDelete.taskNumber });
          if (!repository || !samePath(repository, repoRoot)) {
            throw new Error("Task Delete worktree ownership changed");
          }
          await assertDeleteRegistration(workspace);
          const [adminPath, commonPath] = await Promise.all([
            runGit(["rev-parse", "--absolute-git-dir"], { cwd: workspace.projectRoot }),
            runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: workspace.projectRoot }),
          ]);
          if (!samePath(path.dirname(adminPath), path.join(commonPath, "worktrees"))) throw Error("Task Delete Git administration directory changed");
          const pin = {
            projectRoot: workspace.projectRoot, repositoryRoot: repoRoot, branch: workspace.branch, headCommit: workspace.headCommit,
            directoryIdentity: await deleteDirectoryIdentity(workspace.projectRoot), adminPath,
            adminIdentity: await deleteDirectoryIdentity(adminPath),
          };
          if (!pin.directoryIdentity) throw Error("Task Delete directory identity changed");
          await assertDeleteAdmin(pin);
          await ownedLease.assertOwned();
          await confirmedDelete.recordWorktree(pin);
          await this.#removeConfirmedDeleteWorktree(pin, ownedLease);
        }
        await this.#runOwned(["worktree", "remove", ...(allowDirty && !confirmedDelete ? ["--force"] : []), workspace.projectRoot], {
          cwd: repoRoot, timeoutMs: 120_000, lease: ownedLease,
        });
        await ownedLease.assertOwned();
        if (await branchExists(repoRoot, workspace.branch)) {
          if (await worktreeForBranch(repoRoot, workspace.branch)) throw new Error("Task cleanup blocked: branch is still checked out");
          await this.#runOwned(["update-ref", "-d", `refs/heads/${workspace.branch}`, workspace.headCommit], { cwd: repoRoot, lease: ownedLease });
        }
        await this.#runOwned(["update-ref", "-d", this.#custodyBaseRef(id, workspace.repositoryKey)], {
          cwd: repoRoot, lease: ownedLease,
        });
        await this.#runOwned(["update-ref", "-d", this.#custodyResultRef(id, workspace.repositoryKey)], {
          cwd: repoRoot, lease: ownedLease,
        });
        await this.#runOwned(["update-ref", "-d", taskLegacyAdoptionRef(id, workspace.repositoryKey)], {
          cwd: repoRoot, lease: ownedLease,
        });
        await this.#runOwned(["update-ref", "-d", this.#releaseWaitRef(id, repoRoot)], { cwd: repoRoot, lease: ownedLease });
        for (const name of await taskUpstreamAdoptionRefs(repoRoot, id, workspace.repositoryKey)) {
          await this.#runOwned(["update-ref", "-d", name], { cwd: repoRoot, lease: ownedLease });
        }
      });
      cleanedRepositories.add(repoKey);
    }
    for (const reference of [...gitReferences, ...(preview.publishedCleanupReferences ?? [])]) {
      const repoRoot = canonicalPath(reference.projectRoot);
      const repoKey = taskRepositoryKey(repoRoot);
      if (cleanedRepositories.has(repoKey)) continue;
      await lease.assertOwned();
      const branch = String(reference.branch ?? "").trim();
      await this.#withClearDevLock(repoRoot, lease, async (ownedLease) => {
        await assertCurrentRepository(repoRoot);
        const stale = preview.staleWorktrees?.find(item => samePath(item.repositoryRoot, repoRoot) && item.branch === branch);
        if (stale) await this.#runOwned(["worktree", "remove", stale.projectRoot], { cwd: repoRoot, lease: ownedLease });
        if (branch && await branchExists(repoRoot, branch)) {
          const expectedHead = [...preview.gitReferences, ...(preview.publishedCleanupReferences ?? [])].find((item) => samePath(item.projectRoot, repoRoot) && item.branch === branch)?.branchHeadCommit;
          if (!expectedHead) throw new Error("Task cleanup blocked: branch appeared after confirmation");
          const registered = await worktreeForBranch(repoRoot, branch);
          const started = confirmedDelete?.startedWorktrees?.find(w => samePath(w.repositoryRoot, repoRoot) && w.branch === branch);
          if (!registered && started) await assertMissingDeleteWorktree(started.projectRoot);
          if (registered) {
            const prior = confirmedDelete?.priorWorkspaces?.find(w => samePath(w.repositoryRoot, repoRoot)
              && w.branch === branch && w.headCommit === expectedHead && samePath(w.projectRoot, registered));
            if (!prior || !pathInside(root, prior.projectRoot)) throw new Error("Task cleanup blocked: branch is still checked out");
            if (started) await this.#removeConfirmedDeleteWorktree(started, ownedLease);
            else {
              await assertMissingDeleteWorktree(prior.projectRoot);
              await assertDeleteRegistration(prior);
            }
            await this.#runOwned(["worktree", "remove", prior.projectRoot], {
              cwd: repoRoot, timeoutMs: 120_000, lease: ownedLease,
            });
          }
          await this.#runOwned(["update-ref", "-d", `refs/heads/${branch}`, expectedHead], { cwd: repoRoot, lease: ownedLease });
        }
        await this.#runOwned(["update-ref", "-d", this.#custodyBaseRef(id, repoKey)], {
          cwd: repoRoot, lease: ownedLease,
        });
        await this.#runOwned(["update-ref", "-d", this.#custodyResultRef(id, repoKey)], {
          cwd: repoRoot, lease: ownedLease,
        });
        await this.#runOwned(["update-ref", "-d", taskLegacyAdoptionRef(id, repoKey)], {
          cwd: repoRoot, lease: ownedLease,
        });
        await this.#runOwned(["update-ref", "-d", this.#releaseWaitRef(id, repoRoot)], { cwd: repoRoot, lease: ownedLease });
        for (const name of await taskUpstreamAdoptionRefs(repoRoot, id, repoKey)) {
          await this.#runOwned(["update-ref", "-d", name], { cwd: repoRoot, lease: ownedLease });
        }
      });
    }
    await lease.assertOwned();
    // Only known owned worktrees were removed above. Never sweep an unexpected
    // directory, detached checkout or late file together with the parent.
    await rmdir(root).catch((error) => { if (error.code !== "ENOENT") throw error; });
    return { taskId: id, removed: workspaces.length, preview };
  }
}
