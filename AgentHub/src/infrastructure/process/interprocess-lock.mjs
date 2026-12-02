import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, mkdir, open, readFile, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { measureTaskOperation, measureTaskOperationAwait, recordTaskOperationTiming,
  taskOperationTimingIdentity } from "./task-operation-timing.mjs";
import { prepareWindowsLockDirectoryPublisher } from "./windows-lock-directory-publication.mjs";
import { taskOperationExecution } from "./task-operation-interruption-context.mjs";

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const RELEASE_RETRY_DELAYS_MS = [0, 10, 25, 50, 100, 200];
const TRANSIENT_LOCK_ERROR_CODES = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);
const inProcessLocks = new Map();
// Read-only, call-scoped observations of this producer's actual directories.
// No names, ages or foreign on-disk owner claims grant this capability.
const ownedDirectories = new Set();
const directoryObservers = new Set();
const leaseAssertionScope = new AsyncLocalStorage();

export async function assertInterprocessLeasesOwned(...leases) {
  // This composition owns one fresh observation per concurrently checked
  // lease. Join the complete set even when one assertion fails.
  const check = () => Promise.allSettled([...new Set(leases)].map(async lease => lease.assertOwned()));
  const results = await (leaseAssertionScope.getStore() ? check() : leaseAssertionScope.run(new Map(), check));
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
}

function observeOwnedDirectory(file) {
  let resolveIdentity;
  const record = { file, removed: false, pending: null,
    identity: new Promise(resolve => { resolveIdentity = resolve; }) };
  ownedDirectories.add(record);
  for (const observer of directoryObservers) observer(record);
  return { record, identify: resolveIdentity,
    forget: () => ownedDirectories.delete(record) };
}

// Only live support inspection uses this. The stopped inventory does not.
export async function observeInterprocessLockDirectories(operation) {
  const observed = new Map();
  const remember = record => {
    const records = observed.get(record.file) ?? [];
    records.push(record);
    observed.set(record.file, records);
  };
  for (const record of ownedDirectories) remember(record);
  directoryObservers.add(remember);
  try {
    return await operation(async file => {
      const records = observed.get(file) ?? [];
      if (!records.length) return false;
      for (const record of records) {
        const expected = await record.identity;
        if (!expected) continue;
        try {
          const actual = await lstat(file, { bigint: true });
          if (actual.isDirectory() && !actual.isSymbolicLink()
              && sameFileIdentity(expected, actual)) return true;
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
          // Join only the exact producer mutation already underway, not a
          // retry or a competing filesystem effect. Unknown remains refusal.
          await record.pending;
          if (record.removed) {
            // Removal evidence belongs to the old object. The awaited native
            // reply cannot classify a new object now occupying its pathname.
            try { await lstat(file, { bigint: true }); }
            catch (freshError) {
              if (freshError?.code === "ENOENT") return true;
              throw freshError;
            }
            throw new Error("Maintenance observed lock directory identity changed");
          }
          throw error;
        }
      }
      throw new Error("Maintenance observed lock directory identity changed");
    });
  } finally { directoryObservers.delete(remember); }
}
async function abortable(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  let abort;
  const interrupted = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([promise, interrupted]); }
  finally { signal.removeEventListener("abort", abort); }
}
const PROCESS_INSTANCE_ID = randomUUID();
const admissionTimeouts = new WeakMap();

// Only acquire can issue this evidence. A matching error code/message is not
// proof that the protected operation was never entered.
export function interprocessLockAdmissionTimeoutPath(error) {
  return admissionTimeouts.get(error) ?? null;
}

async function acquireInProcessLock(lockPath, signal) {
  let state = inProcessLocks.get(lockPath);
  if (!state) {
    state = { pending: 0, tail: Promise.resolve() };
    inProcessLocks.set(lockPath, state);
  }
  const previous = state.tail.catch(() => {});
  let releaseTurn;
  const turn = new Promise((resolve) => { releaseTurn = resolve; });
  state.tail = previous.then(() => turn);
  state.pending += 1;
  try {
    const resourceKey = createHash("sha256").update(lockPath).digest("hex");
    recordTaskOperationTiming("lock-local-wait", { resourceKey, holder: state.holder ?? null,
      processId: process.pid, processInstanceId: PROCESS_INSTANCE_ID });
    await measureTaskOperation("lock-local-acquire", () => abortable(previous, signal), { resourceKey });
    state.holder = taskOperationTimingIdentity();
  }
  catch (error) { state.pending -= 1; releaseTurn(); if (!state.pending) inProcessLocks.delete(lockPath); throw error; }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.pending -= 1;
    state.holder = null;
    releaseTurn();
    if (state.pending === 0 && inProcessLocks.get(lockPath) === state) {
      inProcessLocks.delete(lockPath);
    }
  };
}

function defaultProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function ownerFileName(token) {
  const digest = createHash("sha256").update(String(token)).digest("hex");
  return `owner-${digest}.json`;
}

function ownerPayload(value, extra = {}) {
  return `${JSON.stringify({
    token: value.token,
    pid: value.pid,
    processInstanceId: value.processInstanceId,
    ...(value.operationId ? { operationId: value.operationId } : {}),
    createdAt: value.createdAt,
    leaseExpiresAt: value.leaseExpiresAt,
    ...extra,
  })}\n`;
}

async function readOwner(lockPath, held = null) {
  try {
    const entries = await measureTaskOperationAwait("lock-owner-readdir-await", () => readdir(lockPath));
    const candidates = entries.filter((entry) => entry === "owner.json" || /^owner-[a-f0-9]{64}\.json$/u.test(entry));
    if (candidates.length === 0) {
      return entries.length === 0 ? null : { unresolved: true };
    }
    if (candidates.length !== 1) return { unresolved: true };
    const fileName = candidates[0];
    const ownerPath = path.join(lockPath, fileName);
    const value = JSON.parse(await measureTaskOperationAwait("lock-owner-read-await",
      () => held?.owner?.fileName === fileName ? readHeldOwner(ownerPath, held) : readFile(ownerPath, "utf8")));
    const token = String(value?.token ?? "");
    const format = fileName === "owner.json" ? "legacy" : "token";
    if (!token || (format === "token" && ownerFileName(token) !== fileName)) {
      return { unresolved: true };
    }
    return {
      token,
      pid: Number(value?.pid),
      createdAt: Number(value?.createdAt),
      processInstanceId: String(value?.processInstanceId ?? ""),
      operationId: typeof value?.operationId === "string" ? value.operationId : null,
      leaseExpiresAt: Number(value?.leaseExpiresAt),
      releasedAt: value?.releasedAt == null ? Number.NaN : Number(value.releasedAt),
      fileName,
      ownerPath,
      format,
    };
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    if (error instanceof SyntaxError) return { unresolved: true };
    if (["EPERM", "EACCES", "EBUSY"].includes(error?.code)) return { unresolved: true };
    throw error;
  }
}

async function readHeldOwner(ownerPath, { handle, fileIdentity, initialOwnerBytes }) {
  if (handle && fileIdentity?.ino) {
    // The existing open Windows handle saves reopening, sizing and closing
    // the tiny immutable owner file. Read from offset zero on every fence.
    // The canonical entry must still name that file, even if the old handle
    // remains readable after the directory or entry is moved.
    const buffer = Buffer.alloc(initialOwnerBytes + 1);
    const [read, entry] = await Promise.allSettled([
      handle.read(buffer, 0, buffer.length, 0),
      lstat(ownerPath, { bigint: true }),
    ]);
    if (read.status === "fulfilled" && entry.status === "fulfilled"
        && entry.value.isFile() && sameFileIdentity(fileIdentity, entry.value)
        && entry.value.size === BigInt(read.value.bytesRead) && read.value.bytesRead < buffer.length) {
      return buffer.toString("utf8", 0, read.value.bytesRead);
    }
  }
  // A replaced, extended or nonstandard entry keeps the canonical reader's
  // original ownership, release-marker and error semantics.
  return readFile(ownerPath, "utf8");
}

function sameOwnerIdentity(expected, actual) {
  return Boolean(
    expected
    && actual
    && !actual.unresolved
    && actual.token === expected.token
    && actual.pid === expected.pid
    && actual.processInstanceId === expected.processInstanceId
    && actual.fileName === expected.fileName,
  );
}

function sameOwner(expected, actual) {
  return sameOwnerIdentity(expected, actual) && !Number.isFinite(actual.releasedAt);
}

async function renewLease(lockPath, token, _staleMs, ownership = null) {
  const expected = ownership?.owner ?? { token };
  const owner = await readOwner(lockPath, ownership);
  if (ownership?.owner) return sameOwner(expected, owner);
  return owner?.token === token && !owner?.unresolved && !Number.isFinite(owner?.releasedAt);
}

