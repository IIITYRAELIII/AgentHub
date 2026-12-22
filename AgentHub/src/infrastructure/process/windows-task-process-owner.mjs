import { access, readFile, rename, unlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { prepareWindowsLockDirectoryPublisher } from "./windows-lock-directory-publication.mjs";
import { measureTaskOperationAwait } from "./task-operation-timing.mjs";

let ownerIdentity;
const execute = promisify(execFile);
export const NAMED_WINDOWS_TASK_JOB = "named-windows-task-job-v1";

async function absoluteExecutable(executable, env) {
  if (path.isAbsolute(executable)) return executable;
  if (path.basename(executable) !== executable) throw new Error("Owned Windows executable must be absolute or on PATH");
  const environment = { ...process.env, ...env };
  const name = Object.keys(environment).findLast(key => key.toLowerCase() === "path");
  const file = path.extname(executable) ? executable : executable + ".exe";
  const candidates = [...new Set(String(environment[name] ?? "").split(path.delimiter)
    .map(entry => entry.trim().replace(/^"|"$/gu, ""))
    .filter(directory => path.isAbsolute(directory))
    .map(directory => path.join(directory, file)))];
  // Keep the first accessible PATH entry and resolve it afresh before each
  // launch. Group independent probes to avoid waiting on each missing entry.
  const batchSize = 12;
  for (let offset = 0; offset < candidates.length; offset += batchSize) {
    const batch = candidates.slice(offset, offset + batchSize);
    const found = await Promise.all(batch.map(candidate => access(candidate).then(() => true, () => false)));
    const index = found.indexOf(true);
    if (index >= 0) return batch[index];
  }
  throw new Error("Owned Windows executable was not found on PATH");
}

export async function prepareOwnedWindowsTaskProcess({ guardId, recordBase, protocol }, executable, args, { timeoutMs, env }) {
  const publisher = await prepareWindowsLockDirectoryPublisher();
  const owner = await (ownerIdentity ??= publisher.inspectProcess(process.pid).then(identity => {
    if (!identity?.alive) throw new Error("Windows task process owner identity is unavailable");
    return identity;
  }).catch(error => { ownerIdentity = null; throw error; }));
  const target = await measureTaskOperationAwait("git-native-executable-await", () => absoluteExecutable(executable, env));
  const binary = await measureTaskOperationAwait("git-native-binary-await", () => publisher.ownedTaskProcessExecutable());
  return {
    executable: binary,
    args: [protocol === NAMED_WINDOWS_TASK_JOB ? "--run-named-task-job" : "--run-owned-task-job",
      guardId, recordBase, String(owner.processId),
      owner.birthFileTime, String(timeoutMs ?? 0), target, ...args],
  };
}

export function requestOwnedWindowsTaskProcessStop({ recordBase }) {
  try { writeFileSync(recordBase + ".stop", "", { flag: "wx" }); }
  catch (error) { if (error?.code !== "EEXIST") throw error; }
}

function readJobRecord(recordBase, suffix) {
  return readFile(recordBase + suffix, "utf8").then(JSON.parse).catch(error => {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  });
}

export function ownsWindowsTaskLaunchPermit(guardId, permit) {
  return Boolean(permit && permit.version === 1 && permit.guardId === guardId && Object.keys(permit).length === 2);
}

export async function fenceOwnedWindowsTaskLaunch({ guardId, recordBase }) {
  const existing = await readJobRecord(recordBase, ".fenced");
  if (existing) return ownsWindowsTaskLaunchPermit(guardId, existing) ? existing : null;
  const permit = await readJobRecord(recordBase, ".permit");
  if (!ownsWindowsTaskLaunchPermit(guardId, permit)) return null;
  try {
    // The native resume path consumes the exact same source name. At most one
    // rename wins. Never recreate a missing permit from the guard or receipts.
    await rename(recordBase + ".permit", recordBase + ".fenced");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  const fenced = await readJobRecord(recordBase, ".fenced");
  return ownsWindowsTaskLaunchPermit(guardId, fenced) ? fenced : null;
}

export async function readOwnedWindowsTaskProcessProof({ guardId, recordBase }) {
  const [admitted, finished] = await Promise.all([".admitted", ".finished"].map(suffix => readJobRecord(recordBase, suffix)));
  return matchesWindowsTaskCompletion(guardId, admitted, finished) ? finished : null;
}

export async function stopLegacyWindowsTaskJob({ guardId, recordBase, protocol }, assertOwned) {
  if (process.platform !== "win32" || protocol !== undefined) return null;
  const [started, admitted] = await Promise.all([".started", ".admitted"].map(suffix => readJobRecord(recordBase, suffix)));
  if (!ownsWindowsTaskLaunchPermit(guardId, started) || !ownsWindowsTaskAdmission(guardId, admitted)) return null;
  await assertOwned();
  requestOwnedWindowsTaskProcessStop({ recordBase });
  // Only the original helper holds the anonymous Job. A stop request or a
  // wait deadline cannot settle the guard without its matching completion.
  const deadline = performance.now() + 2_000;
  do {
    const finished = await readJobRecord(recordBase, ".finished");
    if (matchesWindowsTaskCompletion(guardId, admitted, finished)) return finished;
    await delay(50);
  } while (performance.now() < deadline);
  return null;
}

export function ownsNamedWindowsTaskRetirement(guardId, proof) {
  return Boolean(proof?.version === 1 && proof.guardId === guardId && proof.activeProcesses === 0
    && ["drained", "absent"].includes(proof.state) && Object.keys(proof).length === 4);
}

export async function retireNamedWindowsTaskJob({ guardId, recordBase, protocol }, { idleOnly = false } = {}) {
  if (process.platform !== "win32" || protocol !== NAMED_WINDOWS_TASK_JOB) return null;
  const publisher = await prepareWindowsLockDirectoryPublisher();
  const executable = await publisher.ownedTaskProcessExecutable();
  // The recorder publishes the permit before the immutable guard. The owner
  // lease prevents another permit being issued for this guard, and the helper
  // must create the exact Job and a suspended process before consuming it.
  await rename(recordBase + ".permit", recordBase + ".retired").catch(error => {
    if (error?.code !== "ENOENT") throw error;
  });
  const args = ["--retire-named-task-job", guardId];
  if (idleOnly) args.push("--idle-only");
  const result = await execute(executable, args, {
    windowsHide: true, timeout: 12_000, maxBuffer: 4096,
  }).catch(error => {
    if (idleOnly && error.code === 3) {
      throw Object.assign(new Error("Windows Git Job ещё выполняется"), { code: "TASK_GIT_WINDOWS_JOB_ACTIVE" });
    }
    return null;
  });
  if (!result || result.stderr) return null;
  await publisher.ownedTaskProcessExecutable();
  const receipt = JSON.parse(result.stdout);
  return ownsNamedWindowsTaskRetirement(guardId, receipt) ? receipt : null;
}

function hasWindowsTaskJobIdentity(guardId, proof) {
  const pid = value => Number.isSafeInteger(value) && value > 0;
  const birth = value => typeof value === "string" && /^[1-9]\d{0,19}$/u.test(value);
  return Boolean(proof && proof.version === 1 && proof.guardId === guardId
    && pid(proof.parentPid) && pid(proof.rootPid)
    && birth(proof.parentBirth) && birth(proof.rootBirth));
}

function ownsWindowsTaskAdmission(guardId, proof) {
  return hasWindowsTaskJobIdentity(guardId, proof) && Object.keys(proof).length === 6;
}

function matchesWindowsTaskCompletion(guardId, admitted, finished) {
  return ownsWindowsTaskAdmission(guardId, admitted) && ownsWindowsTaskProcessProof(guardId, finished)
    && Object.keys(admitted).every(key => admitted[key] === finished[key]);
}

export function ownsWindowsTaskProcessProof(guardId, proof) {
  return hasWindowsTaskJobIdentity(guardId, proof)
    && proof.activeProcesses === 0 && Number.isSafeInteger(proof.exitCode)
    && proof.exitCode >= 0 && proof.exitCode <= 0xffffffff
    && ["completed", "cancelled", "owner-ended", "timed-out"].includes(proof.reason)
    && Object.keys(proof).length === 9;
}

export async function discardOwnedWindowsTaskProcessProof({ recordBase }) {
  await Promise.allSettled([".permit", ".started", ".fenced", ".retired", ".admitted", ".finished", ".stop"]
    .map(suffix => unlink(recordBase + suffix)));
}
