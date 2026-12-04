import { createHash, randomUUID } from "node:crypto";
import { createReadStream, linkSync, lstatSync, opendirSync, readlinkSync } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, rmdir, symlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { measureTaskOperation, recordTaskOperationTiming } from "../process/task-operation-timing.mjs";

const MARKER = ".agent-hub-task-dependencies.json";
export const DIRECTORY_INPUT = "owned-dependency-directories-v1";
const FILE_BATCH_SIZE = 16;
const MAX_RECOVERY_PROOF_BYTES = 64 * 1024 * 1024;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const physical = stat => ({ dev: String(stat.dev), ino: String(stat.ino), birthtimeMs: stat.birthtimeMs });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const unchangedFile = (before, after) => after?.isFile() && same(physical(before), physical(after))
  && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
const samePath = (left, right) => left !== null && path.relative(left, right) === "";
const missing = async file => lstat(file).then(() => false, e => { if (e.code === "ENOENT") return true; throw e; });
const fail = message => Object.assign(new Error(message), { code: "TASK_DEPENDENCY_INPUT_UNPROVEN" });
const evidencePath = file => process.platform === "win32" ? file.toLowerCase() : file;
async function plainRoot(root) {
  const stat = await lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(await realpath(root), root)) {
    throw fail("Dependency input path is not an owned plain directory");
  }
  return physical(stat);
}
async function exclusive(file, bytes) {
  const h = await open(file, "wx");
  try { await h.writeFile(bytes); await h.sync(); } finally { await h.close(); }
}

async function readRecoveryEvidence(file, maxBytes) {
  const entry = await lstat(file);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size > maxBytes) {
    throw fail("Retained dependency evidence is not a bounded local file");
  }
  const handle = await open(file, "r");
  try {
    const unchanged = stat => unchangedFile(entry, stat);
    if (!unchanged(await handle.stat())) throw fail("Retained dependency evidence changed before read");
    const bytes = Buffer.alloc(entry.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== bytes.length || !unchanged(await handle.stat()) || !unchanged(await lstat(file))) {
      throw fail("Retained dependency evidence changed during read");
    }
    return { file, bytes, entry };
  } finally { await handle.close(); }
}

async function publishRecoveredInput(file, bytes, assertCurrent) {
  if (Buffer.byteLength(bytes) > MAX_RECOVERY_PROOF_BYTES) throw fail("Dependency input proof exceeds its readback bound");
  const stage = await mkdtemp(path.join(path.dirname(file), "recover-"));
  const staged = path.join(stage, "input.json");
  try {
    await exclusive(staged, bytes);
    const stagedEntry = await lstat(staged);
    const { directories, files, snapshot, signal } = await assertCurrent();
    signal.throwIfAborted();
    // Keep the final observations and the no-replace link in one callback.
    // Cooperative writers are already fenced by the Task and shared leases.
    assertRecoveryInventory(snapshot);
    for (const [dir, identity] of directories) {
      const entry = lstatSync(dir, { throwIfNoEntry: false });
      if (!entry?.isDirectory() || !same(identity, physical(entry))) throw fail("Recovery directory changed at publication");
    }
    for (const [name, expected] of [...files, [staged, stagedEntry]]) {
      const entry = lstatSync(name, { throwIfNoEntry: false });
      if (expected ? !unchangedFile(expected, entry) : entry) throw fail("Recovery evidence changed at publication");
    }
    linkSync(staged, file);
  } finally {
    await rm(staged, { force: true });
    await rmdir(stage);
  }
}

async function hashPayload(stream) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of stream) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

// chmod changes ctime. Establish the byte proof from the same descriptor
// after chmod, then fence that observation through publication.
async function sealRecoveryFile(file, entry, signal) {
  signal.throwIfAborted();
  const handle = await open(file, "r");
  try {
    if (!unchangedFile(entry, await handle.stat())) throw fail("Recovery inventory file evidence changed before sealing");
    signal.throwIfAborted();
    await handle.chmod(0o444);
    const sealed = await handle.stat();
    if ((sealed.mode & 0o222) !== 0 || !same(physical(entry), physical(sealed))
        || entry.size !== sealed.size || entry.mtimeMs !== sealed.mtimeMs) {
      throw fail("Recovery file changed while sealing");
    }
    const content = await hashPayload(handle.createReadStream({ autoClose: false, signal }));
    if (content.bytes !== sealed.size || !unchangedFile(sealed, await handle.stat())
        || !unchangedFile(sealed, await lstat(file))) {
      throw fail("Recovery file changed while sealing");
    }
    return { sealed, content };
  } finally { await handle.close(); }
}