async function markReleased(ownership) {
  if (!ownership?.handle) return;
  const releasedAt = Date.now();
  const bytes = Buffer.from(ownerPayload(ownership.owner, { releasedAt }), "utf8");
  await ownership.handle.write(bytes, 0, bytes.length, 0);
  await ownership.handle.truncate(bytes.length);
  await ownership.handle.sync();
  ownership.owner.releasedAt = releasedAt;
}

async function closeOwnership(ownership) {
  if (!ownership?.handle) return;
  const handle = ownership.handle;
  ownership.handle = null;
  await handle.close();
}

async function removeOwnedEntry(lockPath, owner, {
  removeOwnerPath = (value) => rm(value, { force: false }),
  removeLockDirectory = rmdir,
  retryDelaysMs = RELEASE_RETRY_DELAYS_MS,
  wait = delay,
  throwOnFailure = false,
  directoryObservation = null,
} = {}) {
  if (owner?.format !== "token" || !owner.ownerPath) return false;
  const removal = await retryTransientLockOperation(
    () => removeOwnerPath(owner.ownerPath),
    { retryDelaysMs, wait },
  );
  if (!removal.completed) {
    if (throwOnFailure) throw removal.error;
    return false;
  }
  if (removal.missing) return false;
  const directoryRemoval = retryTransientLockOperation(
    () => removeLockDirectory(lockPath),
    { retryDelaysMs, wait },
  );
  const observedRemoval = directoryRemoval.then(removed => {
    if (directoryObservation && removed.completed && !removed.missing) directoryObservation.record.removed = true;
  });
  if (directoryObservation) directoryObservation.record.pending = observedRemoval;
  // The same derived promise is both observed and joined on every path,
  // including an unexpected rejection reported by the existing release owner.
  await observedRemoval;
  return true;
}

async function processIdentityState(owner, {
  isProcessAlive = defaultProcessAlive,
  processInstanceId = PROCESS_INSTANCE_ID,
  processIdentityState: inspectIdentity = null,
} = {}) {
  if (Number.isFinite(owner?.releasedAt)) return "released";
  if (typeof inspectIdentity === "function") {
    const inspected = await inspectIdentity(owner);
    if (["alive", "dead", "mismatch", "unknown"].includes(inspected)) return inspected;
  }
  if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) return "unknown";
  if (!isProcessAlive(owner.pid)) return "dead";
  if (owner.pid === process.pid
      && owner.processInstanceId
      && owner.processInstanceId !== processInstanceId) {
    return "mismatch";
  }
  // A live PID whose exact start identity cannot be inspected is deliberately
  // treated as live/unknown. Age or a missed heartbeat can never steal it.
  return "alive";
}

export async function readInterprocessLockStatus(target, options = {}) {
  const lockPath = `${target}.lock`;
  const owner = await readOwner(lockPath);
  if (!owner) return { target, lockPath, status: "available", owner: null };
  if (owner.unresolved) return { target, lockPath, status: "unknown", owner: null };
  const identityState = await processIdentityState(owner, options);
  return {
    target,
    lockPath,
    status: ["dead", "mismatch", "released"].includes(identityState) ? "recoverable" : "held",
    owner: {
      pid: owner.pid,
      processInstanceId: owner.processInstanceId,
      createdAt: owner.createdAt,
      identityState,
      ownerIdHash: createHash("sha256").update(`${lockPath}:${owner.token}`).digest("hex"),
    },
  };
}