function assertRecoveryInventory(snapshot) {
  for (const { name, relative, entry, identity, members, target } of snapshot) {
    const current = lstatSync(name, { throwIfNoEntry: false });
    if (members) {
      if (!current?.isDirectory() || !same(identity, physical(current))) {
        throw fail("Recovery inventory directory changed at publication");
      }
      const directory = opendirSync(name);
      try {
        for (let child; (child = directory.readSync()) !== null;) {
          if (!relative && [MARKER, ".cache"].includes(child.name)) continue;
          if (!members.delete(child.name)) {
            throw fail("Recovery inventory directory membership changed at publication");
          }
        }
        if (members.size) throw fail("Recovery inventory directory membership changed at publication");
      } finally { directory.closeSync(); }
    } else if (target !== undefined) {
      if (!current?.isSymbolicLink() || !same(physical(entry), physical(current)) || readlinkSync(name) !== target) {
        throw fail("Recovery inventory link changed at publication");
      }
    } else if (!unchangedFile(entry, current)) {
      throw fail("Recovery inventory file evidence changed at publication");
    }
  }
}

async function retainedInputEvidence(root, { fingerprint, manifestContent, lockfileContent, recovery }) {
  const rootIdentity = await plainRoot(root);
  const modules = path.join(root, "node_modules");
  const modulesIdentity = await plainRoot(modules);
  const [intent, manifest, lock, marker] = await Promise.all([
    readRecoveryEvidence(path.join(root, "intent.json"), 1024),
    readRecoveryEvidence(path.join(root, "package.json"), manifestContent.length),
    readRecoveryEvidence(path.join(root, "package-lock.json"), lockfileContent.length),
    readRecoveryEvidence(path.join(modules, MARKER), 64 * 1024),
  ]);
  const { requestId, argumentsHash, createdAtMs, stoppedAtMs } = recovery.original;
  if (!Number.isSafeInteger(createdAtMs) || !Number.isSafeInteger(stoppedAtMs)
      || intent.entry.birthtimeMs < createdAtMs || marker.entry.birthtimeMs < intent.entry.birthtimeMs
      || intent.entry.birthtimeMs > stoppedAtMs || marker.entry.birthtimeMs > stoppedAtMs
      || marker.entry.mtimeMs > stoppedAtMs || digest(marker.bytes) !== recovery.markerSha256
      || !intent.bytes.equals(Buffer.from(JSON.stringify({ fingerprint })))
      || !manifest.bytes.equals(manifestContent) || !lock.bytes.equals(lockfileContent)) {
    throw fail("Retained dependency input evidence differs from the recovery pins");
  }
  const installed = { fingerprint, root: rootIdentity, modules: modulesIdentity, manifestSha256: digest(manifestContent),
    lockSha256: digest(lockfileContent), markerSha256: recovery.markerSha256, recoveredFrom: { requestId, argumentsHash } };
  return { installed, marker: JSON.parse(marker.bytes),
    files: [intent, manifest, lock, marker].map(({ file, entry }) => [file, entry]) };
}