async function observeManualLock(target, options) {
  const lockPath = `${target}.lock`;
  const readEntry = file => lstat(file, { bigint: true }).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const unknown = { target, lockPath, status: "unknown", owner: null, selection: null };
  const directory = await readEntry(lockPath);
  if (!directory) return { ...unknown, status: "available" };
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.ino <= 0n) return unknown;
  const entries = await readdir(lockPath).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (entries.length !== 1 || !/^(?:owner|owner-[a-f0-9]{64})\.json$/u.test(entries[0])) return unknown;
  const file = path.join(lockPath, entries[0]);
  const entry = await readEntry(file);
  if (!entry?.isFile() || entry.isSymbolicLink() || entry.ino <= 0n) return unknown;
  const owner = await readOwner(lockPath);
  if (!owner || owner.unresolved || owner.ownerPath !== file) return unknown;
  const state = await processIdentityState(owner, {
    processIdentityState: inspectManualProcessState,
    ...options,
  });
  const currentDirectory = await readEntry(lockPath);
  const currentEntry = await readEntry(file);
  if (!sameFileIdentity(directory, currentDirectory) || !sameFileIdentity(entry, currentEntry)
      || directory.birthtimeNs !== currentDirectory.birthtimeNs || entry.birthtimeNs !== currentEntry.birthtimeNs
      || !sameOwnerIdentity(owner, await readOwner(lockPath))) return unknown;
  const selection = createHash("sha256").update(JSON.stringify([
    lockPath, owner.token, owner.pid, owner.processInstanceId, owner.operationId,
    ...[directory, entry].flatMap(info => [info.dev, info.ino, info.birthtimeNs].map(String)),
  ])).digest("hex");
  return {
    target, lockPath, selection, directory, entry, ownerRecord: owner,
    status: ["dead", "mismatch", "released"].includes(state) ? "recoverable" : state === "unknown" ? "unknown" : "held",
    owner: { pid: owner.pid, processInstanceId: owner.processInstanceId, operationId: owner.operationId,
      createdAt: owner.createdAt, identityState: state },
  };
}

function inspectManualProcessState({ pid, processInstanceId }) {
  if (!Number.isSafeInteger(pid) || pid < 1) return "unknown";
  if (pid === process.pid && processInstanceId && processInstanceId !== PROCESS_INSTANCE_ID) return "mismatch";
  try { process.kill(pid, 0); return "alive"; }
  catch (error) {
    if (error?.code === "ESRCH") return "dead";
    return error?.code === "EPERM" ? "alive" : "unknown";
  }
}

function manualLockProjection({ target, lockPath, status, selection, owner }) {
  return { target, lockPath, status, selection, owner };
}

export async function inspectManualInterprocessLock(target, options = {}) {
  return manualLockProjection(await observeManualLock(target, options));
}

export async function retireManualInterprocessLock(target, selection, options = {}) {
  if (!/^[a-f0-9]{64}$/u.test(selection ?? "")) throw new TypeError("Exact lock selection is required");
  const original = await observeManualLock(target, options);
  const result = async disposition => ({ disposition, lock: await inspectManualInterprocessLock(target, options) });
  if (original.selection !== selection) return result("selection-changed");
  if (original.status !== "recoverable") return result(original.status);
  const inspectBeforeEffect = async () => {
    const current = await observeManualLock(target, options);
    if (current.selection !== selection || current.status !== "recoverable") {
      throw Object.assign(new Error("Lock selection changed before retirement"), { code: "LOCK_SELECTION_CHANGED" });
    }
  };
  try {
    const retired = await retireStaleLock(original.lockPath, original.ownerRecord, {
      ...options, retryDelaysMs: [0], identityState: original.owner.identityState,
      moveLegacyLock: async (from, to) => { await inspectBeforeEffect(); await rename(from, to); },
      removeLegacyLock: async () => {}, // Preserve the original legacy owner as recovery evidence.
      removeOwnerPath: async file => { await inspectBeforeEffect(); await rm(file, { force: false }); },
      removeLockDirectory: async directory => {
        const current = await lstat(directory, { bigint: true });
        if (sameFileIdentity(original.directory, current) && original.directory.birthtimeNs === current.birthtimeNs) {
          await rmdir(directory);
        }
      },
    });
    return result(retired ? "original-retired" : "unknown");
  } catch (error) {
    if (error?.code === "LOCK_SELECTION_CHANGED") return result("selection-changed");
    throw error;
  }
}

function sameFileIdentity(expected, actual) {
  return expected?.dev === actual?.dev && expected?.ino === actual?.ino;
}