function containedBy(root, file) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Copy an existing installation only when creating its compatible input.
// Keep the registered checkout writable and independent of the new input.
export async function snapshotInstalledDependencies({ projectRoot, source, destination, limits, signal }) {
  const root = await plainRoot(source);
  const pending = [{ from: source, to: destination, lineage: [] }];
  let entries = 0;
  while (pending.length) {
    signal?.throwIfAborted();
    const { from, to, lineage, observed } = pending.pop();
    if (lineage.some(parent => samePath(parent, from))) throw fail("Installed dependency directory contains a cycle");
    const next = [...lineage, from];
    const before = await lstat(from);
    if (!before.isDirectory() || before.isSymbolicLink() || observed && !same(observed, physical(before))) {
      throw fail("Installed dependency directory changed before reuse");
    }
    const names = await readdir(from);
    if (names.length > limits.maxEntriesPerDirectory) throw fail("Installed dependency directory exceeds existing tree bound");
    entries += names.length;
    if (entries > limits.maxTotalDirectoryEntries) throw fail("Installed dependency tree exceeds existing tree bound");
    await mkdir(to);
    for (let offset = 0; offset < names.length; offset += FILE_BATCH_SIZE) {
      signal?.throwIfAborted();
      const batch = names.slice(offset, offset + FILE_BATCH_SIZE);
      const outcomes = await Promise.allSettled(batch.map(async name => {
        if (from === source && [MARKER, ".cache", ".agent-hub-task-dependencies-failure.json"].includes(name)) return;
        const input = path.join(from, name);
        const output = path.join(to, name);
        const entry = await lstat(input);
        let actual = input;
        if (entry.isSymbolicLink()) {
          const target = await readlink(input);
          actual = await realpath(input);
          if (!containedBy(projectRoot, actual)) throw fail("Installed dependency link escapes its checkout");
          if (containedBy(source, actual) && !path.isAbsolute(target)
              && containedBy(source, path.resolve(from, target))) {
            await symlink(target, output);
            return;
          }
        }
        const item = entry.isSymbolicLink() ? await lstat(actual) : entry;
        if (item.isDirectory()) {
          pending.push({ from: actual, to: output, lineage: next, observed: physical(item) });
          return;
        }
        if (!item.isFile()) throw fail("Installed dependency tree contains an unsupported file");
        await copyFile(actual, output);
        const after = await lstat(actual);
        if (!same(physical(item), physical(after)) || item.size !== after.size
            || item.mtimeMs !== after.mtimeMs || item.ctimeMs !== after.ctimeMs) {
          throw fail("Installed dependency file changed while being reused");
        }
      }));
      for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
    }
    const after = await lstat(from);
    if (!same(physical(before), physical(after)) || before.mtimeMs !== after.mtimeMs) {
      throw fail("Installed dependency directory changed while being reused");
    }
  }
  if (!same(root, await plainRoot(source))) throw fail("Installed dependency root changed while being reused");
}
async function inventory(root, limits, payloads, signal, recovery = null) {
  return measureTaskOperation("dependency-inventory", () => inventoryOwned(root, limits, payloads, signal, recovery), { detail: !recovery });
}

async function inventoryOwned(root, limits, payloads, signal, recovery) {
  const files = [], directories = [], pending = [""];
  let entries = 0;
  let payloadReadBytes = 0;
  let payloadReads = 0;
  let reusedPayloads = 0;
  async function readPayload(file, before) {
    const identity = physical(before);
    const payloadKey = JSON.stringify([identity, before.size, before.mtimeMs, before.ctimeMs]);
    let payload = payloads.get(payloadKey);
    if (!payload) {
      payload = (async () => {
        const content = await hashPayload(createReadStream(file, { signal }));
        payloadReads += 1;
        payloadReadBytes += content.bytes;
        return content;
      })();
      payloads.set(payloadKey, payload);
    } else reusedPayloads += 1;
    const content = await payload;
    const after = await lstat(file);
    if (!unchangedFile(before, after) || content.bytes !== after.size) throw fail("Dependency input changed while read");
    return content;
  }
  async function inspect(relative, name) {
    const key = relative ? relative + "/" + name : name;
    const file = path.join(root, key);
    const before = await lstat(file);
    if (before.isSymbolicLink()) {
      const target = await readlink(file);
      const resolved = path.resolve(path.dirname(file), target);
      if (path.isAbsolute(target) || !resolved.startsWith(path.resolve(root) + path.sep)) throw fail("Dependency input link escapes its input");
      recovery?.snapshot.push({ name: file, entry: before, target });
      return { path: key, target };
    }
    if (before.isDirectory()) return { path: key, directory: true };
    if (!before.isFile()) throw fail("Dependency input contains an unsupported file");
    if (!recovery) {
      return { path: key, ...await readPayload(file, before), identity: physical(before) };
    }
    const proof = { path: key, bytes: before.size, sha256: null, identity: physical(before) };
    const observed = { name: file, entry: before, proof };
    recovery.snapshot.push(observed);
    const writable = (before.mode & 0o222) !== 0;
    if (writable) {
      const identity = JSON.stringify(proof.identity);
      const aliases = recovery.writable.get(identity) ?? [];
      aliases.push(observed);
      recovery.writable.set(identity, aliases);
    }
    if (key === ".package-lock.json" || name.toLowerCase() === "package.json") {
      recovery.deferred.set(evidencePath(file), { before, proof, writable, readPayload: () => readPayload(file, before) });
    } else if (!writable) {
      proof.sha256 = (await readPayload(file, before)).sha256;
    }
    return proof;
  }
  while (pending.length) {
    signal.throwIfAborted();
    const relative = pending.pop(), dir = path.join(root, relative);
    const directoryIdentity = await plainRoot(dir);
    const names = await readdir(dir);
    if (names.length > limits.maxEntriesPerDirectory) throw fail("Dependency input directory exceeds existing tree bound");
    const included = names.filter(name => relative || ![MARKER, ".cache"].includes(name)).sort();
    recovery?.snapshot.push({ name: dir, relative, identity: directoryIdentity, members: new Set(included) });
    entries += included.length;
    if (entries > limits.maxTotalDirectoryEntries) throw fail("Dependency input exceeds existing tree bound");
    for (let offset = 0; offset < included.length; offset += FILE_BATCH_SIZE) {
      signal.throwIfAborted();
      const batch = included.slice(offset, offset + FILE_BATCH_SIZE);
      const results = await Promise.allSettled(batch.map(name => inspect(relative, name)));
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        const entry = result.value;
        if (entry.directory) {
          directories.push(entry.path);
          pending.push(entry.path);
        } else files.push(entry);
      }
    }
  }
  signal.throwIfAborted();
  if (recovery) recovery.report = () => ({ entries, payloadReads, payloadReadBytes, reusedPayloads });
  else recordTaskOperationTiming("dependency-inventory-result", { entries, payloadReads, payloadReadBytes, reusedPayloads }, { detail: true });
  return { directories: directories.sort(), files: files.sort((a,b) => a.path.localeCompare(b.path)) };
}