async function createOwnership(lockPath, token, staleMs, processInstanceId, publisher) {
  const fileName = ownerFileName(token);
  const ownerPath = path.join(lockPath, fileName);
  const owner = {
    token, pid: process.pid, processInstanceId,
    operationId: taskOperationTimingIdentity()?.operationId,
    createdAt: Date.now(), leaseExpiresAt: Date.now() + staleMs,
    fileName, ownerPath, format: "token",
  };
  const windows = process.platform === "win32";
  const readyPath = windows ? `${lockPath}.ready-${randomUUID()}` : lockPath;
  const staged = windows ? observeOwnedDirectory(readyPath) : null;
  let published = null;
  const readyOwnerPath = path.join(readyPath, fileName);
  let handle, preparedDirectory, preparedFile;
  let createdOwner = false;
  try {
    if (windows) {
      await mkdir(readyPath);
      preparedDirectory = await lstat(readyPath, { bigint: true });
      staged.identify(preparedDirectory.isDirectory() && !preparedDirectory.isSymbolicLink() ? preparedDirectory : null);
    }
    handle = await open(readyOwnerPath, "wx", 0o600);
    createdOwner = true;
    if (windows) preparedFile = await handle.stat({ bigint: true });
    await handle.writeFile(ownerPayload(owner), "utf8");
    await handle.sync();
    if (windows) {
      // Windows cannot move a directory with this descendant handle open.
      // The fixed native mode publishes without replacement; fs.rename cannot.
      await handle.close();
      handle = null;
      const [directory, entry] = await Promise.all([
        lstat(readyPath, { bigint: true }), lstat(readyOwnerPath, { bigint: true }),
      ]);
      if (!directory.isDirectory() || !entry.isFile()
          || !sameFileIdentity(preparedDirectory, directory) || !sameFileIdentity(preparedFile, entry)) {
        throw new Error("Interprocess lock staging identity changed before publication");
      }
      let publicationError = null;
      published = observeOwnedDirectory(lockPath);
      published.identify(preparedDirectory);
      let settlePublication;
      staged.record.pending = new Promise(resolve => { settlePublication = resolve; });
      try {
        try {
          await measureTaskOperation("lock-native-publish", () => publisher.publish(readyPath, lockPath), { detail: true });
        }
        catch (error) {
          if (error?.code === "EEXIST") throw error;
          // A lost native reply is not a no-effect receipt. Read this exact
          // prepared object's effect; never invoke the native mutation again.
          publicationError = error;
        }
        try {
          if (publicationError) {
            const remainingReady = await lstat(readyPath).catch(error => {
              if (error?.code === "ENOENT") return null;
              throw error;
            });
            if (remainingReady) throw publicationError;
          }
          handle = await open(ownerPath, "r+");
          const [file, directory, entry] = await Promise.all([
            handle.stat({ bigint: true }), lstat(lockPath, { bigint: true }), lstat(ownerPath, { bigint: true }),
          ]);
          if (!file.isFile() || !directory.isDirectory() || !entry.isFile()
              || !sameFileIdentity(preparedFile, file) || !sameFileIdentity(preparedDirectory, directory)
              || !sameFileIdentity(file, entry)
              || await handle.readFile("utf8") !== ownerPayload(owner)
              || !sameOwner(owner, await readOwner(lockPath))) {
            throw new Error("Interprocess lock publication identity changed before ownership");
          }
          staged.record.removed = true;
        } catch (error) {
          throw publicationError ?? error;
        }
      } finally { settlePublication(); }
    }
    return { lockPath, token, owner, handle, fileIdentity: preparedFile,
      initialOwnerBytes: Buffer.byteLength(ownerPayload(owner)), directoryObservation: published };
  } catch (error) {
    staged?.identify(null);
    published?.forget();
    await handle?.close().catch(() => {});
    if (!windows) {
      if (createdOwner) await rm(ownerPath, { force: true }).catch(() => {});
    } else {
      // Never target canonical, a replacement ready directory or a foreign
      // entry during cleanup. A crash may retain an owned ready sibling.
      const directory = await lstat(readyPath, { bigint: true }).catch(() => null);
      if (directory?.isDirectory() && sameFileIdentity(preparedDirectory, directory)) {
        const entry = await lstat(readyOwnerPath, { bigint: true }).catch(() => null);
        if (entry?.isFile() && sameFileIdentity(preparedFile, entry)) {
          await rm(readyOwnerPath, { force: false }).catch(() => {});
        }
        const current = await lstat(readyPath, { bigint: true }).catch(() => null);
        if (current?.isDirectory() && sameFileIdentity(preparedDirectory, current)) {
          const removal = rmdir(readyPath);
          staged.record.pending = removal.catch(() => {});
          await removal.then(() => { staged.record.removed = true; }, () => {});
        }
      }
    }
    throw error;
  } finally {
    staged?.forget();
  }
}

async function retireStaleLock(lockPath, owner, options = {}) {
  if (!owner) {
    try {
      await rmdir(lockPath);
      return true;
    } catch (error) {
      if (["ENOENT", "ENOTEMPTY", "EEXIST", "EPERM", "EACCES", "EBUSY"].includes(error?.code)) return false;
      throw error;
    }
  }
  if (owner.unresolved) {
    return null;
  }
  if (owner.format === "legacy") {
    if (!["dead", "mismatch", "released"].includes(options.identityState)) return null;
    const current = await readOwner(lockPath);
    if (!sameOwnerIdentity(owner, current)) return false;
    const quarantinePath = `${lockPath}.legacy-retired-${randomUUID()}`;
    const moveLegacyLock = options.moveLegacyLock ?? rename;
    const removeLegacyLock = options.removeLegacyLock
      ?? ((value) => rm(value, { recursive: true, force: false }));
    const moved = await retryTransientLockOperation(
      () => moveLegacyLock(lockPath, quarantinePath),
      { retryDelaysMs: options.retryDelaysMs, wait: options.wait },
    );
    if (!moved.completed || moved.missing) return false;
    const quarantinedOwner = await readOwner(quarantinePath);
    const quarantinedIdentity = quarantinedOwner && !quarantinedOwner.unresolved
      ? await processIdentityState(quarantinedOwner, options)
      : "unknown";
    if (!sameOwnerIdentity(owner, quarantinedOwner)
        || !["dead", "mismatch", "released"].includes(quarantinedIdentity)) {
      const restored = await retryTransientLockOperation(
        () => rename(quarantinePath, lockPath),
        { retryDelaysMs: options.retryDelaysMs, wait: options.wait },
      );
      if (!restored.completed) {
        throw new Error(`Legacy interprocess lock changed during quarantine; operator recovery required: ${lockPath}`);
      }
      return false;
    }
    const removed = await retryTransientLockOperation(
      () => removeLegacyLock(quarantinePath),
      { retryDelaysMs: options.retryDelaysMs, wait: options.wait },
    );
    if (!removed.completed) {
      throw new Error(`Cannot remove quarantined legacy interprocess lock: ${quarantinePath}`);
    }
    return true;
  }
  if (owner.format !== "token") return null;
  return removeOwnedEntry(lockPath, owner, options);
}

async function retryTransientLockOperation(operation, {
  retryDelaysMs = RELEASE_RETRY_DELAYS_MS,
  wait = delay,
} = {}) {
  let lastError = null;
  for (const retryDelayMs of retryDelaysMs) {
    if (retryDelayMs > 0) await wait(retryDelayMs);
    try {
      await operation();
      return { completed: true, missing: false };
    } catch (error) {
      if (error?.code === "ENOENT") return { completed: true, missing: true };
      if (!TRANSIENT_LOCK_ERROR_CODES.has(error?.code)) throw error;
      lastError = error;
    }
  }
  return { completed: false, missing: false, error: lastError };
}

export async function releaseInterprocessLock(lockPath, token, {
  ownership = null,
  beforeOwnerRemove = null,
  removeOwnerPath,
  removeLockDirectory,
  retryDelaysMs = RELEASE_RETRY_DELAYS_MS,
  wait = delay,
} = {}) {
  const held = ownership?.token === token ? ownership : null;
  try {
    const owner = await readOwner(lockPath);
    const expected = held?.owner ?? owner;
    if (!expected || expected.unresolved || expected.token !== token || !sameOwner(expected, owner)) {
      await closeOwnership(held).catch(() => {});
      return false;
    }
    try {
      await markReleased(held);
    } finally {
      await closeOwnership(held);
    }
    await beforeOwnerRemove?.({ lockPath, owner: expected });
    return await removeOwnedEntry(lockPath, expected, {
      removeOwnerPath,
      removeLockDirectory,
      retryDelaysMs,
      wait,
      throwOnFailure: true,
      directoryObservation: held?.directoryObservation,
    });
  } finally { held?.directoryObservation?.forget(); }
}