export async function retainSharedTaskDependencies(packageRoot, previous, assertCurrent = async () => {}) {
  const target = path.join(packageRoot, "node_modules");
  const kind = previous.sharedStorage?.kind;
  if (!/^[a-f0-9]{64}$/u.test(previous.lockfileSha256 ?? "")
      || previous.sharedStorage?.fingerprint !== previous.lockfileSha256
      || !["owned-dependency-input-v1", DIRECTORY_INPUT].includes(kind)) {
    throw fail("Prior dependency custody malformed; retained");
  }
  await plainRoot(target);
  const retained = path.join(packageRoot, ".agent-hub-dependency-retained");
  await mkdir(retained, { recursive: true });
  await plainRoot(retained);
  const name = kind === DIRECTORY_INPUT ? `${previous.lockfileSha256}-${randomUUID()}` : previous.lockfileSha256;
  const destination = path.join(retained, name);
  if (!await missing(destination)) throw fail("Prior dependency retirement destination exists; retained");
  await assertCurrent();
  await rename(target, destination);
}

export async function attachTaskDependencyDirectories({ packageRoot, modules, fingerprint, previous, assertCurrent }) {
  const identity = await plainRoot(modules);
  const target = path.join(packageRoot, "node_modules");
  const sharedStorage = { kind: DIRECTORY_INPUT, modules, identity, fingerprint };
  const roots = new Map();
  for (const entry of await readdir(modules, { withFileTypes: true })) {
    if (entry.name === MARKER || entry.name === ".cache") continue;
    const source = path.join(modules, entry.name);
    const resolved = entry.isSymbolicLink() ? await realpath(source) : source;
    const relative = path.relative(modules, resolved);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw fail("Dependency directory reference escapes its installed input");
    }
    const installed = entry.isSymbolicLink() ? await lstat(resolved) : entry;
    if (!installed.isDirectory() && !installed.isFile()) throw fail("Dependency directory reference is unsupported");
    roots.set(entry.name, { source: resolved, directory: installed.isDirectory() });
  }

  if (same(previous?.sharedStorage, sharedStorage) && await usableProjection(target, roots)) {
    await assertCurrent();
    if (!same(identity, await plainRoot(modules))) throw fail("Dependency directory source changed");
    return { prepared: false, reused: true, sharedStorage };
  }

  const retained = path.join(packageRoot, ".agent-hub-dependency-retained");
  await mkdir(retained, { recursive: true });
  await plainRoot(retained);
  const staging = await mkdtemp(path.join(retained, "attach-"));
  try {
    // Publish the private root once. npm can unlink these directory entries
    // without traversing a shared node_modules root, and .cache stays local.
    for (const [name, { source, directory }] of roots) {
      const destination = path.join(staging, name);
      if (directory) {
        await symlink(source, destination, process.platform === "win32" ? "junction" : "dir");
      } else {
        await copyFile(source, destination);
      }
    }
    await exclusive(path.join(staging, MARKER), JSON.stringify({ lockfileSha256: fingerprint, sharedStorage }));
    if (!same(identity, await plainRoot(modules))) throw fail("Dependency directory source changed");
    if (previous?.sharedStorage) await retainSharedTaskDependencies(packageRoot, previous, assertCurrent);
    await assertCurrent();
    await rename(staging, target);
    return { prepared: true, reused: true, sharedStorage };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function usableProjection(target, roots) {
  const entries = await readdir(target, { withFileTypes: true });
  const aliases = entries.filter(entry => entry.name !== MARKER && entry.name !== ".cache");
  if (aliases.length !== roots.size) return false;
  const resolved = await Promise.all(aliases.map(async entry => {
    const root = roots.get(entry.name);
    if (!root) return false;
    const alias = path.join(target, entry.name);
    try {
      if (root.directory) return entry.isSymbolicLink() && samePath(await realpath(alias), root.source);
      if (!entry.isFile()) return false;
      const [actual, source] = await Promise.all([lstat(alias), lstat(root.source)]);
      if (actual.size !== source.size) return false;
      const [actualBytes, sourceBytes] = await Promise.all([readFile(alias), readFile(root.source)]);
      return actualBytes.equals(sourceBytes);
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }));
  return resolved.every(Boolean);
}

// Called only by prepareTaskWorktreeDependencies under its Task lock plus the
// existing TaskGit durable process-tree owner for this exact compatibility key.
export async function reuseTaskDependencyInputs({ packageRoot, fingerprint, manifestContent, lockfileContent,
  withOwner, lease, limits, prepare, prepareFromMain = null, directoryReuse = false, verify = true, previousDependencyMarker = null,
  assertSourceContext = async () => {}, recovery = null }) {
  return withOwner(fingerprint, async ({ root, lease: sharedLease, coveredLease }) => {
    const payloads = new Map();
    const signal = AbortSignal.any([lease?.signal, sharedLease.signal].filter(Boolean));
    const assertOwners = async () => {
      if (coveredLease !== lease) await lease?.assertOwned();
      await sharedLease.assertOwned();
    };
    const assertCurrent = async () => {
      await assertOwners();
      await assertSourceContext();
      if (!(await readFile(path.join(packageRoot, "package.json"))).equals(manifestContent)
          || !(await readFile(path.join(packageRoot, "package-lock.json"))).equals(lockfileContent)) throw fail("Task dependency inputs changed");
      await assertOwners();
      lease?.signal?.throwIfAborted();
      sharedLease.signal?.throwIfAborted();
    };
    await assertCurrent();
    const parent = path.dirname(root);
    if (!recovery) await mkdir(parent, { recursive: true });
    await plainRoot(parent);
    const writeInputs = async input => {
      await exclusive(path.join(input, "package.json"), manifestContent);
      await exclusive(path.join(input, "package-lock.json"), lockfileContent);
    };
    const recoverySignal = recovery && AbortSignal.any([lease?.signal, sharedLease.signal].filter(Boolean));
    const seal = async input => {
      await assertCurrent();
      const modules = path.join(input, "node_modules"), content = await inventory(modules, limits, payloads, signal);
      // Package payload is immutable. Every Task owns its own directory, stamp
      // and mutable .cache; package/bin aliases retain their relative layout.
      const regularFiles = content.files.filter(file => !file.target);
      for (let offset = 0; offset < regularFiles.length; offset += FILE_BATCH_SIZE) {
        signal.throwIfAborted();
        const batch = regularFiles.slice(offset, offset + FILE_BATCH_SIZE);
        const outcomes = await Promise.allSettled(batch.map(file => chmod(path.join(modules, file.path), 0o444)));
        for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
      }
      const marker = await readFile(path.join(modules, MARKER));
      const installed = { fingerprint, root: await plainRoot(input),
        modules: await plainRoot(modules), manifestSha256: digest(manifestContent), lockSha256: digest(lockfileContent),
        markerSha256: digest(marker), content };
      await assertCurrent();
      await exclusive(path.join(input, "input.json"), JSON.stringify(installed));
    };
    const slotFile = path.join(root, "input.json");
    if (recovery) {
      const readEvidence = () => retainedInputEvidence(root, { fingerprint, manifestContent, lockfileContent, recovery });
      const evidence = await measureTaskOperation("dependency-recovery-preflight", readEvidence);
      let publishedHash = null;
      if (await missing(slotFile)) {
        const modules = path.join(root, "node_modules");
        const snapshot = [];
        const deferred = new Map();
        const writable = new Map();
        const scan = { deferred, snapshot, writable };
        const content = await inventory(modules, limits, payloads, recoverySignal, scan);
        let graphReads = 0, graphReadBytes = 0;
        const readGraphFile = async (file, entry, read, parse, expectedSha256) => {
          recoverySignal.throwIfAborted();
          const item = deferred.get(evidencePath(file));
          if (!item || !unchangedFile(item.before, entry)) throw fail("Recovery graph evidence changed before publication");
          if (item.proof.sha256 !== null) return item.graph;
          const buffer = await read(item.before);
          if (!unchangedFile(item.before, await lstat(file)) || buffer.length !== item.before.size) {
            throw fail("Recovery graph evidence changed before publication");
          }
          item.proof.sha256 = digest(buffer);
          if (expectedSha256 && item.proof.sha256 !== expectedSha256) throw fail("Retained npm installation evidence differs");
          item.graph = parse(buffer);
          graphReads += 1;
          graphReadBytes += buffer.length;
          return item.graph;
        };
        const failurePath = await recovery.verifyInstallation(root, evidence.marker, sharedLease, readGraphFile);
        await measureTaskOperation("dependency-recovery-deferred-payloads", async () => {
          for (const item of deferred.values()) {
            recoverySignal.throwIfAborted();
            if (!item.writable && item.proof.sha256 === null) item.proof.sha256 = (await item.readPayload()).sha256;
          }
        });
        let sealedReads = 0, sealedReadBytes = 0;
        if (writable.size) {
          await assertCurrent();
          await measureTaskOperation("dependency-recovery-seal-writable", async () => {
            const groups = [...writable.values()];
            for (let offset = 0; offset < groups.length; offset += FILE_BATCH_SIZE) {
              recoverySignal.throwIfAborted();
              const batch = groups.slice(offset, offset + FILE_BATCH_SIZE);
              const results = await Promise.allSettled(batch.map(async aliases => {
                const [first, ...rest] = aliases;
                if (rest.some(alias => !unchangedFile(first.entry, alias.entry))) {
                  throw fail("Recovery inventory file evidence changed before sealing");
                }
                const { sealed, content } = await sealRecoveryFile(first.name, first.entry, recoverySignal);
                if (aliases.some(({ proof }) => proof.sha256 !== null && proof.sha256 !== content.sha256)) {
                  throw fail("Recovery graph evidence changed while sealing");
                }
                sealedReads += 1;
                sealedReadBytes += content.bytes;
                for (const alias of aliases) {
                  alias.entry = sealed;
                  alias.proof.sha256 = content.sha256;
                }
              }));
              for (const result of results) if (result.status === "rejected") throw result.reason;
            }
          });
        }
        recordTaskOperationTiming("dependency-recovery-work", {
          ...scan.report(), graphReads, graphReadBytes, sealedReads, sealedReadBytes, newlySealed: writable.size,
        });
        const bytes = JSON.stringify({ ...evidence.installed, content });
        await measureTaskOperation("dependency-recovery-publication", () => publishRecoveredInput(slotFile, bytes, async () => {
          const current = await readEvidence();
          if (!same(evidence.installed, current.installed)) throw fail("Retained dependency input identity changed");
          await assertCurrent();
          return { directories: [[root, evidence.installed.root], [modules, evidence.installed.modules]],
            files: [...evidence.files, [failurePath, null]],
            snapshot, signal: recoverySignal };
        }));
        publishedHash = digest(bytes);
      }
      const { bytes } = await readRecoveryEvidence(slotFile, MAX_RECOVERY_PROOF_BYTES);
      const { content, ...published } = JSON.parse(bytes);
      if (!same(published, evidence.installed)) throw fail("Published dependency input does not belong to this recovery");
      const inputSha256 = digest(bytes);
      // A new publication already proved its payload under this lease. A
      // continuation after a lost reply has to verify its published proof.
      recoverySignal.throwIfAborted();
      const contentMatches = publishedHash ? inputSha256 === publishedHash
        : same(content, await inventory(path.join(root, "node_modules"), limits, payloads, recoverySignal));
      if (!contentMatches || !same(evidence.installed,
        (await readEvidence()).installed)) {
        throw fail("Published dependency input changed during recovery readback");
      }
      await assertCurrent();
      return { fingerprint, inputSha256 };
    }
    if (prepareFromMain && await missing(root)) {
      // A failed read or copy from main has no npm effects to recover. Keep it
      // outside the canonical slot until the whole installation is proved.
      const staging = await mkdtemp(path.join(parent, "seed-"));
      try {
        await writeInputs(staging);
        if (await prepareFromMain(staging, sharedLease)) {
          await seal(staging);
          await assertCurrent();
          await rename(staging, root);
        }
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }
    if (await missing(root)) {
      await assertCurrent();
      await mkdir(root);
      await plainRoot(root);
      await writeInputs(root);
      await exclusive(path.join(root, "intent.json"), JSON.stringify({ fingerprint }));
      await prepare(root, sharedLease);
      await seal(root);
    }
    if (await missing(slotFile)) throw fail("Unfinished dependency input requires its original owning recovery; retained");
    const slot = JSON.parse(await readFile(slotFile));
    const modules = path.join(root, "node_modules");
    if (slot.fingerprint !== fingerprint || slot.manifestSha256 !== digest(manifestContent)
        || slot.lockSha256 !== digest(lockfileContent) || !same(slot.root, await plainRoot(root))
        || !same(slot.modules, await plainRoot(modules))
        || ((!directoryReuse || verify) && !same(slot.content, await inventory(modules, limits, payloads, signal)))
        || slot.markerSha256 !== digest(await readFile(path.join(modules, MARKER)))) throw fail("Published dependency input custody changed");
    await assertCurrent();
    if (directoryReuse) return measureTaskOperation("dependency-directory-attach", () => attachTaskDependencyDirectories({
      packageRoot, modules, fingerprint, previous: previousDependencyMarker, assertCurrent,
    }), { detail: true });
    const target = path.join(packageRoot, "node_modules"), stamp = path.join(target, MARKER);
    const sharedStorage = { kind: "owned-dependency-input-v1", root, fingerprint,
      inputSha256: digest(await readFile(slotFile)) };
    let linkedBytes = 0, prepared = false;
    if (!await missing(target)) {
      const previous = JSON.parse(await readFile(stamp));
      if (!same(previous.sharedStorage, sharedStorage)) {
        // Retain prior aliases and any unique cache/work on input changes; this
        // atomic local move neither copies nor edits their shared input files.
        await retainSharedTaskDependencies(packageRoot, previous);
      }
    }
    if (await missing(target)) {
      await mkdir(target); await plainRoot(target); prepared = true;
      // Intent stamp precedes aliases; a partial attach is not silently npm-ci'd.
      const original = JSON.parse(await readFile(path.join(modules, MARKER)));
      await exclusive(stamp, JSON.stringify({ ...original, sharedStorage, attaching: true }));
      for (const dir of slot.content.directories) await mkdir(path.join(target, dir), { recursive: true });
      for (const file of slot.content.files) {
        const from = path.join(modules, file.path);
        const to = path.join(target, file.path);
        await plainRoot(path.dirname(from));
        await plainRoot(path.dirname(to));
        // An earlier alias can finish while ownership changes. Fence each
        // dispatch after the path checks, before making another alias visible.
        await assertOwners();
        lease?.signal?.throwIfAborted();
        sharedLease.signal?.throwIfAborted();
        if (file.target) await symlink(file.target, to);
        else {
          await link(from, to);
          linkedBytes += file.bytes;
        }
      }
      // Existing stamp writer is used by the caller after complete validation.
      await assertCurrent();
      const completed = stamp + "." + randomUUID() + ".tmp";
      await exclusive(completed, JSON.stringify({ ...original, sharedStorage }));
      await rename(completed, stamp);
    }
    const marker = JSON.parse(await readFile(stamp));
    if (marker.attaching || !same(marker.sharedStorage, sharedStorage)) throw fail("Incomplete dependency alias attachment; retained");
    const attached = await inventory(target, limits, payloads, signal);
    if (!same(attached, slot.content)) throw fail("Task dependency aliases or content differ from their input; retained");
    await assertCurrent();
    return { prepared, reused: true, sharedStorage, linkedBytes, copiedPackageBytes: 0 };
  });
}