async function acquire(lockPath, {
  timeoutMs = 30_000,
  retryDelayMs = 25,
  staleMs = 60_000,
  ownerlessStaleMs = Math.min(staleMs, 2_000),
  isProcessAlive = defaultProcessAlive,
  tokenFactory = randomUUID,
  processInstanceId = PROCESS_INSTANCE_ID,
  processIdentityState: inspectProcessIdentity = null,
  quarantine = retireStaleLock,
  moveLegacyLock = rename,
  removeLegacyLock = null,
  signal = null,
} = {}, publisher = null) {
  const deadline = Date.now() + timeoutMs;
  const token = tokenFactory();
  let observedContention = false;
  for (;;) {
    signal?.throwIfAborted();
    try {
      await mkdir(path.dirname(lockPath), { recursive: true });
      if (process.platform !== "win32") await mkdir(lockPath);
      return await createOwnership(lockPath, token, staleMs, processInstanceId, publisher);
    } catch (error) {
      const contention = ["EEXIST", "EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]
        .includes(error?.code);
      if (!contention) throw error;
      if (error?.code !== "EEXIST") {
        if (Date.now() >= deadline) throw error;
        await delay(retryDelayMs);
        continue;
      }
      const owner = await readOwner(lockPath);
      if (!observedContention && taskOperationTimingIdentity()) {
        observedContention = true;
        const native = owner && !owner.unresolved && publisher?.inspectProcess
          ? await publisher.inspectProcess(owner.pid) : null;
        const current = await readOwner(lockPath);
        const stable = owner && !owner.unresolved && current && !current.unresolved
          && sameOwnerIdentity(owner, current);
        recordTaskOperationTiming("lock-native-holder", {
          resourceKey: createHash("sha256").update(lockPath).digest("hex"),
          ownerIdHash: stable ? createHash("sha256").update(`${lockPath}:${owner.token}`).digest("hex") : null,
          processId: stable ? owner.pid : null,
          processInstanceId: stable ? owner.processInstanceId : null,
          native: stable ? native : null,
          stable: Boolean(stable),
        }, { critical: true });
      }
      const info = owner ? null : await stat(lockPath).catch(() => null);
      const ageMs = owner
        ? Date.now() - Number(owner.createdAt ?? 0)
        : Date.now() - Number(info?.mtimeMs ?? Date.now());
      // Legacy and non-Windows mkdir-then-owner publication has a two-step
      // window. Its ownerless directory retains the same mtime grace; Windows
      // now publishes only a complete owner directory without replacement.
      // Recovery never relies on age once a durable owner identity exists.
      const identityState = owner && !owner.unresolved
        ? await processIdentityState(owner, {
            isProcessAlive,
            processInstanceId,
            processIdentityState: inspectProcessIdentity,
          })
        : "unknown";
      const canRecover = owner
        ? ["dead", "mismatch", "released"].includes(identityState)
        : ageMs >= ownerlessStaleMs;
      if (canRecover) {
        const quarantined = await quarantine(lockPath, owner, {
          retryDelaysMs: [0],
          wait: delay,
          identityState,
          isProcessAlive,
          processInstanceId,
          processIdentityState: inspectProcessIdentity,
          moveLegacyLock,
          removeLegacyLock,
        });
        if (!quarantined) {
          if (Date.now() >= deadline) {
            throw new Error(`Cannot quarantine stale interprocess lock before deadline: ${lockPath}`);
          }
          await delay(retryDelayMs);
        }
        continue;
      }
      if (Date.now() >= deadline) {
        const error = new Error(`Timed out waiting for interprocess lock: ${lockPath}`);
        error.code = "INTERPROCESS_LOCK_ADMISSION_TIMEOUT";
        admissionTimeouts.set(error, lockPath);
        throw error;
      }
      await delay(retryDelayMs);
    }
  }
}

export async function withInterprocessLocks(paths, operation, options = {}) {
  const taskExecution = taskOperationExecution();
  options = { ...options, signal: options.signal ?? taskExecution?.signal };
  options.signal?.throwIfAborted();
  const lockPaths = [...new Set(paths.filter(Boolean).map((value) => `${value}.lock`))].sort();
  // Bootstrap has no dependency on these locks and is outside admission wait.
  const publisher = process.platform === "win32" && lockPaths.length
    ? await measureTaskOperation("lock-native-bootstrap", prepareWindowsLockDirectoryPublisher, { detail: true }) : null;
  options.signal?.throwIfAborted();
  const waitStartedAt = performance.now();
  const localReleases = [];
  const acquired = [];
  let heartbeat = null;
  const renewals = new Set();
  const leaseController = new AbortController();
  let leaseError = null;
  const loseLease = (error) => {
    if (leaseError) return;
    leaseError = error instanceof Error ? error : new Error(String(error));
    leaseController.abort(leaseError);
  };
  const verifyOwnership = async () => {
    if (leaseError) throw leaseError;
    const ownership = await Promise.all(acquired.map((record) => (
      renewLease(record.lockPath, record.token, 0, record)
    )));
    const lostIndex = ownership.findIndex((owned) => !owned);
    if (lostIndex >= 0) {
      loseLease(new Error(`interprocess lock durable ownership was lost: ${acquired[lostIndex].lockPath}`));
    }
    if (leaseError) throw leaseError;
  };
  const assertOwned = async () => {
    if (leaseError) throw leaseError;
    const pending = leaseAssertionScope.getStore();
    if (!pending) return verifyOwnership();
    const current = pending.get(verifyOwnership);
    if (current) return current;
    // Nested wrappers can check the same exact lease at the same time. Share
    // its in-flight read only inside this composed check, never a settled proof.
    const check = verifyOwnership();
    pending.set(verifyOwnership, check);
    try { return await check; }
    finally { pending.delete(verifyOwnership); }
  };
  try {
    const localTimeout = options.localWaitTimeoutMs == null ? null : AbortSignal.timeout(options.localWaitTimeoutMs);
    const localSignal = localTimeout && options.signal
      ? AbortSignal.any([localTimeout, options.signal]) : localTimeout ?? options.signal;
    for (const lockPath of lockPaths) {
      localReleases.push(await acquireInProcessLock(lockPath, localSignal));
    }
    for (const lockPath of lockPaths) {
      acquired.push(await measureTaskOperation("lock-native-acquire", () => acquire(lockPath, options, publisher)));
    }
    const staleMs = Math.max(500, Number(options.staleMs) || 60_000);
    const renew = typeof options.renewLease === "function" ? options.renewLease : renewLease;
    heartbeat = setInterval(() => {
      try { taskExecution?.assertExecuting(); }
      catch (error) { loseLease(error); return; }
      for (const record of acquired) {
        const renewal = Promise.resolve(renew(
          record.lockPath,
          record.token,
          staleMs,
          record,
        )).then((renewed) => {
          renewals.delete(renewal);
          if (!renewed) loseLease(new Error(`interprocess lock lease ownership was lost: ${record.lockPath}`));
        }, (error) => {
          renewals.delete(renewal);
          loseLease(new Error(
            `interprocess lock lease renewal failed for ${record.lockPath}: ${error.message}`,
          ));
        });
        renewals.add(renewal);
      }
    }, Math.max(100, Math.min(10_000, Math.floor(staleMs / 3))));
    heartbeat.unref?.();
    try {
      options.onAcquired?.({
        waitMs: Math.max(0, performance.now() - waitStartedAt),
        lockCount: lockPaths.length,
        owners: acquired.map(record => ({
          resourceKey: createHash("sha256").update(record.lockPath).digest("hex"),
          ownerIdHash: createHash("sha256").update(`${record.lockPath}:${record.token}`).digest("hex"),
          processId: process.pid, processInstanceId: PROCESS_INSTANCE_ID,
        })),
      });
    } catch {
      // Lock diagnostics are advisory and cannot change the protected operation.
    }
    const result = await operation({
      signal: options.signal ? AbortSignal.any([options.signal, leaseController.signal]) : leaseController.signal,
      assertOwned,
      ownerId: acquired.map(({ lockPath, token }) => `${lockPath}:${token}`).join("|"),
    });
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    await Promise.allSettled([...renewals]);
    await assertOwned();
    const releaseErrors = [];
    const releasing = acquired.splice(0).reverse();
    await Promise.all(releasing.map(async (record) => {
      try {
        const released = await releaseInterprocessLock(record.lockPath, record.token, {
          ...options,
          ownership: record,
        });
        if (!released) throw new Error(`interprocess lock ownership changed before release: ${record.lockPath}`);
      } catch (error) {
        releaseErrors.push({ lockPath: record.lockPath, error });
      }
    }));
    if (releaseErrors.length) {
      try { options.onReleaseError?.(releaseErrors); } catch {}
    }
    return result;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    await Promise.allSettled([...renewals]);
    try {
      const releasing = acquired.splice(0).reverse();
      await Promise.all(releasing.map(async (record) => {
        try {
          const released = await releaseInterprocessLock(record.lockPath, record.token, {
            ...options,
            ownership: record,
          });
          if (!released) throw new Error(`interprocess lock ownership changed before release: ${record.lockPath}`);
        } catch (error) {
          try { options.onReleaseError?.([{ lockPath: record.lockPath, error }]); } catch {}
        }
      }));
    } finally {
      localReleases.reverse().forEach((releaseLocal) => releaseLocal());
    }
  }
}
