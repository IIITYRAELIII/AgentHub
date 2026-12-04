import path from "node:path";
import { assertPlainIsolationPath } from "./preparation-git-isolation.mjs";
import { access, lstat, mkdir, readFile } from "node:fs/promises";
import { createSelectedGitBundle, hasExactGitCommitObjects } from "./selected-git-bundle.mjs";
import { createHash } from "node:crypto";
import { sourceBlobs } from "./local-source-baseline.mjs";
import { materializeTaskSourceTree, taskSourceMergeInput, taskSourceProjection } from "./task-source-projection.mjs";
import { canonicalPath } from "./config.mjs";
import { TaskBoardStore } from "../persistence/task-board-store.mjs";
import { selectedCompositionFields, normalizedSelectedAbsorption, selectedAbsorptionHandoff, nativeAbsorptionInputs }
  from "../../domain/task-selected-composition.mjs";
import { normalizedTaskId, taskGitIdentityHash, taskRepositoryKey } from "../../domain/task-git-reference.mjs";
import { nativeReuseContext, nativeReuseCandidates, verifiedNativePrefix, retainedNativeConflict } from "./native-merge-reuse.mjs";
import { measureTaskOperation } from "../process/task-operation-timing.mjs";
import { normalizedNativeResolutionReview, nativeResolutionReviewDeclaration } from "../../domain/native-resolution-input.mjs";

// Internal Git sequencing of TaskIntegrationGitService. This has no Task,
// publication or ref-promotion authority. The application retains those leases.
export const NATIVE_RELEASE_POLICY = "main-selected-git-merge-v1";
const ROOT_CHANGELOG = "CHANGELOG.md";
const compositionObjectBudget = 8 * 1024 * 1024;
const compositionObjectOid = /^[a-f0-9]{40}$/u;
const compositionProjectionWrites = new Set([
  ["hash-object", "-w", "--stdin"],
  ["hash-object", "-t", "commit", "-w", "--stdin"],
  ["mktree", "-z"],
].map(args => JSON.stringify(args)));
const compositionObjectReaders = new WeakSet();

// Each verifier owns one bounded cache for its Git object database.
// The exact selection, conflict replay and mutable authority are still
// checked by their existing owners on every invocation.
export function withCompositionObjects(git) {
  if (compositionObjectReaders.has(git)) return git;
  const answers = new Map();
  let retainedBytes = 0;
  const cached = async (args, options) => {
    const [command, kind, object] = args;
    const optionCount = Object.keys(options ?? {}).length;
    const objectRead = args.length === 3 && compositionObjectOid.test(object ?? "")
      && (command === "cat-file" && kind === "blob" || command === "ls-tree" && kind === "-z");
    const writeKey = optionCount === 1 && typeof options.input === "string" ? JSON.stringify(args) : null;
    const projectionWrite = compositionProjectionWrites.has(writeKey);
    if (!(objectRead && optionCount === 1 && options.rawOutput === true || projectionWrite)) {
      return git(args, options);
    }
    const key = projectionWrite ? writeKey + "\0" + options.input : command + ":" + object;
    const saved = answers.get(key);
    if (saved !== undefined) return Buffer.isBuffer(saved) ? Buffer.from(saved) : saved;
    const result = await git(args, options);
    const reusable = projectionWrite
      ? typeof result === "string" && compositionObjectOid.test(result)
      : Buffer.isBuffer(result);
    if (reusable) {
      const bytes = Buffer.byteLength(key) + Buffer.byteLength(result);
      if (retainedBytes + bytes <= compositionObjectBudget) {
        answers.set(key, Buffer.isBuffer(result) ? Buffer.from(result) : result);
        retainedBytes += bytes;
      }
    }
    return result;
  };
  compositionObjectReaders.add(cached);
  return cached;
}

function ownsTaskMerge(identity) {
  return identity?.policy === NATIVE_RELEASE_POLICY || identity?.policy === "native-dev-merge-v1";
}

async function rootChangelogChanged(git, before, after) {
  return Boolean(String(await git(["diff", "--name-only", "--no-renames", "-z", before, after, "--", ROOT_CHANGELOG])));
}

// Read-only evidence for the one existing manual post-delivery owner. This is
// not acceptance: only a genuine independent inter-Stream receipt can accept it.
export async function createManualDevResolutionBinding({ git, root, identity, commit, taskId, originalJournalSha256 }) {
  if (identity?.policy !== "manual-main-dev-sync-v1" || !taskId || !/^[a-f0-9]{64}$/u.test(originalJournalSha256 ?? "")) {
    throw failure("Manual compatibility requires its exact original context", "RELEASE_NATIVE_REVIEW_REQUIRED");
  }
  const parents = String(await git(["show", "-s", "--format=%P", commit])).split(" ");
  if (JSON.stringify(parents) !== JSON.stringify([identity.devCommit, identity.publishedRevision])) {
    throw failure("Manual compatibility parents changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
  const bases = nativeMergeBaseFields(await git(["merge-base", "--all", ...parents]));
  if (JSON.stringify(bases) !== JSON.stringify(Object.hasOwn(identity, "mergeBases")
    ? { mergeBases: identity.mergeBases } : { mergeBase: identity.mergeBase })) throw failure("Manual compatibility bases changed");
  const output = String(await git(["merge-tree", "--write-tree", "-z", ...parents], { acceptableExitCodes: [1] })).split("\0");
  const automaticTree = output.shift(), stages = [], conflicts = new Set();
  for (const row of output) {
    if (!row) break;
    const match = /^(\d{6}) ([a-f0-9]{40}) ([123])\t([^]*)$/u.exec(row);
    if (!match) throw failure("Manual compatibility conflict inventory unavailable");
    conflicts.add(match[4]); stages.push([match[4], `${match[1]} ${match[2]} ${match[3]}`]);
  }
  const automatic = new Map(await entries(git, ["ls-tree", "-r", "-z", automaticTree]));
  const tree = String(await git(["rev-parse", `${commit}^{tree}`]));
  const resolved = new Map(await entries(git, ["ls-tree", "-r", "-z", tree]));
  const inventory = [...automatic].filter(([file]) => !conflicts.has(file)).map(([file, entry]) => [file, `${entry.split(" ")[0]} ${entry.split(" ").at(-1)} 0`]);
  inventory.push(...stages);
  inventory.sort((a, b) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])) || Number(a[1].at(-1)) - Number(b[1].at(-1)));
  const changes = [...new Set([...automatic.keys(), ...resolved.keys()])].sort().filter(file => automatic.get(file) !== resolved.get(file))
    .map(file => ({ path: file, before: automatic.get(file) ?? null, after: resolved.get(file) ?? null }));
  const patch = await git(["diff", "--binary", "--full-index", "--no-renames", automaticTree, tree], { rawOutput: true });
  return { kind: "manual-dev-resolution-v1", taskId, workspaceId: identity.workspaceId,
    operationId: identity.operationId, identityHash: taskGitIdentityHash(identity),
    delivery: { revision: identity.manualDelivery?.revision, releaseId: identity.manualDelivery?.releaseId,
      manifestSha256: identity.manualDelivery?.manifestSha256 },
    nativeRoot: path.resolve(root), originalJournalSha256, issuedStagesSha256: taskGitIdentityHash(inventory),
    parents, ...bases, commit, tree, automaticTree, automaticInventorySha256: taskGitIdentityHash([...automatic]),
    conflictPaths: [...conflicts].sort(), changes,
    diffSha256: createHash("sha256").update(patch).digest("hex") };
}

async function verifyManualCompatibility({ git, root, identity, head, proof, verifyReview }) {
  if (!proof) return null;
  if (typeof verifyReview !== "function") throw failure("Manual compatibility receipt owner is unavailable", "RELEASE_NATIVE_REVIEW_REQUIRED");
  const review = normalizedNativeResolutionReview(proof.review);
  const binding = await createManualDevResolutionBinding({ git, root, identity, commit: head,
    taskId: proof.binding?.taskId, originalJournalSha256: proof.binding?.originalJournalSha256 });
  if (taskGitIdentityHash(binding) !== taskGitIdentityHash(proof.binding)) throw failure("Manual compatibility binding changed", "RELEASE_NATIVE_REVIEW_REQUIRED");
  await verifyReview(review, binding);
  return binding;
}

// Preserve the exact scalar field for historical single-base captures. Git's
// --all order is not authority; a multiple-base capture binds the complete set.
export function nativeMergeBaseFields(output) {
  const bases = String(output).split(/\r?\n/u);
  if (!bases.length || bases.some(base => !/^[a-f0-9]{40}$/u.test(base))
      || new Set(bases).size !== bases.length) throw failure("Native merge bases must be distinct full Git commit ids");
  return bases.length === 1 ? { mergeBase: bases[0] } : { mergeBases: bases.sort() };
}

async function publishedVirtualReplay({ git, identity, baseCommit, tasks }) {
  if (!Object.hasOwn(identity, "mergeBases") && !tasks.some(task => Object.hasOwn(task, "mergeBases"))) return false;
  const task = tasks[0];
  if (!["published-main-dev-sync-v1", "manual-main-dev-sync-v1", "agreed-main-dev-sync-v1"].includes(identity.policy) || tasks.length !== 1
      || identity.devCommit !== baseCommit || task.taskId !== `published:${identity.operationId}`
      || task.resultCommit !== identity.publishedRevision || Object.hasOwn(identity, "mergeBase")
      || Object.hasOwn(task, "baseCommit") || !Array.isArray(identity.mergeBases)
      || identity.mergeBases.length < 2 || !Array.isArray(task.mergeBases)
      || JSON.stringify(task.mergeBases) !== JSON.stringify(identity.mergeBases)) {
    throw failure("Published native merge-base binding changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
  const actual = nativeMergeBaseFields(await git(["merge-base", "--all", baseCommit, task.resultCommit]));
  if (JSON.stringify(actual.mergeBases) !== JSON.stringify(identity.mergeBases)) {
    throw failure("Published native merge-base set changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
  return true;
}

async function maybe(git, args, options) {
  try { return await git(args, options); } catch { return null; }
}

function failure(message, code = "RELEASE_NATIVE_HISTORY_REQUIRED", details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

async function metadataEntry(git, commit, file) {
  const output = String(await git(["--literal-pathspecs", "ls-tree", "--full-tree", "-z", commit, "--", file],
    { rawOutput: true }));
  if (!output) return null;
  const records = output.split("\0");
  const match = /^(\d{6}) blob ([a-f0-9]{40})\t([\s\S]*)$/u.exec(records[0]);
  if (records.length !== 2 || records[1] !== "" || !match || match[3] !== file) {
    throw failure("Native metadata lookup is malformed or ambiguous");
  }
  return `${match[1]} ${match[2]}`;
}

// A history proof reads each immutable metadata entry once, while every
// promotion boundary runs its own complete proof against fresh authority.
async function readNativeMetadataEntries(git, commit, files) {
  const entries = new Map();
  let batch = [];
  let length = 0;
  const read = async () => {
    if (!batch.length) return;
    const wanted = new Set(batch);
    const output = String(await git(["--literal-pathspecs", "ls-tree", "--full-tree", "-z", commit, "--", ...batch],
      { rawOutput: true }));
    if (output && !output.endsWith("\0")) throw failure("Native metadata lookup is malformed or ambiguous");
    for (const record of output.split("\0").slice(0, -1)) {
      const match = /^(\d{6}) (blob|tree|commit) ([a-f0-9]{40})\t([\s\S]*)$/u.exec(record);
      if (!match || !wanted.delete(match[4])) throw failure("Native metadata lookup is malformed or ambiguous");
      entries.set(match[4], { mode: match[1], type: match[2], oid: match[3] });
    }
    batch = [];
    length = 0;
  };
  for (const file of files) {
    if (length + file.length + 4 > 12000) await read();
    batch.push(file);
    length += file.length + 4;
  }
  await read();
  return entries;
}

function matchesMetadata(file, names) {
  // Literal root pathspecs cover descendants of a directory with that name.
  return names.some(name => file.startsWith(`${name}/`) || path.posix.basename(file) === name);
}

export async function existingNativeMergeCapture(root, identity) {
  const file = path.join(root, "merge.json");
  const entry = await lstat(file).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!entry?.isFile() || entry.isSymbolicLink()) return false;
  await assertPlainIsolationPath(root);
  const bytes = await readFile(file, "utf8");
  try {
    const capture = JSON.parse(bytes);
    return capture?.version === 1 && JSON.stringify(capture.identity) === JSON.stringify(identity);
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

export function nativeIntegrationRecordFile(dataDir, taskId, repoRoot, operationId) {
  const operation = String(operationId ?? "").trim();
  if (!operation) throw new Error("Native Integrate requires its original lifecycle operation id");
  return path.join(dataDir, "task-native-integrations", normalizedTaskId(taskId),
    taskRepositoryKey(repoRoot), `${createHash("sha256").update(operation).digest("hex")}.json`);
}

async function returnedTestPublishedParent({ git, dataDir, prior, side, published, evidence }) {
  if (!dataDir || !/^[a-f0-9]{40}$/u.test(side)) return false;
  const file = nativeIntegrationRecordFile(dataDir, prior.taskId, prior.projectRoot, prior.testOperationId);
  const bytes = await readFile(file, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const record = bytes && JSON.parse(bytes);
  const metadata = record?.nativeHistoryAuthority?.publishedMetadata;
  if (record?.version !== 1 || record.kind !== "native-task-integration-v1" || record.phase === "failed"
      || record.operationId !== prior.testOperationId || record.snapshot?.taskId !== prior.taskId
      || record.snapshot?.headCommit !== prior.resultCommit
      || canonicalPath(record.snapshot?.repositoryRoot ?? "") !== canonicalPath(prior.projectRoot)
      || metadata?.commit !== side || !metadata.generation || !/^[a-f0-9]{64}$/u.test(metadata.recordHash ?? "")
      || canonicalPath(metadata.repositoryRoot ?? "") !== canonicalPath(prior.projectRoot)
      || await git(["rev-parse", `${side}^{tree}`]) !== metadata.tree) return false;
  if (await maybe(git, ["merge-base", "--is-ancestor", side, published]) === null) return false;
  const matchesReceipt = () => {
    const store = new TaskBoardStore({ databaseFile: path.join(dataDir, "journal.sqlite"), readOnly: true });
    try { return record.target === store.absorptionPriorTestDevCommit(prior); }
    finally { store.close(); }
  };
  if (!matchesReceipt()) return false;
  evidence?.push(async () => {
    if (await readFile(file, "utf8") !== bytes || !matchesReceipt()) {
      throw failure("Original absorbed Integrate evidence changed");
    }
  });
  return true;
}

// Historical Integrate receipts can authorize inherited release metadata. Ordinary
// merge parents have no such receipt and stay on the exact-commit path.
async function legacyPublishedMetadataBases({ git, task, taskBase, baseCommit, authority, contains, evidence }) {
  const published = authority?.publishedHistoryBase;
  if (!published || !authority.dataDir || !(task.selectedComposition || task.nativeAbsorptionInput || task.nativeAbsorptionHistory)) {
    return [];
  }
  const descriptor = selectedCompositionFields(task).selectedComposition ?? {
    absorptionInput: task.nativeAbsorptionInput, absorptionHistory: task.nativeAbsorptionHistory,
  };
  const commits = [];
  for (const absorbed of nativeAbsorptionInputs(descriptor)) {
    const binding = normalizedSelectedAbsorption(absorbed);
    const { declaration: source } = selectedAbsorptionHandoff({ requestId: binding.requestId, text: binding.text });
    const prior = binding.priorResults?.find(result => result.taskId === source.sourceTaskId);
    if (!prior || source.survivorTaskId !== task.taskId || source.baseCommit !== taskBase
        || !await contains(source.absorptionCommit, task.resultCommit)
        || String(await git(["show", "-s", "--format=%P", source.absorptionCommit]))
          !== source.survivorParentCommit + " " + source.sourceCommit) continue;
    const boundary = published === baseCommit ? [] : ["^" + published];
    const parents = String(await git(["rev-list", "--first-parent", "--parents",
      source.sourceCommit, "^" + baseCommit, ...boundary])).split(/\r?\n/u)
      .map(row => row.split(" ")).find(row => row.length === 3 && row[0] === prior.resultCommit);
    const side = parents?.[2];
    if (side && side !== published
        && await returnedTestPublishedParent({ git, dataDir: authority.dataDir, prior, side, published, evidence })) {
      commits.push(side);
    }
  }
  return commits;
}

async function testedPublication({ git, task, taskBase, projectRoot, authority, contains, evidence }) {
  const published = authority?.publishedHistoryBase;
  if (!projectRoot || !published || !authority.dataDir) return null;
  const databaseFile = path.join(authority.dataDir, "journal.sqlite");
  const present = await access(databaseFile).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (!present) return null;
  const readTests = operationId => {
    const store = new TaskBoardStore({ databaseFile, readOnly: true });
    try { return store.committedNativeTestsForResult({ ...task, projectRoot, operationId }); }
    finally { store.close(); }
  };
  // A repeated Integrate may reuse dev without writing a journal. A recovered
  // original keeps its own journal even when it also reports already integrated.
  for (const test of readTests(null)) {
    const file = nativeIntegrationRecordFile(authority.dataDir, task.taskId, projectRoot, test.operationId);
    const bytes = await readFile(file, "utf8").catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (bytes === null) continue;
    const record = JSON.parse(bytes);
    const metadata = record?.nativeHistoryAuthority?.publishedMetadata;
    if (record?.version !== 1 || record.kind !== "native-task-integration-v1" || record.phase !== "prepared"
        || record.operationId !== test.operationId || record.target !== test.devCommit
        || record.snapshot?.taskId !== task.taskId || record.snapshot?.baseCommit !== taskBase
        || record.snapshot?.headCommit !== task.resultCommit
        || canonicalPath(record.snapshot?.repositoryRoot ?? "") !== canonicalPath(projectRoot)
        || !metadata?.generation || !/^[a-f0-9]{64}$/u.test(metadata.recordHash ?? "")
        || !/^[a-f0-9]{40}$/u.test(metadata.commit ?? "") || metadata.commit === published
        || canonicalPath(metadata.repositoryRoot ?? "") !== canonicalPath(projectRoot)
        || !await contains(metadata.commit, published) || !await contains(metadata.commit, task.resultCommit)
        || await git(["rev-parse", `${metadata.commit}^{tree}`]) !== metadata.tree) continue;
    evidence?.push(async () => {
      if (await readFile(file, "utf8") !== bytes || readTests(test.operationId)[0]?.devCommit !== test.devCommit) {
        throw failure("Original Integrate publication evidence changed");
      }
    });
    return metadata.commit;
  }
  return null;
}

// A migrated common PreRelease can carry a historical composition base even
// after Integrate used the migration's approved main for this exact result.
export async function readReviewedIntegrateMain({ git, integrateGit = git, task, projectRoot, dataDir, workspaceId,
  reviewedMain, compositionBase, prefixHead, expected = null }) {
  if (!reviewedMain || !task?.baseCommit || !task.integrations?.length
      || task.baseCommit === reviewedMain || reviewedMain === compositionBase
      || await maybe(git, ["merge-base", "--is-ancestor", compositionBase, reviewedMain]) === null
      || await maybe(git, ["merge-base", "--is-ancestor", reviewedMain, prefixHead]) === null
      || await maybe(git, ["merge-base", "--is-ancestor", reviewedMain, task.resultCommit]) === null) return null;
  const databaseFile = path.join(dataDir, "journal.sqlite");
  if (!await access(databaseFile).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  })) return null;
  const query = callback => {
    const store = new TaskBoardStore({ databaseFile, readOnly: true });
    try { return callback(store); }
    finally { store.close(); }
  };
  const tests = query(store => store.committedNativeTestsForResult({ ...task, projectRoot,
    operationId: expected?.operationId }));
  for (const test of tests) {
    const integration = task.integrations.find(step => step.commit === test.devCommit);
    if (!integration) continue;
    const file = nativeIntegrationRecordFile(dataDir, task.taskId, projectRoot, test.operationId);
    const bytes = await readFile(file).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!bytes) continue;
    const record = JSON.parse(bytes);
    const { snapshot, nativeHistoryAuthority: authority } = record;
    if (record.version !== 1 || record.kind !== "native-task-integration-v1" || record.phase !== "prepared"
        || record.operationId !== test.operationId || record.before !== integration.parent
        || record.target !== test.devCommit || !/^[a-f0-9]{40}$/u.test(record.targetTree ?? "")
        || record.mainCommit !== reviewedMain || authority?.agreedMainBase !== reviewedMain
        || authority.claimBase !== task.baseCommit || authority.baseline !== null
        || authority.sourcePublication || authority.publishedMetadata || authority.publishedHistoryMetadata
        || !Array.isArray(authority.adoptions) || authority.adoptions.length
        || snapshot?.taskId !== task.taskId || snapshot.baseCommit !== task.baseCommit
        || snapshot.headCommit !== task.resultCommit || !snapshot.branch
        || canonicalPath(snapshot.repositoryRoot ?? "") !== canonicalPath(projectRoot)) continue;
    const readReceipt = () => query(store => store.integrateReceiptForRelease({
      taskId: task.taskId, workspaceId, projectRoot, branch: snapshot.branch,
      resultCommit: task.resultCommit, operationId: test.operationId,
    }));
    const receipt = readReceipt();
    if (receipt?.devCommit !== test.devCommit || receipt.baseCommit !== task.baseCommit
        || String(await integrateGit(["show", "-s", "--format=%P%n%T", test.devCommit])).replace(/\r\n/gu, "\n")
          !== `${record.before} ${task.resultCommit}\n${record.targetTree}`) continue;
    const binding = { operationId: test.operationId, receiptHash: receipt.recordHash,
      journalHash: createHash("sha256").update(bytes).digest("hex") };
    if (expected && Object.keys(binding).some(key => binding[key] !== expected[key])) return null;
    return { binding, verify: async () => {
      const current = await readFile(file);
      if (!current.equals(bytes) || readReceipt()?.recordHash !== binding.receiptHash) {
        throw failure("Original Integrate agreed main evidence changed");
      }
    } };
  }
  return null;
}

export async function assertNativeTaskHistories({ git, baseCommit, tasks, historyAuthority = null,
  testRepositoryRoot = null, onVerified = null }) {
  if (tasks.length > 1) git = withCompositionObjects(git);
  const evidence = onVerified ? [] : null;
  const histories = [];
  const ancestry = new Map();
  const contains = async (ancestor, descendant) => {
    const key = JSON.stringify([ancestor, descendant]);
    if (!ancestry.has(key)) ancestry.set(key,
      await maybe(git, ["merge-base", "--is-ancestor", ancestor, descendant]) !== null);
    return ancestry.get(key);
  };
  const requests = new Map();
  for (const task of tasks) {
    const taskBase = task.baseCommit || baseCommit;
    // Even an empty result needs its exact Git commit.
    if (taskBase !== baseCommit && !await contains(taskBase, baseCommit)
        || !await contains(taskBase, task.resultCommit)) {
      throw failure(`Task ${task.taskId} requires a main-based result or explicit historical migration`);
    }
    // Integrate and PreRelease integrate the entire selected commit. Task-to-Task
    // merges use regular Git parents and carry no separate workflow receipt.
    const adopted = (historyAuthority?.adoptions ?? []).filter(a => a.taskId === task.taskId
      && a.resultCommit === task.resultCommit);
    const agreedMain = historyAuthority?.agreedMainMetadataBase;
    if (agreedMain && ((agreedMain !== baseCommit && !await contains(agreedMain, baseCommit))
        || !await contains(agreedMain, task.resultCommit))) {
      throw failure("Agreed main is outside the Task metadata history");
    }
    const changedMetadata = String(await git([
      "diff", "--name-only", "--no-renames", "-z", agreedMain ?? taskBase, task.resultCommit,
      "--", "CHANGELOG.md", ":(glob)**/CHANGELOG.md", "package.json", "package-lock.json",
      ":(glob)**/package.json", ":(glob)**/package-lock.json",
    ], { rawOutput: true })).split("\0").filter(Boolean);
    const notes = changedMetadata.filter(file => file !== ROOT_CHANGELOG && matchesMetadata(file, ["CHANGELOG.md"]));
    const projected = await taskSourceProjection(git, task);
    const packages = changedMetadata.filter(file => matchesMetadata(file, ["package.json", "package-lock.json"])
      && !(projected && ["AgentHub/package.json", "AgentHub/package-lock.json"].includes(file)));
    const legacyBases = !agreedMain && (notes.length || packages.length)
      ? await legacyPublishedMetadataBases({ git, task, taskBase, baseCommit, authority: historyAuthority, contains, evidence })
      : [];
    const metadataBases = agreedMain ? [agreedMain] : [...new Set([taskBase, ...(historyAuthority?.metadataBases ?? []),
      ...adopted.map(a => a.adoptedCommit), ...legacyBases])];
    const priorPublication = !agreedMain && packages.length
      ? await testedPublication({ git, task, taskBase, projectRoot: testRepositoryRoot,
        authority: historyAuthority, contains, evidence })
      : null;
    const packageBases = priorPublication && !metadataBases.includes(priorPublication)
      ? [...metadataBases, priorPublication] : metadataBases;
    histories.push({ task, metadataBases, packageBases, notes, packages });
    const addFiles = (commits, files) => {
      if (!files.length) return;
      for (const commit of commits) {
        if (!requests.has(commit)) requests.set(commit, new Set());
        for (const file of files) requests.get(commit).add(file);
      }
    };
    addFiles([task.resultCommit, ...metadataBases], notes);
    addFiles([task.resultCommit, ...packageBases], packages);
  }
  const metadata = new Map();
  for (const [commit, files] of requests) metadata.set(commit, await readNativeMetadataEntries(git, commit, files));
  const packageObjects = new Map();
  for (const { task, packageBases, packages } of histories) {
    for (const commit of [task.resultCommit, ...packageBases]) {
      for (const file of packages) {
        const entry = metadata.get(commit)?.get(file);
        if (entry?.type === "blob") packageObjects.set(entry.oid, entry);
      }
    }
  }
  const packageBytes = new Map();
  const requestedObjects = [...packageObjects.keys()];
  for (let offset = 0; offset < requestedObjects.length; offset += 32) {
    const batch = requestedObjects.slice(offset, offset + 32);
    for (const [oid, bytes] of await sourceBlobs(git, packageObjects, batch)) packageBytes.set(oid, bytes.toString("utf8").trim());
  }
  const packageAt = async (commit, file) => {
    const entry = metadata.get(commit)?.get(file);
    if (!entry) return null;
    if (entry.type !== "blob") return maybe(git, ["show", `${commit}:${file}`]);
    return packageBytes.get(entry.oid);
  };
  const changelogAt = (commit, file) => {
    const entry = metadata.get(commit)?.get(file);
    if (!entry) return null;
    if (entry.type !== "blob") throw failure("Native metadata lookup is malformed or ambiguous");
    return `${entry.mode} ${entry.oid}`;
  };
  for (const { task, metadataBases, packageBases, notes, packages } of histories) {
    for (const file of notes) {
      const entry = changelogAt(task.resultCommit, file);
      const known = metadataBases.map(commit => changelogAt(commit, file));
      if (entry === null || !known.includes(entry)) throw failure(`Task ${task.taskId} changes release-owned CHANGELOG metadata`);
    }
    for (const file of packages) {
      const priors = [];
      for (const commit of packageBases) priors.push(await packageAt(commit, file));
      if (priors.every(bytes => bytes === null)) continue; // New packages are Task content.
      const nextBytes = await packageAt(task.resultCommit, file);
      const next = nextBytes === null ? null : JSON.parse(nextBytes);
      if (!priors.filter(bytes => bytes !== null).map(bytes => JSON.parse(bytes)).some(prior =>
        (prior.version === undefined || prior.version === next?.version)
          && (prior.packages?.[""]?.version === undefined
            || prior.packages[""].version === next?.packages?.[""]?.version))) {
        throw failure(`Task ${task.taskId} changes release-owned package-version metadata: ${file}`);
      }
    }
  }
  if (evidence?.length) onVerified(async () => {
    for (const recheck of evidence) await recheck();
  });
}

async function entries(git, args) {
  return String(await git(args)).split("\0").filter(Boolean).map((entry) => {
    const separator = entry.indexOf("\t");
    if (separator < 0) throw new Error("Invalid native Git index record");
    return [entry.slice(separator + 1), entry.slice(0, separator)];
  });
}

async function requireClean(git) {
  if (String(await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]))) {
    throw failure("Native merge checkout has unsaved or foreign files", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
}

async function requireUntouchedConflict(git, before, result, conflict) {
  if (JSON.stringify(await entries(git, ["ls-files", "--stage", "-z"])) !== JSON.stringify(conflict.stages)
      || String(await git(["ls-files", "--others", "--exclude-standard", "-z"], { rawOutput: true }))) {
    throw failure("Native conflict contains unsaved executor work", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
  const modified = String(await git(["diff-files", "--name-only", "-z"], { rawOutput: true })).split("\0").filter(Boolean);
  if (modified.some(file => !conflict.paths.includes(file))) {
    throw failure("Native automatic worktree bytes changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
  const output = String(await git(["merge-tree", "--write-tree", "--name-only", "-z", before, result],
    { acceptableExitCodes: [1] })).split("\0");
  const automaticTree = output[0];
  for (const file of conflict.paths) {
    // Git's ordinary text conflict uses HEAD in the checkout and the exact
    // first-parent OID in merge-tree. Refuse other driver/marker shapes rather
    // than replacing an executor's uncommitted resolution.
    const body = String(await git(["show", `${automaticTree}:${file}`], { rawOutput: true }));
    const marker = `<<<<<<< ${before}\n`;
    if (!body.includes(marker)) throw failure("Native conflict requires explicit owned resolution", "RELEASE_NATIVE_CHECKOUT_CHANGED");
    const expected = Buffer.from(body.replaceAll(marker, "<<<<<<< HEAD\n"));
    const blob = createHash("sha1").update(`blob ${expected.length}\0`).update(expected).digest("hex");
    if (String(await git(["hash-object", `--path=${file}`, file])) !== blob) {
      throw failure("Native conflict contains unsaved executor resolution", "RELEASE_NATIVE_CHECKOUT_CHANGED");
    }
  }
}

function jsonTokens(body) {
  // Sticky matching consumes every character. Numbers, literals and raw string
  // spellings are atomic, including at either boundary of a conflict range.
  const token = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null|[{}\[\],:]/uy;
  const result = [];
  let offset = 0;
  while (offset < body.length) {
    if (/[ \t\r\n]/u.test(body[offset])) { offset += 1; continue; }
    token.lastIndex = offset;
    const match = token.exec(body);
    if (!match) return null;
    result.push(match[0]);
    offset = token.lastIndex;
  }
  return result;
}

async function retainsJsonConflictContext(git, automaticTree, target, file, rawBody, lines, ranges) {
  if (!file.endsWith(".json") || ranges.length !== 1) return false;
  const automaticEntry = await metadataEntry(git, automaticTree, file);
  const targetEntry = await metadataEntry(git, target, file);
  if (!/^100(?:644|755) /u.test(automaticEntry ?? "")
      || automaticEntry.split(" ")[0] !== targetEntry?.split(" ")[0]) return false;
  const rawTarget = await git(["show", `${target}:${file}`], { rawOutput: true });
  const resolved = String(rawTarget);
  // A replacement character from decoding must not hide distinct Git bytes.
  if (!Buffer.from(String(rawBody)).equals(Buffer.from(rawBody))
      || !Buffer.from(resolved).equals(Buffer.from(rawTarget))) return false;
  try { JSON.parse(resolved); } catch { return false; }
  const [first, last] = ranges[0];
  const prefix = jsonTokens(lines.slice(0, first - 1).join("\n"));
  const suffix = jsonTokens(lines.slice(last).join("\n"));
  const actual = jsonTokens(resolved);
  return prefix !== null && suffix !== null && actual !== null
    && actual.length >= prefix.length + suffix.length
    && prefix.every((token, index) => actual[index] === token)
    && suffix.every((token, index) => actual[actual.length - suffix.length + index] === token);
}

function textConflictRanges(lines, before, result) {
  return conflictMarkerRanges(lines, `<<<<<<< ${before}`, `>>>>>>> ${result}`);
}

function conflictMarkerLine(line) {
  // Git uses the file's line endings for markers. The blob and diff stay raw.
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function conflictMarkerRanges(lines, start, end) {
  const ranges = [];
  let opened = null, separator = false;
  for (const [index, rawLine] of lines.entries()) {
    const line = conflictMarkerLine(rawLine);
    if (line === start) {
      if (opened !== null) return null;
      opened = index + 1; separator = false;
    } else if (opened !== null && line === "=======") {
      if (separator) return null;
      separator = true;
    } else if (line === end) {
      if (opened === null || !separator) return null;
      ranges.push([opened, index + 1]); opened = null;
    }
  }
  return opened === null && ranges.length ? ranges : null;
}

// A conflict belongs to its marker ranges, not to every byte of its file.
// In particular, replacing that whole file with one parent may discard clean
// changes made by another selected Task outside the actual conflict.
async function changesCleanConflictContext(git, automaticTree, target, file, before, result) {
  let rawBody;
  try { rawBody = await git(["show", `${automaticTree}:${file}`], { rawOutput: true }); }
  catch { return true; }
  const lines = String(rawBody).split("\n");
  const start = `<<<<<<< ${before}`, end = `>>>>>>> ${result}`;
  if (!lines.some(line => conflictMarkerLine(line) === start)) {
    // Binary/type/delete conflicts have no text marker ranges. Existing exact
    // parent choices remain ordinary resolution; other bytes need review.
    const entry = async ref => new Map(await entries(git,
      ["--literal-pathspecs", "ls-tree", "--full-tree", "-z", ref, "--", file])).get(file);
    const chosen = await entry(target);
    return chosen !== await entry(before) && chosen !== await entry(result);
  }
  const ranges = conflictMarkerRanges(lines, start, end);
  if (!ranges) return true;
  const patch = String(await git(["--literal-pathspecs", "-c", "diff.algorithm=myers", "diff", "--no-ext-diff", "--no-textconv",
    "--no-renames", "--no-color", "--no-indent-heuristic", "--unified=0", "--inter-hunk-context=0",
    automaticTree, target, "--", file], { rawOutput: true }));
  let hunks = 0;
  for (const match of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gmu)) {
    hunks += 1;
    const first = Number(match[1]), count = match[2] === undefined ? 1 : Number(match[2]);
    if (count === 0) {
      if (!ranges.some(([a, b]) => first >= a - 1 && first <= b)) {
        return !await retainsJsonConflictContext(git, automaticTree, target, file, rawBody, lines, ranges);
      }
    } else {
      let next = first;
      for (const [a, b] of ranges) {
        if (next >= a && next <= b) next = Math.min(first + count, b + 1);
        if (next === first + count) break;
      }
      if (next !== first + count) {
        return !await retainsJsonConflictContext(git, automaticTree, target, file, rawBody, lines, ranges);
      }
    }
  }
  return hunks === 0;
}

// A recorded owned resolution covers its real conflict files, including
// compatibility edits outside marker ranges. Keep structural loss checks:
// choosing an entire parent, deleting clean code, or restoring the other
// parent's clean context is not evidence that selected code was preserved.
async function retainsConflictCleanContext(git, automaticTree, target, file, before, result, baseCommit) {
  const body = String(await git(["show", `${automaticTree}:${file}`], { rawOutput: true }));
  const resolved = String(await git(["show", `${target}:${file}`], { rawOutput: true }));
  const parents = await Promise.all([before, result].map(async commit => {
    const value = await maybe(git, ["show", `${commit}:${file}`], { rawOutput: true });
    return value === null ? null : String(value);
  }));
  const baselineValue = baseCommit ? await maybe(git, ["show", `${baseCommit}:${file}`], { rawOutput: true }) : null;
  const baseline = baselineValue === null ? null : String(baselineValue);
  if (parents.includes(resolved)) return false;
  const ranges = [];
  let opened = null;
  for (const [index, rawLine] of body.split("\n").entries()) {
    const line = conflictMarkerLine(rawLine);
    if (line === `<<<<<<< ${before}`) opened = index + 1;
    if (line === `>>>>>>> ${result}` && opened !== null) {
      ranges.push([opened, index + 1]); opened = null;
    }
  }
  if (opened !== null || !ranges.length) return false;
  const patch = String(await git(["--literal-pathspecs", "-c", "diff.algorithm=myers", "diff", "--no-ext-diff", "--no-textconv",
    "--no-renames", "--no-color", "--no-indent-heuristic", "--unified=0", "--inter-hunk-context=0",
    automaticTree, target, "--", file], { rawOutput: true }));
  if (/^(?:old mode|new mode|deleted file|new file|Binary files)/mu.test(patch)) return false;
  const words = value => value.match(/[A-Za-z0-9_$]+|[^\s]/gu) ?? [];
  const counts = value => {
    const result = new Map();
    for (const word of words(value)) result.set(word, (result.get(word) ?? 0) + 1);
    return result;
  };
  const losesWords = (oldText, newText) => {
    const retained = counts(newText);
    return [...counts(oldText)].some(([word, count]) => count > (retained.get(word) ?? 0));
  };
  const inlineEdit = (oldText, newText) => {
    const oldWords = words(oldText), newWords = words(newText);
    let prefix = 0, suffix = 0;
    while (prefix < Math.min(oldWords.length, newWords.length) && oldWords[prefix] === newWords[prefix]) prefix++;
    while (suffix < Math.min(oldWords.length, newWords.length) - prefix
        && oldWords[oldWords.length - suffix - 1] === newWords[newWords.length - suffix - 1]) suffix++;
    // An inline compatibility edit retains context on the same line. A
    // whole-line deletion, or the same words removed elsewhere in the file,
    // cannot provide evidence for losing this selected line.
    // An argument at a wrapped line's first/last position has only one such
    // boundary. It must still leave that line, rather than remove it entirely.
    if (!prefix && !suffix) return null;
    const retained = [...oldWords.slice(0, prefix), ...oldWords.slice(oldWords.length - suffix)];
    // Delimiters alone are not retained code: uniqueCall(); -> ; loses the
    // complete selected call even when another inline edit removed that call.
    if (!retained.some(word => /^[A-Za-z0-9_$]+$/u.test(word))) return null;
    const removed = oldWords.slice(prefix, oldWords.length - suffix);
    const added = newWords.slice(prefix, newWords.length - suffix);
    // A retained keyword such as return is no evidence for deleting its whole
    // call. A removed call expression must remain inside a retained outer
    // parenthesized expression (for example an optional nested argument).
    const enclosing = oldWords.slice(0, prefix).reduce((depth, word) =>
      depth + (word === "(" ? 1 : word === ")" ? -1 : 0), 0);
    if (removed.includes("(") && enclosing <= 0) return null;
    // A parameter removed from the middle of a declaration can be the last
    // shorthand argument at a caller. Its adjacent comma changes sides; the
    // ordered removed tokens, not a file-wide word count, carry that edit.
    if (removed[0] === ",") removed.shift();
    if (removed.at(-1) === ",") removed.pop();
    return !added.length && removed.length ? removed : null;
  };
  let incomingEdits = null;
  const selectedInlineEdits = async () => {
    if (incomingEdits) return incomingEdits;
    incomingEdits = [];
    // Use Git's actual stage-1 blob, including its virtual merge base. Do not
    // treat the current parent's unique additions as incoming removals.
    const stages = String(await git(["merge-tree", "--write-tree", "-z", before, result],
      { acceptableExitCodes: [1] })).split("\0");
    const stage = stages.find(row => row.slice(row.indexOf("\t") + 1) === file
      && row.slice(0, row.indexOf("\t")).split(" ")[2] === "1");
    if (!stage) return incomingEdits;
    const baseBlob = stage.split(" ")[1];
    const resultBlob = String(await git(["rev-parse", `${result}:${file}`]));
    const delta = String(await git(["-c", "diff.algorithm=myers", "diff", "--no-ext-diff", "--no-textconv", "--no-color",
      "--no-indent-heuristic", "--unified=0", "--inter-hunk-context=0", baseBlob, resultBlob], { rawOutput: true }));
    let inHunk = false;
    let oldLines = [], newLines = [];
    const retainEdits = () => {
      if (oldLines.length !== newLines.length) return;
      for (let index = 0; index < oldLines.length; index++) {
        const edit = inlineEdit(oldLines[index], newLines[index]);
        if (edit) incomingEdits.push(edit);
      }
    };
    for (const line of delta.split("\n")) {
      if (line.startsWith("@@ ")) {
        retainEdits(); inHunk = true; oldLines = []; newLines = [];
      } else if (inHunk && line.startsWith("-")) oldLines.push(line.slice(1));
      else if (inHunk && line.startsWith("+")) newLines.push(line.slice(1));
      else if (inHunk && line.startsWith("\\")) {
        // An unterminated boundary cannot supply a complete inline edit.
        oldLines = []; newLines = []; inHunk = false;
      }
    }
    retainEdits();
    return incomingEdits;
  };
  let sourceLine = 0, removed = [], added = [], markerEdit = false;
  const preserved = async () => {
    if (!removed.some(line => line.trim())) return true;
    const oldBlock = removed.join("\n") + "\n", newBlock = added.join("\n") + "\n";
    // Common to both selected parents is not sufficient: both may have added
    // this same unique code after the composition baseline.
    if (baseline !== null && baseline.includes(oldBlock)) return true;
    // Mixed marker/clean hunks cannot lend their conflict additions to erased
    // unique clean code. Ordinary marker-only edits need no such projection.
    if (markerEdit) return false;
    if (!losesWords(oldBlock, newBlock)) return true;
    if (removed.length !== added.length) return false;
    const available = await selectedInlineEdits();
    for (let index = 0; index < removed.length; index++) {
      if (!losesWords(removed[index], added[index])) continue;
      const edit = inlineEdit(removed[index], added[index]);
      // A shorthand use may omit the declaration's default value, but its
      // removed tokens must still be one contiguous part of that same inline
      // deletion. Never combine unrelated removals or permute their words.
      if (!edit || !available.some(incoming => incoming.some((_, start) =>
        edit.every((word, offset) => incoming[start + offset] === word)))) return false;
    }
    return true;
  };
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/u.exec(line);
    if (hunk) {
      if (!await preserved()) return false;
      sourceLine = Number(hunk[1]); removed = []; added = []; markerEdit = false;
    } else if (sourceLine && line.startsWith("-")) {
      if (!ranges.some(([a, b]) => sourceLine >= a && sourceLine <= b)) removed.push(line.slice(1));
      else markerEdit = true;
      sourceLine++;
    } else if (sourceLine && line.startsWith("+")) added.push(line.slice(1));
    else if (sourceLine && line.startsWith(" ")) sourceLine++;
  }
  return preserved();
}

async function boundAcceptedResolution(git, readAcceptedResolution, taskId, resultCommit, target) {
  if (!taskId || typeof readAcceptedResolution !== "function") return null;
  const accepted = await readAcceptedResolution({ taskId, resultCommit });
  if (!accepted || accepted.taskId !== taskId || accepted.resultCommit !== resultCommit
      || !/^[a-f0-9]{64}$/u.test(accepted.manifestHash ?? "")
      || !Array.isArray(accepted.parents) || accepted.parents.length !== 2
      || accepted.parents[1] !== resultCommit || accepted.commit === target
      || ![accepted.commit, accepted.tree, ...accepted.parents].every(id => /^[a-f0-9]{40}$/u.test(id ?? ""))) return null;
  const { manifestHash, commit, parents, tree } = accepted;
  if (await maybe(git, ["show", "-s", "--format=%P%n%T", commit]) !== `${parents.join(" ")}\n${tree}`) return null;
  return { taskId, resultCommit, manifestHash, commit, parents: [...parents], tree };
}

function exactBlobLines(raw) {
  const bytes = Buffer.from(raw);
  const text = bytes.toString("utf8");
  return !bytes.includes(0) && Buffer.from(text).equals(bytes) ? text.split("\n") : null;
}

function cleanDuplicateDeletions(patch, ranges, lineCount) {
  const removed = new Set();
  for (const match of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/gmu)) {
    const first = Number(match[1]), count = Number(match[2] ?? 1);
    const last = first + Math.max(0, count - 1);
    if (ranges.some(([a, b]) => first >= (count ? a : a - 1) && last <= b)) continue;
    if (!count || Number(match[3] ?? 1) !== 0 || last > lineCount
        || ranges.some(([a, b]) => first <= b && last >= a)) return null;
    for (let line = first; line <= last; line++) removed.add(line - 1);
  }
  return removed.size ? removed : null;
}

function hasExactAnchoredBlock(lines, block) {
  const first = lines.indexOf(block[0]);
  return first >= 0 && first === lines.lastIndexOf(block[0])
    && lines.indexOf(block.at(-1)) === first + block.length - 1
    && lines.lastIndexOf(block.at(-1)) === first + block.length - 1
    && block.every((line, offset) => line === lines[first + offset]);
}

// This only removes complete duplicate lines added independently by both
// sides. The previous accepted blob fixes the surviving location between the
// same two unique anchors. Every other clean byte is still required by Git.
async function preservesAcceptedDuplicates(git, acceptedGit, accepted, automaticTree, target, file, before, result) {
  const [autoEntry, targetEntry, acceptedEntry, merge] = await Promise.all([
    metadataEntry(git, automaticTree, file), metadataEntry(git, target, file), metadataEntry(acceptedGit, accepted.tree, file),
    git(["merge-tree", "--write-tree", "-z", before, result], { acceptableExitCodes: [1] }),
  ]);
  const mode = autoEntry?.split(" ")[0];
  if (!/^100(?:644|755)$/u.test(mode ?? "") || [targetEntry, acceptedEntry].some(entry => entry?.split(" ")[0] !== mode)) return false;
  const records = String(merge).split("\0");
  if (records.shift() !== automaticTree) return false;
  const stages = new Map();
  for (const row of records) {
    if (!row) break;
    const stage = /^(\d{6}) ([a-f0-9]{40}) ([123])\t([^]*)$/u.exec(row);
    if (!stage) return false;
    if (stage[4] !== file) continue;
    if (stage[1] !== mode || stages.has(stage[3])) return false;
    stages.set(stage[3], stage[2]);
  }
  const targetBlob = targetEntry.split(" ")[1];
  if (stages.size !== 3 || stages.get("2") === targetBlob || stages.get("3") === targetBlob) return false;
  const [automatic, candidate, historical, base, left, right] = await Promise.all([
    [git, autoEntry], [git, targetEntry], [acceptedGit, acceptedEntry],
    ...["1", "2", "3"].map(stage => [git, `${mode} ${stages.get(stage)}`]),
  ].map(async ([owner, entry]) => exactBlobLines(await owner(["cat-file", "blob", entry.split(" ")[1]], { rawOutput: true }))));
  if (![automatic, candidate, historical, base, left, right].every(Boolean)) return false;
  const ranges = conflictMarkerRanges(automatic, `<<<<<<< ${before}`, `>>>>>>> ${result}`);
  if (!ranges) return false;
  const patch = String(await git(["--literal-pathspecs", "-c", "diff.algorithm=myers", "diff", "--no-ext-diff",
    "--no-textconv", "--no-renames", "--no-color", "--no-indent-heuristic", "--unified=0", "--inter-hunk-context=0",
    automaticTree, target, "--", file], { rawOutput: true }));
  const removed = cleanDuplicateDeletions(patch, ranges, automatic.length);
  if (!removed) return false;
  for (const index of removed) {
    const line = automatic[index];
    if (!line.trim() || base.includes(line) || [left, right, candidate, historical]
      .some(lines => lines.indexOf(line) < 0 || lines.indexOf(line) !== lines.lastIndexOf(line))) return false;
    const first = automatic.indexOf(line), last = automatic.lastIndexOf(line);
    if (first === last || automatic.indexOf(line, first + 1) !== last || removed.has(first === index ? last : first)) return false;
    const start = first - 1, end = last + 1;
    if (!automatic[start]?.trim() || !automatic[end]?.trim() || removed.has(start) || removed.has(end)
        || ranges.some(([a, b]) => start + 1 <= b && end + 1 >= a)) return false;
    const block = automatic.slice(start, end + 1).filter((_, offset) => !removed.has(start + offset));
    if (!hasExactAnchoredBlock(candidate, block) || !hasExactAnchoredBlock(historical, block)) return false;
  }
  return true;
}

async function publishedTaskReplayBase({ git, baseCommit, tasks, identity }) {
  // TaskGit seals this repository publication in the original Integrate intent and
  // revalidates it through its existing source/origin/CAS fences. It is not a
  // new Task base or authority inferred from dev, a remote ref or merge output.
  const publication = identity.policy === "native-dev-merge-v1"
    ? identity.nativeHistoryAuthority?.publishedMetadata : null;
  if (!publication) return { publishedBase: null, publication, commonBases: [] };
  const task = tasks[0];
  if (tasks.length !== 1 || identity.taskId !== task.taskId || identity.resultCommit !== task.resultCommit
      || identity.before !== baseCommit || !publication.generation || !publication.repositoryRoot
      || !/^[a-f0-9]{64}$/u.test(publication.recordHash)
      || !/^[a-f0-9]{40}$/u.test(publication.commit) || !/^[a-f0-9]{40}$/u.test(publication.tree)
      || identity.nativeHistoryAuthority.baseline
      || identity.nativeHistoryAuthority.sourcePublication
        && identity.nativeHistoryAuthority.sourcePublication.revision !== publication.commit
      || String(await git(["rev-parse", `${publication.commit}^{tree}`])) !== publication.tree) {
    throw failure("Native Integrate published content authority changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
  // A repeated Integrate may share an earlier own result with dev. Replay the
  // full delta from the sealed publication when the common base is unique
  // and contains it. Multiple or foreign bases confer no authority here.
  const mergeBase = String(await git(["merge-base", "--all", baseCommit, task.resultCommit]));
  const commonBases = mergeBase.split(/\r?\n/u);
  if (mergeBase !== publication.commit && (!/^[a-f0-9]{40}$/u.test(mergeBase)
      || await maybe(git, ["merge-base", "--is-ancestor", publication.commit, mergeBase]) === null)) {
    return { publishedBase: null, publication, commonBases };
  }
  if (await maybe(git, ["merge-base", "--is-ancestor", task.baseCommit || baseCommit, publication.commit]) === null) {
    // An older publication can be part of the shared history without owning
    // this Task's delta. Use the original Claim when the captured main agrees
    // and the unique common base actually contains it. An earlier own result in
    // dev must not narrow replay to just the newest Task commit.
    const claimBase = task.baseCommit;
    if (/^[a-f0-9]{40}$/u.test(claimBase ?? "") && claimBase === identity.mainCommit
        && await maybe(git, ["merge-base", "--is-ancestor", publication.commit, claimBase]) !== null
        && await maybe(git, ["merge-base", "--is-ancestor", claimBase, mergeBase]) !== null) {
      return { publishedBase: null, publication, commonBases };
    }
    throw failure("Native Test published content base is outside its agreed history", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
  return { publishedBase: publication.commit, publication, commonBases };
}

function repeatedTestCommonBase(commonBases, agreedMainBase) {
  const commits = String(commonBases).split(/\r?\n/u);
  if (commits.length !== 2 || !commits.includes(agreedMainBase)) return null;
  const prior = commits.find(commit => commit !== agreedMainBase);
  return /^[a-f0-9]{40}$/u.test(prior ?? "") ? prior : null;
}

async function confirmsRepeatedTestGit(git, proof, currentDev) {
  if (![proof.resultCommit, proof.before, proof.devCommit, proof.devTree]
    .every(value => /^[a-f0-9]{40}$/u.test(value ?? ""))) return false;
  const identity = await maybe(git, ["show", "-s", "--format=%P%n%T", proof.devCommit]);
  return identity === `${proof.before} ${proof.resultCommit}\n${proof.devTree}`
    && await maybe(git, ["merge-base", "--is-ancestor", proof.devCommit, currentDev]) !== null;
}

export async function readRepeatedNativeTest({ git, dataDir, snapshot, dev, agreedMainBase, expected }) {
  const common = await git(["merge-base", "--all", dev.headCommit, snapshot.headCommit], { acceptableExitCodes: [1] });
  const resultCommit = repeatedTestCommonBase(common, agreedMainBase);
  if (resultCommit) {
    const databaseFile = path.join(dataDir, "journal.sqlite");
    const present = await access(databaseFile).then(() => true, error => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (present) {
      const store = new TaskBoardStore({ databaseFile, readOnly: true });
      let tests;
      try {
        tests = store.committedNativeTestsForResult({ taskId: snapshot.taskId, projectRoot: snapshot.repositoryRoot,
          resultCommit, operationId: expected?.operationId ?? null });
      } finally { store.close(); }
      for (const test of tests) {
        const file = nativeIntegrationRecordFile(dataDir, snapshot.taskId, snapshot.repositoryRoot, test.operationId);
        const bytes = await readFile(file).catch(error => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (bytes === null) continue;
        const record = JSON.parse(bytes.toString("utf8"));
        if (record.version !== 1 || record.kind !== "native-task-integration-v1" || record.phase !== "prepared"
          || record.operationId !== test.operationId || record.target !== test.devCommit || record.mainCommit !== agreedMainBase
          || record.snapshot?.taskId !== snapshot.taskId || record.snapshot?.headCommit !== resultCommit
          || record.snapshot.baseCommit !== snapshot.baseCommit
          || canonicalPath(record.snapshot.repositoryRoot ?? "") !== canonicalPath(snapshot.repositoryRoot)) continue;
        const proof = { operationId: test.operationId, resultCommit, devCommit: test.devCommit,
          before: record.before, devTree: record.targetTree, journalSha256: createHash("sha256").update(bytes).digest("hex") };
        if ((!expected || JSON.stringify(proof) === JSON.stringify(expected))
          && await confirmsRepeatedTestGit(git, proof, dev.headCommit)) return proof;
      }
    }
  }
  if (expected) throw failure("Previous native Test authority changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  return null;
}

async function agreedMainTaskReplayBase({ git, baseCommit, tasks, identity }) {
  const authority = identity.policy === "native-dev-merge-v1" ? identity.nativeHistoryAuthority : null;
  if (!authority || !Object.hasOwn(authority, "agreedMainBase")) return null;
  const { claimBase, agreedMainBase } = authority;
  const [task] = tasks;
  if (tasks.length !== 1 || identity.taskId !== task.taskId || identity.resultCommit !== task.resultCommit
      || identity.before !== baseCommit || identity.mainCommit !== agreedMainBase || task.baseCommit !== claimBase
      || !/^[a-f0-9]{40}$/u.test(agreedMainBase) || !/^[a-f0-9]{40}$/u.test(claimBase) || claimBase === agreedMainBase
      || authority.baseline !== null || !Array.isArray(authority.adoptions) || authority.adoptions.length
      || authority.sourcePublication || authority.publishedMetadata || authority.publishedHistoryMetadata
      || await maybe(git, ["merge-base", "--is-ancestor", claimBase, agreedMainBase]) === null) {
    throw failure("Native Test agreed main content authority changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
  // A repeated Test can share an earlier own result. Such a common commit
  // proves ancestry but must not replace the sealed replay base.
  const commonBase = await git(["merge-base", "--all", baseCommit, task.resultCommit], { acceptableExitCodes: [1] });
  if (authority.repeatedTest) {
    const proof = authority.repeatedTest;
    if (repeatedTestCommonBase(commonBase, agreedMainBase) !== proof.resultCommit
      || !proof.operationId || !/^[0-9a-f]{64}$/u.test(proof.journalSha256 ?? "")
      || !await confirmsRepeatedTestGit(git, proof, baseCommit)) {
      throw failure("Previous native Test authority changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
    }
    return agreedMainBase;
  }
  if (commonBase === agreedMainBase) return agreedMainBase;
  return /^[a-f0-9]{40}$/u.test(commonBase)
    && await maybe(git, ["merge-base", "--is-ancestor", agreedMainBase, commonBase]) !== null ? agreedMainBase : null;
}

// A replay can reinsert a complete block already present in the composition.
// Treat only byte-identical additions as idempotent; deletion, replacement,
// binary and mode changes still need their actual native merge evidence.
async function repeatsRetainedContent(git, head, replayTree, file) {
  const patch = String(await git(["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv",
    "--no-renames", "--no-color", "--unified=0", head, replayTree, "--", file], { rawOutput: true }));
  if (/^(?:old mode|new mode|deleted file|new file|Binary files)/mu.test(patch)) return false;
  const rawBody = await git(["show", `${head}:${file}`], { rawOutput: true });
  const body = String(rawBody);
  let block = null, additions = 0, removed = false;
  const retained = () => block !== null && block.length > 0 && body.includes(block.join("\n") + "\n");
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@ ")) {
      if (block !== null && !retained()) return false;
      block = []; additions += 1;
    } else if (block !== null) {
      if (line.startsWith("+")) block.push(line.slice(1));
      else if (line.startsWith("-")) {
        removed = true;
        if (line.slice(1).trim() !== "") return false;
      } else if (line.startsWith("\\")) return false;
    }
  }
  if (additions > 0 && retained()) return true;
  if (additions !== 1 || removed) return false;
  // Git can slide an insertion across an identical method header. Prove one
  // literal insertion against the complete bytes, rather than its hunk layout.
  const current = Buffer.from(rawBody);
  const replay = Buffer.from(await git(["show", `${replayTree}:${file}`], { rawOutput: true }));
  if (!exactRepeatedInsertion(current, replay)) return false;
  const currentEntry = await metadataEntry(git, head, file);
  const replayEntry = await metadataEntry(git, replayTree, file);
  return /^100(?:644|755) [a-f0-9]{40}$/u.test(currentEntry ?? "")
    && currentEntry.split(" ")[0] === replayEntry?.split(" ")[0];
}

function exactRepeatedInsertion(current, replay, wholeLines = false) {
  if (replay.length <= current.length || current.includes(0) || replay.includes(0)
      || !Buffer.from(String(current)).equals(current) || !Buffer.from(String(replay)).equals(replay)) return null;
  let suffix = 0;
  while (suffix < current.length && current[current.length - 1 - suffix] === replay[replay.length - 1 - suffix]) suffix++;
  let offset = current.length - suffix;
  if (wholeLines && offset > 0 && current[offset - 1] !== 10) {
    // The maximal suffix can rotate shared line-ending bytes into the block.
    // Realign only when the full byte comparison below proves the same edit.
    const newline = current.indexOf(10, offset);
    if (newline < 0) return null;
    offset = newline + 1;
  }
  const insertion = replay.subarray(offset, offset + replay.length - current.length);
  if ((wholeLines && insertion.at(-1) !== 10) || !current.includes(insertion)
      || !Buffer.concat([current.subarray(0, offset), insertion, current.subarray(offset)]).equals(replay)) return null;
  return { offset, insertion };
}

// A later selected automatic edit can change a file whose earlier owned
// resolution already proved its combined content. Re-prove that content at
// every subsequent native step; an ancestor or an old path stamp is not proof.
async function retainsOrderedResolution({ git, baseCommit, merges, resolutions, head, file }) {
  const prior = resolutions.findLast(item => item.conflictPaths.includes(file));
  if (!prior) return false;
  const index = merges.findIndex(step => step.commit === prior.commit
    && step.resultCommit === prior.binding.parents[1]);
  if (index < 0 || index === merges.length - 1) return false;
  const entry = async revision => new Map(await entries(git,
    ["--literal-pathspecs", "ls-tree", "--full-tree", "-z", revision, "--", file])).get(file);
  let retained = prior.commit;
  let before = await entry(retained);
  for (const step of merges.slice(index + 1)) {
    const after = await entry(step.commit);
    if (after !== before) {
      // New credit is confined to the exact clean automatic text entry. A
      // changed mode/type, binary payload or unbound resolution keeps refusal.
      if (!/^100(?:644|755) blob [a-f0-9]{40}$/u.test(before ?? "")
          || before.split(" ")[0] !== after?.split(" ")[0]) return false;
      const actual = resolutions.find(item => item.commit === step.commit
        && item.binding.parents[0] === retained && item.binding.parents[1] === step.resultCommit);
      if (!actual || actual.conflictPaths.includes(file)
          || await entry(actual.binding.automaticTree) !== after) return false;
      const delta = String(await git(["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv",
        "--numstat", retained, step.commit, "--", file], { rawOutput: true }));
      if (/^-\t-\t/mu.test(delta)) return false;
      const replay = String(await git(["merge-tree", "--write-tree", "--name-only", "-z",
        `--merge-base=${baseCommit}`, step.commit, retained], { acceptableExitCodes: [1] })).split("\0");
      const replayTree = replay.shift();
      if (!/^[a-f0-9]{40}$/u.test(replayTree)) return false;
      const boundary = replay.indexOf("");
      if (replay.slice(0, boundary < 0 ? replay.length : boundary).includes(file)) return false;
      if (await entry(replayTree) !== after
          && !await repeatsRetainedContent(git, step.commit, replayTree, file)) return false;
    }
    retained = step.commit;
    before = after;
  }
  return retained === head;
}

export async function historicalSelectedBase(git, historicalBase, task) {
  const taskBase = task.baseCommit ?? historicalBase;
  if (taskBase === historicalBase) return taskBase;
  const commonBase = String(await git(["merge-base", "--all", historicalBase, task.resultCommit],
    { acceptableExitCodes: [1] }));
  return /^[a-f0-9]{40}$/u.test(commonBase) && commonBase !== task.resultCommit
      && await maybe(git, ["merge-base", "--is-ancestor", taskBase, commonBase]) !== null
    ? commonBase : taskBase;
}

async function retainedReplayBatch(git, replays) {
  // A row carries the same exact base and sides as each individual replay.
  // Suppress messages so each record ends after its NUL-delimited conflict paths.
  const input = replays.map(({ replayBase, replayBefore, replayInput }) => {
    if (![replayBase, replayBefore, replayInput].every(value => /^[a-f0-9]{40}$/u.test(value))) {
      throw failure("Selected Task content replay is unavailable");
    }
    return `${replayBase} -- ${replayBefore} ${replayInput}\n`;
  }).join("");
  const raw = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", "--stdin"],
    { input, rawOutput: true });
  const records = String(raw).split("\0");
  let offset = 0;
  const results = [];
  for (const replay of replays) {
    const status = records[offset++];
    const replayTree = records[offset++];
    const end = records.indexOf("", offset);
    if (!["0", "1"].includes(status) || !/^[a-f0-9]{40}$/u.test(replayTree ?? "")
        || end < 0 || status === "1" && end !== offset) {
      throw failure("Selected Task content replay is unavailable");
    }
    results.push({ ...replay, replayTree, conflicts: new Set(records.slice(offset, end)) });
    offset = end + 1;
  }
  if (offset !== records.length - 1 || records[offset] !== "") throw failure("Selected Task content replay is unavailable");
  return results;
}

async function retainedReplayDifferences(git, tree, replays, paths) {
  const compared = [...new Set(replays.map(replay => replay.replayTree))].filter(replayTree => replayTree !== tree);
  const changes = new Map();
  if (!compared.length) return changes;
  const input = compared.map(replayTree => `${tree} ${replayTree}\n`).join("");
  const raw = await git(["--literal-pathspecs", "diff-tree", "--stdin", "-r", "--raw", "--no-abbrev", "--no-renames",
    "--no-relative", "--ignore-submodules=none", "-z", "--", ...paths], { input, rawOutput: true });
  const output = String(raw);
  let offset = 0;
  for (const replayTree of compared) {
    const header = `${tree} ${replayTree}\n`;
    if (!output.startsWith(header, offset)) throw failure("Selected Task content difference is unavailable");
    offset += header.length;
    const files = new Set();
    while (output[offset] === ":") {
      const separator = output.indexOf("\0", offset);
      const end = output.indexOf("\0", separator + 1);
      if (separator <= offset || end <= separator + 1
          || !/^:[0-7]{6} [0-7]{6} [a-f0-9]{40} [a-f0-9]{40} [ADMT]$/u.test(output.slice(offset, separator))) {
        throw failure("Selected Task content difference is unavailable");
      }
      files.add(output.slice(separator + 1, end));
      offset = end + 1;
    }
    changes.set(replayTree, files);
  }
  if (offset !== output.length) throw failure("Selected Task content difference is unavailable");
  return changes;
}

// Keep line positions anchored to one old Git blob, even when the same
// text occurs more than once. Zero-length ranges mark insertions only.
async function retainedLineRanges(git, before, after) {
  if (before === after) return [];
  const patch = await git(["-c", "diff.algorithm=myers", "diff", "--no-ext-diff", "--no-textconv",
    "--no-renames", "--no-color", "--no-indent-heuristic", "--unified=0", "--inter-hunk-context=0",
    before, after], { rawOutput: true });
  const ranges = [...String(patch).matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu)]
    .map(([, oldStart, oldCount = "1", newStart, newCount = "1"]) => ({
      oldStart: Number(oldStart) - Number(oldCount !== "0"), oldCount: Number(oldCount),
      newStart: Number(newStart) - Number(newCount !== "0"), newCount: Number(newCount),
    }));
  return ranges.length && Buffer.from(String(patch)).equals(Buffer.from(patch)) ? ranges : null;
}

function unchangedLineAt(line, ranges) {
  let shift = 0;
  for (const { oldStart, oldCount, newStart, newCount } of ranges) {
    if (line < oldStart) break;
    if (line < oldStart + oldCount) return null;
    shift = newStart + newCount - oldStart - oldCount;
  }
  return line + shift;
}

async function retainsConfirmedPrefixLines(git, { prefixBlob, candidateBlob, incomingBlobs }) {
  const candidate = await retainedLineRanges(git, prefixBlob, candidateBlob);
  if (!candidate) return false;
  if (candidate.every(({ oldCount }) => oldCount === 0)) return true;
  const incoming = [];
  for (const blob of incomingBlobs) {
    const ranges = await retainedLineRanges(git, prefixBlob, blob);
    if (!ranges) return false;
    incoming.push(ranges);
  }
  // The confirmed prefix includes earlier conflict resolutions. A line
  // preserved by both choices of the incoming merge must survive here too.
  for (const { oldStart, oldCount } of candidate) {
    for (let line = oldStart; line < oldStart + oldCount; line++) {
      if (incoming.every(side => unchangedLineAt(line, side) !== null)) return false;
    }
  }
  return true;
}

async function repeatsConfirmedPrefixInsertion(git, { prefixBlob, candidateBlob, newWanted, incomingBlobs }) {
  // Both incoming merge choices must produce the candidate file. Its adjacent
  // copy must survive from the confirmed prefix, even if it moved by line offset.
  if (!incomingBlobs.every(blob => blob === candidateBlob)) return false;
  const [candidate, wanted] = await Promise.all([candidateBlob, newWanted]
    .map(oid => git(["cat-file", "blob", oid], { rawOutput: true })));
  const repeated = exactRepeatedInsertion(candidate, wanted, true);
  if (!repeated) return false;
  const { offset, insertion } = repeated;
  if (!candidate.subarray(offset, offset + insertion.length).equals(insertion)) return false;
  const firstLine = String(candidate.subarray(0, offset)).split("\n").length - 1;
  const lineCount = String(insertion).split("\n").length - 1;
  const ranges = await retainedLineRanges(git, candidateBlob, prefixBlob);
  if (!ranges) return false;
  const confirmedStart = unchangedLineAt(firstLine, ranges);
  if (confirmedStart === null) return false;
  for (let i = 1; i < lineCount; i++) {
    if (unchangedLineAt(firstLine + i, ranges) !== confirmedStart + i) return false;
  }
  return true;
}

async function retainsHistoricalReplayConflicts(git, file, prefixReplay, replay) {
  const rawPrefix = String(await git(["merge-tree", "--write-tree", "--name-only", "-z",
    `--merge-base=${prefixReplay.replayBase}`, prefixReplay.replayBefore, prefixReplay.replayInput],
  { acceptableExitCodes: [1] })).split("\0");
  const prefixTree = rawPrefix.shift();
  if (!/^[a-f0-9]{40}$/u.test(prefixTree)) return false;
  const endOfPaths = rawPrefix.indexOf("");
  if (endOfPaths < 0 || !rawPrefix.slice(0, endOfPaths).includes(file)) return false;
  const conflictBlob = async (tree, head) => {
    const entry = await metadataEntry(git, tree, file);
    if (!/^100(?:644|755) [a-f0-9]{40}$/u.test(entry ?? "")) return null;
    const blob = entry.slice(7);
    const body = await git(["cat-file", "blob", blob], { rawOutput: true });
    const value = String(body);
    if (body.includes(0) || !Buffer.from(value).equals(body)) return null;
    const lines = value.split("\n");
    return { blob, lines, conflicts: textConflictRanges(lines, head, replay.replayInput) };
  };
  const [before, after] = await Promise.all([
    conflictBlob(prefixTree, prefixReplay.replayBefore), conflictBlob(replay.replayTree, replay.replayBefore),
  ]);
  if (!before?.conflicts?.length || before.conflicts.length !== after?.conflicts?.length) return false;
  const ranges = await retainedLineRanges(git, after.blob, before.blob);
  if (!ranges) return false;
  // The left marker names a different head. Both conflict payloads, the
  // separator and the closing marker must map back to the same old block.
  return after.conflicts.every(([first, last], index) => {
    const [oldFirst, oldLast] = before.conflicts[index];
    if (last - first !== oldLast - oldFirst) return false;
    for (let offset = 0; offset < last - first; offset++) {
      if (unchangedLineAt(first + offset, ranges) !== oldFirst + offset
          || after.lines[first + offset] !== before.lines[oldFirst + offset]) return false;
    }
    return true;
  });
}

function retainedIncomingTree(raw) {
  if (!raw || !Buffer.from(String(raw)).equals(Buffer.from(raw))) return null;
  const [status, tree, ...fields] = String(raw).split("\0");
  if (fields.pop() !== "" || fields.at(-1) !== "" || !/^[a-f0-9]{40}$/u.test(tree ?? "")) return null;
  const recordEnd = fields.length - 1;
  const separator = fields.indexOf("");
  if (separator < 0) return null;
  const isPath = file => file.split("/").every(part => part && part !== "." && part !== "..");
  const conflicts = new Set(fields.slice(0, separator));
  if (![...conflicts].every(isPath)) return null;
  let hasConflictMessage = false;
  for (let offset = separator + 1; offset < recordEnd;) {
    const count = fields[offset++];
    if (!/^[1-9][0-9]*$/u.test(count) || Number(count) > recordEnd - offset - 2) return null;
    const end = offset + Number(count);
    const paths = fields.slice(offset, end);
    const [type, message] = fields.slice(end, end + 2);
    if (!paths.every(isPath) || !message) return null;
    if (type !== "Auto-merging") {
      if (!/^CONFLICT \([^()]+\)$/u.test(type)) return null;
      hasConflictMessage = true;
      for (const file of paths) conflicts.add(file);
    }
    offset = end + 2;
  }
  if (status === "1" ? conflicts.size !== 0 : status !== "0" || !hasConflictMessage) return null;
  return { tree, conflicts };
}

async function retainedIncomingTrees(git, prefix, candidate) {
  const [before, incoming, extra] = String(await git(["show", "-s", "--format=%P", candidate])).split(" ");
  if (before !== prefix || ![before, incoming].every(oid => /^[a-f0-9]{40}$/u.test(oid ?? ""))
      || extra !== undefined) return null;
  const trees = [];
  for (const side of ["-Xours", "-Xtheirs"]) {
    // Logical directory conflicts may have no unmerged index stage.
    const raw = await maybe(git, ["merge-tree", "--write-tree", "--name-only", "--messages", "-z", side, "--stdin"],
      { input: `${before} ${incoming}\n`, rawOutput: true });
    const replay = retainedIncomingTree(raw);
    if (!replay) return null;
    trees.push(replay);
  }
  return trees;
}

// The confirmed prefix can already carry a resolution that retired an old
// insertion. Replaying a historical Task can try to add it back. Transport
// only that insertion debt from the exact prefix and check that the new
// replay adds nothing beyond it. Any unproved difference remains missing.
async function retainedLegacyInsertions(git, { prefixReplay, replay, missing, readIncomingTrees }) {
  if (prefixReplay.replayBase !== replay.replayBase || prefixReplay.replayInput !== replay.replayInput) return missing;
  const paths = missing.filter(file => replay.conflicts.has(file) && !file.includes("\uFFFD"));
  if (!paths.length) return missing;
  const cleanSide = async ({ replayBase, replayBefore, replayInput }) => {
    const tree = await maybe(git, ["merge-tree", "--write-tree", "--name-only", "-z", "-Xours",
      `--merge-base=${replayBase}`, replayBefore, replayInput]);
    const [oid, end, extra] = String(tree).split("\0");
    return /^[a-f0-9]{40}$/u.test(oid) && end === "" && extra === undefined ? oid : null;
  };
  const oldReplay = await cleanSide(prefixReplay);
  const newReplay = await cleanSide(replay);
  if (!oldReplay || !newReplay) return missing;
  const oldHead = prefixReplay.replayBefore;
  const newHead = replay.replayBefore;
  const incoming = await readIncomingTrees();
  if (!incoming) return missing;
  const incomingTrees = incoming.map(side => side.tree);
  const incomingConflicts = incoming.flatMap(side => [...side.conflicts]);
  const merge = (ours, base, theirs) => maybe(git, ["merge-file", "--object-id", ours, base, theirs]);
  const additionsOnly = async (before, after) => before !== after && /^[1-9][0-9]*\t0\t/u.test(
    String(await git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", before, after])));
  const proven = new Set();
  for (const file of paths) {
    if (incomingConflicts.some(conflict => conflict === file || conflict.startsWith(file + "/")
        || file.startsWith(conflict + "/"))) continue;
    const entries = [];
    for (const ref of [replay.replayBase, replay.replayInput, oldHead, newHead, oldReplay, newReplay, ...incomingTrees]) {
      entries.push(await metadataEntry(git, ref, file));
    }
    if (entries.some(value => !/^100(?:644|755) [a-f0-9]{40}$/u.test(value ?? ""))
        || !entries.every(value => value.slice(0, 6) === entries[0].slice(0, 6))) continue;
    const [prefixBlob, candidateBlob, oldWanted, newWanted, ...incomingBlobs] = entries.slice(2).map(value => value.slice(7));
    if (oldWanted === prefixBlob) {
      if (await repeatsConfirmedPrefixInsertion(git, { prefixBlob, candidateBlob, newWanted, incomingBlobs })
          && await retainsHistoricalReplayConflicts(git, file, prefixReplay, replay)) proven.add(file);
      continue;
    }
    if (!await additionsOnly(prefixBlob, oldWanted) || !await additionsOnly(candidateBlob, newWanted)) continue;
    const allowed = await merge(candidateBlob, prefixBlob, oldWanted);
    if (!/^[a-f0-9]{40}$/u.test(allowed ?? "") || !await additionsOnly(candidateBlob, allowed)) continue;
    if (await merge(newWanted, candidateBlob, allowed) === allowed
        && await retainsConfirmedPrefixLines(git, { prefixBlob, candidateBlob, incomingBlobs })) {
      proven.add(file);
    }
  }
  return missing.filter(file => !proven.has(file));
}

async function* selectedContentReplays(git, tasks, prepareReplay, { batched, virtualReplay, tree, scopedPaths }) {
  // Bound the amount of prepared replay output held before checking its paths.
  const batchSize = batched ? 32 : 1;
  for (let offset = 0; offset < tasks.length; offset += batchSize) {
    const replays = [];
    for (const task of tasks.slice(offset, offset + batchSize)) replays.push(await prepareReplay(task));
    if (replays.length > 1) {
      const merged = await retainedReplayBatch(git, replays);
      const changes = scopedPaths && await retainedReplayDifferences(git, tree, merged, scopedPaths);
      for (const replay of merged) yield { ...replay, changedPaths: changes?.get(replay.replayTree) };
      continue;
    }
    const [{ replayBase, replayBefore, replayInput }] = replays;
    const output = String(await git(["merge-tree", "--write-tree", "--name-only", "-z",
      ...(virtualReplay ? [] : [`--merge-base=${replayBase}`]),
      replayBefore, replayInput], { acceptableExitCodes: [1] })).split("\0");
    const replayTree = output.shift();
    if (!/^[a-f0-9]{40}$/u.test(replayTree)) throw failure("Selected Task content replay is unavailable");
    const conflicts = new Set();
    for (const file of output) { if (!file) break; conflicts.add(file); }
    yield { ...replays[0], replayTree, conflicts };
  }
}

// Reachability alone does not prove content. Reproduce each selected delta, but
// retain the actual automatic context and verified conflict resolutions instead
// of requiring a message to authorize that same Git evidence.
async function assertSelectedContent({ git, baseCommit, tasks, head, tree, resolutions, identity, merges,
  manualCompatibilityReview = null, verifyManualReview = null, root = null, retainedContent = null,
  contentPaths = null, retainedTasksContained = false, confirmedPrefix = null }) {
  const compatibility = await verifyManualCompatibility({ git, root, identity, head,
    proof: manualCompatibilityReview, verifyReview: verifyManualReview });
  const virtualReplay = await publishedVirtualReplay({ git, identity, baseCommit, tasks });
  // Read the same immutable base set once within this fresh content proof.
  const { publishedBase, publication, commonBases } = await publishedTaskReplayBase({ git, baseCommit, tasks, identity });
  const agreedMainBase = publishedBase ? null : await agreedMainTaskReplayBase({ git, baseCommit, tasks, identity });
  let inheritedPublication = commonBases.includes(publication?.commit);
  if (publication && !inheritedPublication && commonBases.length) {
    // Dependency tips can replace the publication itself as the real common
    // bases. Only all of those exact tips containing the same sealed publication
    // extend the existing automatic-absence proof, never the replay boundary.
    inheritedPublication = true;
    for (const commonBase of commonBases) {
      if (await maybe(git, ["merge-base", "--is-ancestor", publication.commit, commonBase]) === null) {
        inheritedPublication = false;
        break;
      }
    }
  }
  const inherited = publication
    && inheritedPublication
    && (publishedBase !== null
      || await maybe(git, ["merge-base", "--is-ancestor", tasks[0].baseCommit || baseCommit, publication.commit]) !== null)
    ? new Map(await entries(git, ["ls-tree", "-r", "-z", publication.commit])) : new Map();
  const capturedComposition = identity.policy === NATIVE_RELEASE_POLICY && identity.baseCommit === baseCommit
    && Array.isArray(identity.tasks) && taskGitIdentityHash(identity.tasks) === taskGitIdentityHash(tasks);
  const append = identity.commonGitAppend;
  const contentBase = identity.retainedContentBase ?? identity.commonGitAppend?.contentReplayBase ?? null;
  if (contentBase && (!/^[a-f0-9]{40}$/u.test(contentBase)
      || await maybe(git, ["merge-base", "--is-ancestor", contentBase, head]) === null)) {
    throw failure("Selected content base is outside the candidate history");
  }
  const treeEntries = new Map();
  // Keep the whole merge-tree replay, including rename and directory conflict
  // resolution. Only limit the subsequent inventory of the paths being compared.
  // A decoded Git path may contain a replacement character for a raw byte.
  // Preserve the full inventory when the literal command argument cannot round-trip it.
  const scopedPaths = contentPaths?.length && !contentPaths.some(file => file.includes("\uFFFD"))
      && Buffer.byteLength(JSON.stringify(contentPaths)) < 12_000
    ? contentPaths : null;
  const inventory = async tree => {
    if (!treeEntries.has(tree)) {
      const args = scopedPaths
        ? ["--literal-pathspecs", "ls-tree", "--full-tree", "-r", "-z", tree, "--", ...scopedPaths]
        : ["ls-tree", "-r", "-z", tree];
      treeEntries.set(tree, new Map(await entries(git, args)));
    }
    return treeEntries.get(tree);
  };
  const target = await inventory(tree);
  const resolvedPaths = new Set();
  for (const { binding, conflictPaths } of resolutions) {
    const resolved = await inventory(binding.tree);
    for (const file of conflictPaths) {
      if (target.get(file) === resolved.get(file)) resolvedPaths.add(file);
    }
  }
  const prepareReplay = async (task, replayBefore = virtualReplay ? baseCommit : head) => {
    const projection = await taskSourceProjection(git, task);
    let replayBase = publishedBase || agreedMainBase || task.baseCommit || baseCommit;
    const reviewedAppend = append?.reviewedIntegrate && task.taskId === append.taskId;
    const rebuild = identity.reviewedRebuild;
    const reviewedRebuild = rebuild?.integrates.some(entry => entry.taskId === task.taskId
      && entry.resultCommit === task.resultCommit);
    // Descendants of the same published tree can have inherited content even
    // after the publication advances on a separate branch. Use the common
    // history of the captured base and result, never the later candidate,
    // whose ancestry already includes every selected result.
    const historicalBase = contentBase ?? (capturedComposition ? baseCommit : null);
    if (reviewedAppend || reviewedRebuild) {
      replayBase = reviewedAppend ? append.reviewedHistoryBase : rebuild.main;
      const boundary = reviewedAppend ? append.before : head;
      if (!/^[a-f0-9]{40}$/u.test(replayBase ?? "")
          || await maybe(git, ["merge-base", "--is-ancestor", replayBase, boundary]) === null
          || await maybe(git, ["merge-base", "--is-ancestor", replayBase, task.resultCommit]) === null) {
        throw failure("Reviewed Integrate content base is outside the candidate history");
      }
    } else if (historicalBase && !publishedBase && replayBase !== historicalBase) {
      replayBase = await historicalSelectedBase(git, historicalBase, { ...task, baseCommit: replayBase });
    }
    const replayInput = await taskSourceMergeInput(git, replayBefore, task.resultCommit, projection,
      virtualReplay ? null : replayBase);
    return { task, replayBase, replayBefore, replayInput, projection };
  };
  let incomingTrees;
  let index = -1;
  for await (const { task, replayBase, replayBefore, replayInput, projection, replayTree, conflicts, changedPaths } of
    selectedContentReplays(git, tasks, prepareReplay, { batched: retainedTasksContained, virtualReplay, tree, scopedPaths })) {
    index++;
    // An exact complete tree proves the whole replay directly. The automatic
    // inventories and conflict context are needed only to explain differences.
    if (replayTree === tree) continue;
    const prefix = index === 0 ? baseCommit : merges[index - 1].commit;
    const merged = !retainedTasksContained
      && await maybe(git, ["merge-base", "--is-ancestor", task.resultCommit, prefix]) === null;
    // A resolution verified within this same invocation already carries the
    // independently computed automatic tree of these exact parents.
    const verified = resolutions.find(item => item.commit === merges[index]?.commit
      && item.binding.parents[0] === prefix && item.binding.parents[1] === task.resultCommit);
    const actualTree = !merged ? null : verified?.binding.automaticTree
      ?? (String(await git(["merge-tree", "--write-tree", "--name-only", "-z", prefix,
        await taskSourceMergeInput(git, prefix, task.resultCommit, projection)],
        { acceptableExitCodes: [1] })).split("\0"))[0];
    const actual = actualTree === null ? new Map() : await inventory(actualTree);
    const source = inherited.size
      ? new Map(await entries(git, ["ls-tree", "-r", "-z", task.resultCommit])) : new Map();
    const expected = changedPaths ? null : await inventory(replayTree);
    let missing = [];
    for (const file of contentPaths ?? new Set([...expected.keys(), ...target.keys()])) {
      if (file === ROOT_CHANGELOG && ownsTaskMerge(identity)) continue;
      const unchanged = changedPaths ? !changedPaths.has(file) : expected.get(file) === target.get(file);
      if (unchanged || resolvedPaths.has(file)
          || actual.get(file) === target.get(file) && actual.has(file)) continue;
      // Only the complete independently authenticated candidate can account for
      // its exact reviewed before/after delta. No path-name exemption survives a
      // different tree, identity, receipt or additional unreviewed change.
      if (compatibility && compatibility.changes.some(change => change.path === file
          && change.before === (expected.get(file) ?? null) && change.after === (target.get(file) ?? null))) continue;
      // Absence is automatic evidence only for a whole unchanged published
      // entry. Own earlier/new edits and an already-contained result cannot
      // acquire deletion credit from an empty or unrelated automatic map.
      if (merged && !actual.has(file) && !target.has(file)
          && inherited.has(file) && source.get(file) === inherited.get(file)) continue;
      if (capturedComposition && await retainsOrderedResolution({ git, baseCommit, merges, resolutions, head, file })) {
        resolvedPaths.add(file);
        continue;
      }
      if ((!conflicts.has(file) || await changesCleanConflictContext(git, replayTree, head, file, replayBefore, replayInput))
          && !await repeatsRetainedContent(git, head, replayTree, file)) missing.push(file);
    }
    if (missing.length && confirmedPrefix && missing.some(file => conflicts.has(file))) {
      await confirmedPrefix.verify();
      missing = await retainedLegacyInsertions(git, { prefixReplay: await prepareReplay(task, confirmedPrefix.head),
        replay: { replayBase, replayBefore, replayInput, replayTree, conflicts }, missing,
        readIncomingTrees: () => incomingTrees ??= retainedIncomingTrees(git, confirmedPrefix.head, head) });
    }
    if (missing.length && retainedContent) missing = await retainedContent(task, missing);
    if (missing.length) throw failure(`Selected Task ${task.taskId} changes are missing from the candidate`,
      "RELEASE_SELECTED_CONTENT_MISSING", { taskId: task.taskId, resultCommit: task.resultCommit,
        candidateCommit: head, missingPaths: missing.sort() });
  }
}

// Recompute Git evidence on every reopen. Historical reviewedResolution is only
// an old spelling of this immutable Git binding; its message/receipt is ignored.
export async function verifyMergeStep(git, before, result, target, {
  storedBinding = null, ownedResolution = false, baseCommit = null, keepChangelog = false, projection = null,
  taskId = null, readAcceptedResolution = null, acceptedResolutionGit = git,
} = {}) {
  if (await maybe(git, ["merge-base", "--is-ancestor", result, before]) !== null) {
    if (target !== before) throw failure("Contained native result changed the prefix");
    return null;
  }
  if (String(await git(["show", "-s", "--format=%P", target])) !== `${before} ${result}`) {
    throw failure("Completed native merge parents changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
  if (keepChangelog && await rootChangelogChanged(git, before, target)) {
    throw failure("Task merge changed the destination CHANGELOG", "RELEASE_SELECTED_CONTENT_MISSING",
      { candidateCommit: target, missingPaths: [ROOT_CHANGELOG] });
  }
  const mergeInput = await taskSourceMergeInput(git, before, result, projection);
  const output = String(await git(["merge-tree", "--write-tree", "--name-only", "-z", before, mergeInput],
    { acceptableExitCodes: [1] })).split("\0");
  const automaticTree = output.shift();
  if (!/^[a-f0-9]{40}$/u.test(automaticTree)) throw failure("Native automatic tree unavailable");
  const conflicts = new Set();
  for (const file of output) { if (!file) break; conflicts.add(file); }
  if (keepChangelog) conflicts.delete(ROOT_CHANGELOG);
  const tree = String(await git(["rev-parse", `${target}^{tree}`]));
  if (projection && await materializeTaskSourceTree(git, target, before) !== tree) {
    throw failure("Native merge changed the destination release metadata", "RELEASE_SELECTED_CONTENT_MISSING");
  }
  const extraPaths = [];
  let diff = Buffer.alloc(0);
  if (automaticTree !== tree) {
    const automatic = new Map(await entries(git, ["ls-tree", "-r", "-z", automaticTree]));
    const resolved = new Map(await entries(git, ["ls-tree", "-r", "-z", tree]));
    for (const file of new Set([...automatic.keys(), ...resolved.keys()])) {
      if (keepChangelog && file === ROOT_CHANGELOG) continue;
      if (automatic.get(file) === resolved.get(file)) continue;
      if (!conflicts.has(file)
          || await changesCleanConflictContext(git, automaticTree, target, file, before, mergeInput)) extraPaths.push(file);
    }
    diff = await git(["diff", "--binary", "--full-index", "--no-renames", automaticTree, tree], { rawOutput: true });
  }
  const binding = { parents: [before, result], commit: target, tree, automaticTree,
    diffSha256: createHash("sha256").update(diff).digest("hex") };
  if (storedBinding && Object.keys(binding).some(key =>
    JSON.stringify(storedBinding[key]) !== JSON.stringify(binding[key]))) {
    throw failure("Recorded native resolution binding changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
  if (extraPaths.length && !ownedResolution && !storedBinding) {
    throw failure("Completed automatic native prefix contains unexpected changes", "RELEASE_SELECTED_CONTENT_MISSING",
      { candidateCommit: target, missingPaths: extraPaths.sort() });
  }
  const conflictPaths = [];
  let acceptedResolution = null;
  for (const file of conflicts) {
    if (extraPaths.includes(file) && (ownedResolution || storedBinding)
        && !await retainsConflictCleanContext(git, automaticTree, target, file, before, mergeInput, baseCommit)) {
      acceptedResolution ??= await boundAcceptedResolution(acceptedResolutionGit, readAcceptedResolution, taskId, result, target);
      if (!acceptedResolution || !await preservesAcceptedDuplicates(
        git, acceptedResolutionGit, acceptedResolution, automaticTree, target, file, before, mergeInput,
      )) {
        throw failure("Owned conflict resolution discards selected clean context", "RELEASE_SELECTED_CONTENT_MISSING",
          { candidateCommit: target, missingPaths: [file] });
      }
    }
    conflictPaths.push(file);
  }
  if (storedBinding && taskGitIdentityHash(storedBinding.acceptedResolution ?? null) !== taskGitIdentityHash(acceptedResolution)) {
    throw failure("Recorded accepted resolution evidence changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
  if (acceptedResolution) binding.acceptedResolution = acceptedResolution;
  return { before, commit: target, binding, conflictPaths };
}

// Verify an already accepted native candidate without composing another one.
export async function assertAwaitRetainedContent({ git, tasks, awaitAppend, head, tree }) {
  const retained = tasks.filter(task => task.taskId !== awaitAppend.taskId);
  if (!retained.length) return;
  // Every earlier result must still be represented in the final tree. Replay
  // its content read-only as a contained result, without recreating a merge.
  await assertNativeMergedResults({ git, baseCommit: head, tasks: retained, head, tree,
    merges: retained.map(({ taskId, resultCommit }) => ({ taskId, resultCommit, commit: head, contained: true })),
    identity: { policy: NATIVE_RELEASE_POLICY, baseCommit: head, tasks: retained } });
}

export async function assertNativePreparedComposition({ git, baseCommit, tasks, merges, head, tree,
  identity = { policy: NATIVE_RELEASE_POLICY, baseCommit, tasks }, historyAuthority = null, testRepositoryRoot = null,
  awaitAppend = null, readAcceptedResolution = null, acceptedResolutionGit = git }) {
  await assertNativeTaskHistories({ git, baseCommit, tasks, historyAuthority, testRepositoryRoot });
  if (awaitAppend) {
    const selected = tasks.filter(task => task.taskId === awaitAppend.taskId);
    if (selected.length !== 1 || !/^[a-f0-9]{40}$/u.test(awaitAppend.before ?? "")) {
      throw failure("Prepared Await append evidence changed");
    }
    await assertNativeMergedResults({ git, baseCommit: awaitAppend.before, tasks: selected, merges, head, tree,
      identity: { ...identity, baseCommit: awaitAppend.before, tasks: selected } });
    return assertAwaitRetainedContent({ git, tasks, awaitAppend, head, tree });
  }
  return assertNativeMergedResults({ git, baseCommit, tasks, merges, head, tree, identity,
    readAcceptedResolution, acceptedResolutionGit });
}

// Shared native graph proof. Storage preservation uses this proof;
// current result and historical Task certification add selected content below.
export async function assertNativeMergeGraph({ git, baseCommit, tasks, merges, head, tree,
  identity, readAcceptedResolution = null, acceptedResolutionGit = git }) {
  if (!Array.isArray(merges) || merges.length !== tasks.length) throw failure("Prepared native selection changed");
  let prefix = baseCommit;
  const resolutions = [];
  for (const [index, step] of merges.entries()) {
    const task = tasks[index];
    if (step.taskId !== task.taskId || step.resultCommit !== task.resultCommit) {
      throw failure("Prepared native result evidence changed");
    }
    const resolution = await verifyMergeStep(git, prefix, step.resultCommit, step.commit,
      { storedBinding: step.resolution?.binding ?? step.reviewedResolution?.binding, baseCommit,
        taskId: task.taskId, readAcceptedResolution, acceptedResolutionGit,
        keepChangelog: ownsTaskMerge(identity) && step.keptChangelog === true, projection: await taskSourceProjection(git, task) });
    if (resolution) resolutions.push(resolution);
    prefix = step.commit;
  }
  if (prefix !== head || String(await git(["rev-parse", `${head}^{tree}`])) !== tree) {
    throw failure("Prepared native head or tree changed");
  }
  return resolutions;
}

export async function assertNativeMergedResults({ git, baseCommit, tasks, merges, head, tree,
  identity, manualCompatibilityReview = null, verifyManualReview = null, root = null, retainedContent = null,
  readAcceptedResolution = null, acceptedResolutionGit = git }) {
  if (identity?.policy === NATIVE_RELEASE_POLICY && tasks.length > 1) git = withCompositionObjects(git);
  const resolutions = await assertNativeMergeGraph({ git, baseCommit, tasks, merges, head, tree, identity,
    readAcceptedResolution, acceptedResolutionGit });
  await assertSelectedContent({ git, baseCommit, tasks, head, tree, resolutions, identity, merges,
    manualCompatibilityReview, verifyManualReview, root, retainedContent });
}

// For a confirmed prefix, unchanged tree entries retain their existing proof.
// Replay with the same historical bases and conflict rules as full retention
// verification. A whole-tree merge still accounts for renames and conflicts.
export async function assertRetainedReleasePathDelta({ git, tasks, head, tree, contentBase, paths, prefix = null }) {
  const commits = [...new Set(tasks.map(task => task.resultCommit))];
  if (![head, tree, ...commits].every(value => /^[a-f0-9]{40}$/u.test(value))
      || String(await git(["rev-parse", `${head}^{tree}`])) !== tree) {
    throw failure("Prepared native head or tree changed");
  }
  // These synthetic steps all preserve the candidate head. Prove containment
  // as a set, then reuse it in the content replay instead of rechecking each step.
  for (let i = 0; i < commits.length; i += 256) {
    if (String(await git(["rev-list", "--max-count=1", ...commits.slice(i, i + 256), "--not", head, "--"])).trim()) {
      throw failure("Retained native result is outside the candidate history", "RELEASE_NATIVE_CHECKOUT_CHANGED");
    }
  }
  if (prefix && ![prefix.head, prefix.tree].every(value => /^[a-f0-9]{40}$/u.test(value))) {
    throw failure("Confirmed retained prefix is malformed");
  }
  if (prefix?.head === head) {
    if (prefix.tree !== tree) throw failure("Confirmed retained prefix tree changed");
    return;
  }
  let checkedPrefix;
  const confirmedPrefix = prefix && { head: prefix.head, verify: () => checkedPrefix ??= (async () => {
    if (String(await git(["rev-parse", `${prefix.head}^{tree}`])) !== prefix.tree) {
      throw failure("Confirmed retained prefix tree changed");
    }
    await git(["merge-base", "--is-ancestor", prefix.head, head]);
  })() };
  // Only this retained proof may reuse immutable Git answers. Promotion and
  // other invocations read their own authority and use the original Git owner.
  const ancestry = new Map();
  const exactOid = value => /^[a-f0-9]{40}$/u.test(value);
  const proofGit = withCompositionObjects(async (args, options) => {
    const [command, kind, object, descendant] = args;
    if (command === "merge-base" && kind === "--is-ancestor" && args.length === 4
        && exactOid(object) && exactOid(descendant) && options === undefined) {
      const key = object + ":" + descendant;
      if (!ancestry.has(key)) {
        // An ancestor is the unique best common base. Unlike a thrown
        // --is-ancestor failure, this distinguishes a negative proof from I/O.
        const bases = String(await git(["merge-base", "--all", object, descendant], { acceptableExitCodes: [1] }));
        if (bases && !bases.split(/\r?\n/u).every(exactOid)) {
          throw failure("Retained ancestry proof is malformed");
        }
        ancestry.set(key, bases === object);
      }
      if (ancestry.get(key)) return "";
      throw failure("Retained Git object is not an ancestor");
    }

    return git(args, options);
  });
  const identity = { policy: NATIVE_RELEASE_POLICY, baseCommit: head, tasks, retainedContentBase: contentBase };
  const merges = tasks.map(({ taskId, resultCommit }) => ({ taskId, resultCommit, commit: head, contained: true }));
  await assertSelectedContent({ git: proofGit, baseCommit: head, tasks, head, tree, resolutions: [],
    identity, merges, contentPaths: paths, retainedTasksContained: true, confirmedPrefix });
}

const nativeCommitConfig = ["-c", "user.name=Agent Hub", "-c", "user.email=agent-hub@local.invalid",
  "-c", "core.hooksPath=", "-c", "rerere.enabled=false"];

async function mergeNativeGitObjects(git, before, task) {
  const result = task.resultCommit;
  const contained = await maybe(git, ["merge-base", "--is-ancestor", result, before]) !== null;
  let head = before;
  let tree;
  if (contained) {
    tree = String(await git(["rev-parse", before + "^{tree}"]));
  } else {
    const projection = await taskSourceProjection(git, task);
    const mergeInput = await taskSourceMergeInput(git, before, result, projection);
    const [automaticTree, conflictingPath, separator] = String(await git(
      ["merge-tree", "--write-tree", "--name-only", "-z", before, mergeInput],
      { acceptableExitCodes: [1] },
    )).split("\0");
    if (!/^[a-f0-9]{40}$/u.test(automaticTree)) throw failure("Native automatic tree unavailable");
    if (conflictingPath || separator || await rootChangelogChanged(git, before, automaticTree)) return null;
    tree = projection ? await materializeTaskSourceTree(git, automaticTree, before) : automaticTree;
    head = String(await git([...nativeCommitConfig, "-c", "commit.gpgSign=false",
      "commit-tree", tree, "-p", before, "-p", result, "-m", "Merge commit '" + result + "' into HEAD"]));
  }
  if (!/^[a-f0-9]{40}$/u.test(head) || !/^[a-f0-9]{40}$/u.test(tree)) {
    throw failure("Native ordinary Integrate result is unavailable");
  }
  const step = { taskId: task.taskId, resultCommit: result, commit: head,
    ...(contained ? { contained: true } : { keptChangelog: true }) };
  return { head, tree, step };
}

export async function prepareNativeGitObjects({ git: invokeGit, baseCommit, tasks, identity, prefix = null }) {
  const git = (args, options) => invokeGit(["--no-replace-objects", "--no-lazy-fetch",
    "-c", "core.hooksPath=", "-c", "core.fsmonitor=false", ...args], options);
  // The isolated merge owner does not inherit repository overrides. This also
  // catches built-in drivers selected by untracked info/attributes.
  const attributes = await git(["rev-parse", "--path-format=absolute", "--git-path", "info/attributes"]);
  const localAttributes = async () => lstat(attributes).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (await localAttributes()
      || await git(["config", "--name-only", "--get-regexp", "^(merge[.].*[.]driver|core[.]attributesfile)$"],
        { acceptableExitCodes: [1] })) return null;
  let head = prefix?.head ?? baseCommit;
  let tree = prefix?.tree;
  const merges = [...(prefix?.merges ?? [])];
  for (const task of tasks.slice(merges.length)) {
    const merge = await mergeNativeGitObjects(git, head, task);
    if (!merge) return null;
    ({ head, tree } = merge);
    merges.push(merge.step);
  }
  if (await localAttributes()) return null;
  tree ??= String(await git(["rev-parse", head + "^{tree}"]));
  await measureTaskOperation("native:selected-content", () => assertSelectedContent({
    git, baseCommit, tasks, head, tree, resolutions: [], identity, merges,
  }));
  return { head, tree, merges };
}

async function pendingMergeConflict(git, result, { keepChangelog = false, mergeError = null, mergeInput = result } = {}) {
  const mergeHead = await maybe(git, ["rev-parse", "--verify", "MERGE_HEAD"]);
  if (!mergeHead) {
    if (mergeError) throw mergeError;
    return null;
  }
  if (mergeHead !== result) {
    if (mergeHead !== mergeInput) throw failure("Interrupted native merge side changed");
    // Stage against the common owner's metadata, but expose the actual Task
    // result as the second parent of the conflict and its resolution.
    await git(["update-ref", "--no-deref", "MERGE_HEAD", result, mergeHead]);
  }
  let ignoredConflict = false;
  if (keepChangelog) {
    const changes = String(await git(["diff", "--cached", "--name-only", "--no-renames", "-z", "--", ROOT_CHANGELOG]));
    if (changes.split("\0").includes(ROOT_CHANGELOG)) {
      if (mergeError) ignoredConflict = Boolean(String(await git(["ls-files", "--unmerged", "--", ROOT_CHANGELOG])));
      await git(["restore", "--source=HEAD", "--staged", "--worktree", "--", ROOT_CHANGELOG]);
    }
  }
  const stages = await entries(git, ["ls-files", "--stage", "-z"]);
  const paths = [...new Set(stages.filter(([, entry]) => !entry.endsWith(" 0")).map(([file]) => file))];
  if (paths.length) return { paths, stages, automatic: stages.filter(([, entry]) => entry.endsWith(" 0")) };
  if (mergeError && !ignoredConflict) throw mergeError;
  if (!keepChangelog && mergeInput === result) throw failure("Interrupted native merge lacks conflict stages");
  await git([...nativeCommitConfig, "commit", "--no-edit"]);
  return null;
}

// Every accepted step is a real Git merge commit (or an already-contained
// result). A conflict leaves Git's MERGE_HEAD/index in this private checkout.
// An executor resolves it with ordinary git add/commit; continuation checks the
// exact ordered parents and preserves all previously automatic clean entries.
export async function mergeSelectedResults({
  root, sourceRoot, baseCommit, tasks, identity, gitAt, readJson, writeJson,
  deliveredHead = null,
  reuseContext = null,
  readLegacyReuseBinding = null,
  readAcceptedPrefix = null,
  readAcceptedResolution = null,
  deferEmptyPrefixDiscovery = false,
  provisionNativeObjects = null, verifyNativeObjects = null,
  nativeResolutionReview = null, verifyManualReview = null,
}) {
  const repository = path.join(root, "repository");
  const stateFile = path.join(root, "merge.json");
  await mkdir(root, { recursive: true });
  const reuse = await nativeReuseContext(reuseContext);
  const identityHash = taskGitIdentityHash(identity);
  const tasksHash = taskGitIdentityHash(tasks), contextHash = reuseContext == null ? null : taskGitIdentityHash(reuseContext);
  const assertCurrentInputs = () => {
    if (taskGitIdentityHash(identity) !== identityHash || taskGitIdentityHash(tasks) !== tasksHash
        || (reuseContext == null ? null : taskGitIdentityHash(reuseContext)) !== contextHash
        || reuse && (identity.baseCommit !== baseCommit || taskGitIdentityHash(identity.tasks) !== tasksHash)) {
      throw failure("Native current selection or provenance changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
    }
  };
  assertCurrentInputs();
  await publishedVirtualReplay({ git: (args, options) => gitAt(sourceRoot, args, options), identity, baseCommit, tasks });
  let candidates;
  const readCandidates = async () => candidates ??= await nativeReuseCandidates({ root, identity,
    context: reuse, readLegacyBinding: readLegacyReuseBinding });
  if (!deferEmptyPrefixDiscovery && !readAcceptedPrefix) await readCandidates();
  let state = await readJson(stateFile);
  if (nativeResolutionReview && (!state || identity.policy !== "manual-main-dev-sync-v1")) {
    throw failure("Native compatibility requires an issued manual capture", "RELEASE_NATIVE_REVIEW_REQUIRED");
  }
  if (state && JSON.stringify(state.identity) !== JSON.stringify(identity)) {
    throw failure("Native merge staging identity changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
  if (provisionNativeObjects !== null) {
    const devStorage = identity.policy === "native-dev-merge-v1"
      && identity.objectStorage?.kind === "owned-immutable-git-objects-v1";
    const releaseStorage = identity.policy === NATIVE_RELEASE_POLICY && !identity.objectStorage;
    if ((!devStorage && !releaseStorage) || typeof provisionNativeObjects !== "function") {
      throw failure("Native object storage authority differs from capture");
    }
    const originalProvisioning = devStorage && state?.version === 1 && state.provisioningObjects === true
      && !Object.hasOwn(state, "objectStorage") && state.next === 0 && state.head === baseCommit
      && Array.isArray(state.merges) && state.merges.length === 0 && state.conflict === null && !state.merging
      ? JSON.stringify(state) : null;
    if (!state) {
      state = { version: 1, identity, next: 0, head: baseCommit, merges: [], conflict: null, provisioningObjects: true,
        ...(ownsTaskMerge(identity) ? { keepTaskChangelog: true } : {}),
        ...(reuse ? { reuseContext: reuse } : {}) };
      await writeJson(stateFile, state); // Original intake BEFORE pool/consumer effects.
    }
    if (state.provisioningObjects) {
      assertCurrentInputs();
      state.objectStorage = await provisionNativeObjects({ repository, sourceRoot,
        inputs: [...new Set([baseCommit, ...tasks.map(task => task.resultCommit)])], identityHash,
        ...(devStorage && { recordCheckoutCustody: true }),
        ...(originalProvisioning && { assertOriginalProvisioning: async () => {
          assertCurrentInputs();
          if (JSON.stringify(await readJson(stateFile)) !== originalProvisioning) {
            throw failure("Original native object provisioning journal changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
          }
        } }),
      });
      assertCurrentInputs();
      const inputs = [...new Set([baseCommit, ...tasks.map(task => task.resultCommit)])];
      if (!await hasExactGitCommitObjects((args, options) => gitAt(repository, args, options), inputs)) {
        throw failure("Native Git consumer is missing an exact input commit");
      }
      await gitAt(repository, ["checkout", "--detach", "--no-overwrite-ignore", baseCommit]);
      delete state.provisioningObjects;
      await writeJson(stateFile, state);
    }
  } else if (identity.objectStorage || state?.provisioningObjects) {
    throw failure("Native object storage capture requires its original provisioner");
  }
  if (!state) {
    // Transport only Git objects/refs. Direct upload-pack from a repository with
    // mandatory local hooks is refused by Git clone protection; keep that
    // protection enabled and never import or execute the source configuration.
    const bundle = path.join(root, "source.bundle");
    const inputs = [...new Set([baseCommit, ...tasks.map(task => task.resultCommit)])];
    // The existing owner may have fetched an exact result with no local ref.
    // Private exact refs include that ancestry without a growing revision argv.
    await measureTaskOperation("native:bundle", () => createSelectedGitBundle({ root, sourceRoot, bundle, inputs, gitAt }));
    await measureTaskOperation("native:clone", () => gitAt(root, ["clone", "--no-local", "--no-hardlinks", "--no-checkout", bundle, repository]));
    const git = (args, options) => gitAt(repository, args, options);
    if (!await hasExactGitCommitObjects(git, inputs)) {
      throw failure("Native Git checkout is missing an exact input commit");
    }
    await git(["checkout", "--detach", "--no-overwrite-ignore", baseCommit]);
    state = { version: 1, identity, next: 0, head: baseCommit, merges: [], conflict: null,
      ...(ownsTaskMerge(identity) ? { keepTaskChangelog: true } : {}),
      ...(reuse ? { reuseContext: reuse } : {}) };
    await writeJson(stateFile, state);
  }
  if (state.objectStorage && typeof verifyNativeObjects === "function") {
    await verifyNativeObjects({ repository, identityHash, storage: state.objectStorage,
      inputs: [...new Set([baseCommit, ...tasks.map(task => task.resultCommit)])] });
  }
  const invokeGit = (args, options) => gitAt(repository, args, options);
  const git = identity.policy === NATIVE_RELEASE_POLICY && tasks.length > 1 ? withCompositionObjects(invokeGit) : invokeGit;
  const keepChangelog = state.keepTaskChangelog === true && ownsTaskMerge(identity);
  const projections = new Map();
  const projectionFor = result => {
    if (!projections.has(result)) {
      const task = tasks.find(candidate => candidate.resultCommit === result);
      projections.set(result, ownsTaskMerge(identity) && task ? taskSourceProjection(git, task) : null);
    }
    return projections.get(result);
  };
  const verifyStep = async (before, result, target, options = {}) => verifyMergeStep(git, before, result, target,
    { baseCommit, keepChangelog, readAcceptedResolution, projection: await projectionFor(result), ...options });
  // Proof is input to this existing journal, never to its immutable business
  // identity. Reopen must carry and reauthenticate it even when no new argument
  // is supplied. A caller cannot erase a stored review by omitting the field.
  if (nativeResolutionReview || state.manualCompatibilityReview) {
    const incoming = nativeResolutionReview && normalizedNativeResolutionReview(nativeResolutionReview);
    const prior = state.manualCompatibilityReview;
    if (prior && incoming && taskGitIdentityHash(prior.review) !== taskGitIdentityHash(incoming)) {
      throw failure("Stored manual compatibility review changed", "RELEASE_NATIVE_REVIEW_REQUIRED");
    }
    const review = incoming ?? prior.review;
    const declared = nativeResolutionReviewDeclaration(review).binding;
    const proof = prior ?? { review, binding: declared };
    if (!prior) {
      const issued = state.next === 0 && state.conflict && state.merging;
      const prepared = state.next === 1 && state.merges?.length === 1 && !state.conflict && !state.merging
        && state.merges[0].resolved === true && state.merges[0].commit === state.head;
      if (deliveredHead || state.delivery || !issued && !prepared
          || createHash("sha256").update(await readFile(stateFile)).digest("hex") !== declared.originalJournalSha256
          || issued && taskGitIdentityHash(state.conflict.stages) !== declared.issuedStagesSha256) {
        throw failure("Manual compatibility original capture changed", "RELEASE_NATIVE_REVIEW_REQUIRED");
      }
    }
    const head = String(await git(["rev-parse", "HEAD^{commit}"]));
    await verifyManualCompatibility({ git, root, identity, head, proof, verifyReview: verifyManualReview });
    if (!prior) { state.manualCompatibilityReview = proof; await writeJson(stateFile, state); }
  }
  const beforeTransport = async binding => {
    assertCurrentInputs();
    state.reuseTransportIntent = { identityHash, ...binding };
    await writeJson(stateFile, state);
    assertCurrentInputs();
  };

  let currentPrefixProof = null;
  let adoptedPrefixProof = null;
  if ((!deferEmptyPrefixDiscovery || deliveredHead) && reuse && state.reuseContext && taskGitIdentityHash(state.reuseContext) === taskGitIdentityHash(reuse)
      && state.next === 0 && !state.merging && !state.conflict && !state.reuseIntent) {
    const accepted = await readAcceptedPrefix?.();
    if (accepted) {
      await beforeTransport({ sourceIdentityHash: accepted.sourceIdentityHash,
        sourceJournalHash: accepted.sourceJournalHash, commit: accepted.head });
      const ownedInputs = [...new Set([baseCommit, ...accepted.merges.map(step => step.resultCommit)])];
      // Fresh staging is detached and has no refs advertising these objects.
      // Tell Git exactly which already-provisioned inputs it can omit.
      await git(["-c", "fetch.unpackLimit=1", "fetch", "--no-tags", "--no-write-fetch-head",
        ...ownedInputs.map(input => `--negotiation-tip=${input}`), sourceRoot, accepted.head]);
    }
    const prefix = accepted ?? await verifiedNativePrefix({ root, repository, candidates: await readCandidates(), tasks, baseCommit, gitAt, beforeTransport,
      verify: (before, result, target, step) => verifyStep(before, result, target,
        { taskId: step?.taskId, storedBinding: step?.resolution?.binding ?? step?.reviewedResolution?.binding }) });
    if (prefix) {
      currentPrefixProof = { hash: taskGitIdentityHash(prefix), resolutions: prefix.merges.map(step => step.resolution ?? null) };
      state.reuseIntent = prefix;
      await writeJson(stateFile, state);
    }
  }
  if (state.reuseIntent) {
    assertCurrentInputs();
    if (!reuse || taskGitIdentityHash(state.reuseContext) !== taskGitIdentityHash(reuse)
        || taskGitIdentityHash(identity) !== identityHash || state.next !== 0 || state.head !== baseCommit
        || !state.reuseIntent.merges?.length || state.reuseIntent.merges.length > tasks.length) {
      throw failure("Native prefix reuse intent changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
    }
    const fresh = currentPrefixProof?.hash === taskGitIdentityHash(state.reuseIntent) ? currentPrefixProof : null;
    const { before, resolutions } = await measureTaskOperation("native:prefix-recheck", async () => {
      let before = baseCommit;
      const resolutions = [];
      for (const [i, step] of state.reuseIntent.merges.entries()) {
        if (step.taskId !== tasks[i].taskId || step.resultCommit !== tasks[i].resultCommit) {
          throw failure("Native prefix reuse no longer has ordinary authority", "RELEASE_NATIVE_CHECKOUT_CHANGED");
        }
        // Only the live verifier just above can supply this proof. Reopening
        // a persisted intent recomputes all its Git evidence before checkout.
        resolutions.push(fresh ? fresh.resolutions[i] : await verifyStep(before, step.resultCommit, step.commit,
          { taskId: step.taskId, storedBinding: step.resolution?.binding ?? step.reviewedResolution?.binding }));
        before = step.commit;
      }
      return { before, resolutions };
    });
    if (before !== state.reuseIntent.head || String(await git(["rev-parse", `${before}^{tree}`])) !== state.reuseIntent.tree) {
      throw failure("Native reused prefix tree changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
    }
    await requireClean(git);
    const observed = String(await git(["rev-parse", "HEAD^{commit}"]));
    if (![baseCommit, before].includes(observed)) throw failure("Native reused prefix checkout changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
    if (observed !== before) await git(["checkout", "--detach", "--no-overwrite-ignore", before]);
    state.merges = keepChangelog
      ? state.reuseIntent.merges.map(step => ({ ...step, keptChangelog: true }))
      : state.reuseIntent.merges;
    state.next = state.merges.length; state.head = before;
    adoptedPrefixProof = { mergesHash: taskGitIdentityHash(state.merges), resolutions };
    delete state.reuseIntent;
    await writeJson(stateFile, state);
  }
  if (state.version !== 1 || !Number.isInteger(state.next) || state.next < 0
      || state.next > tasks.length || state.merges?.length !== state.next) {
    throw failure("Native merge journal progress changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  }
  // A private completed automatic merge can be amended for compatibility before
  // delivery. The issued checkout remains the owner input; earlier ordered
  // steps and delivered history are immutable. No review token is needed.
  const currentHead = String(await git(["rev-parse", "HEAD^{commit}"]));
  if (!state.merging && !state.conflict && state.next > 0 && currentHead !== state.head) {
    if (deliveredHead === state.head) {
      throw failure("Delivered native merge cannot be amended in its historical capture", "RELEASE_NATIVE_CHECKOUT_CHANGED");
    }
    const index = state.next - 1;
    const previous = index === 0 ? baseCommit : state.merges[index - 1].commit;
    await requireClean(git);
    const resolution = await verifyStep(previous, tasks[index].resultCommit, currentHead, { taskId: tasks[index].taskId, ownedResolution: true });
    state.merges[index] = { taskId: tasks[index].taskId, resultCommit: tasks[index].resultCommit,
      commit: currentHead, resolved: true, resolution, ...(keepChangelog ? { keptChangelog: true } : {}) };
    state.head = currentHead;
    await writeJson(stateFile, state);
  }
  let prefix = baseCommit;
  const resolutions = [];
  const adopted = adoptedPrefixProof?.mergesHash === taskGitIdentityHash(state.merges) ? adoptedPrefixProof : null;
  await measureTaskOperation("native:merge-journal-proof", async () => {
    for (const [index, step] of state.merges.entries()) {
      if (step.taskId !== tasks[index].taskId || step.resultCommit !== tasks[index].resultCommit) {
        throw failure("Native merge journal selection changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
      }
      const resolution = adopted ? adopted.resolutions[index] : await verifyStep(prefix, step.resultCommit, step.commit,
        { storedBinding: step.resolution?.binding ?? step.reviewedResolution?.binding,
          keepChangelog: keepChangelog || ownsTaskMerge(identity) && step.keptChangelog === true });
      if (resolution) resolutions.push(resolution);
      prefix = step.commit;
    }
    if (prefix !== state.head) throw failure("Native merge journal prefix changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
  });
  while (state.next < tasks.length) {
    const task = tasks[state.next];
    const mergeInput = await taskSourceMergeInput(git, state.head, task.resultCommit, await projectionFor(task.resultCommit));
    if (state.merging && !state.conflict) {
      let head = String(await git(["rev-parse", "HEAD^{commit}"]));
      if (head === state.head) {
        state.conflict = await pendingMergeConflict(git, task.resultCommit, { keepChangelog, mergeInput });
        if (state.conflict) await writeJson(stateFile, state);
        else head = String(await git(["rev-parse", "HEAD^{commit}"]));
      }
      if (head !== state.head) {
        const parents = String(await git(["show", "-s", "--format=%P", head])).split(" ");
        if (parents.length !== 2 || parents[0] !== state.head || parents[1] !== task.resultCommit
            || await maybe(git, ["rev-parse", "--verify", "MERGE_HEAD"]) !== null) {
          throw failure("Interrupted native merge has no exact automatic readback", "RELEASE_NATIVE_CHECKOUT_CHANGED");
        }
        await requireClean(git);
        const resolution = await verifyStep(state.head, task.resultCommit, head, { taskId: task.taskId });
        if (resolution) resolutions.push(resolution);
        state.merges.push({ taskId: task.taskId, resultCommit: task.resultCommit, commit: head,
          ...(resolution ? { resolved: true, resolution } : {}), ...(keepChangelog ? { keptChangelog: true } : {}) });
        state.head = head;
        state.next += 1;
        state.merging = false;
        await writeJson(stateFile, state);
        continue;
      }
    }
    if (state.conflict) {
      let head = String(await git(["rev-parse", "HEAD^{commit}"]));
      let choice = null;
      if (!choice && reuse && head === state.head) {
        let retained = state.conflict.retainedResolution;
        if (!retained && await maybe(git, ["rev-parse", "--verify", "MERGE_HEAD"]) === task.resultCommit) {
          await requireUntouchedConflict(git, state.head, task.resultCommit, state.conflict);
          retained = await retainedNativeConflict({ root, repository, candidates: await readCandidates(), state, task, identity, gitAt, beforeTransport,
            preservedRootPath: keepChangelog ? ROOT_CHANGELOG : null,
            verify: (before, result, target, step) => verifyStep(before, result, target,
              { taskId: task.taskId, storedBinding: step?.resolution?.binding ?? step?.reviewedResolution?.binding,
                ownedResolution: true }) });
        }
        if (retained) {
          assertCurrentInputs();
          if (retained.identityHash !== identityHash || JSON.stringify(retained.parents) !== JSON.stringify([state.head, task.resultCommit])
              || retained.contextHash !== taskGitIdentityHash(state.conflict.stages.filter(([, entry]) => !entry.endsWith(" 0")))
              || String(await git(["rev-parse", `${retained.commit}^{tree}`])) !== retained.tree) {
            throw failure("Retained native conflict intent changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
          }
          await verifyStep(state.head, task.resultCommit, retained.commit, { taskId: task.taskId, ownedResolution: true });
          state.conflict.retainedResolution = retained;
          await writeJson(stateFile, state);
          choice = { binding: retained, retained: true };
        }
      }
      if (head === state.head && choice) {
        assertCurrentInputs();
        const mergeHead = await maybe(git, ["rev-parse", "--verify", "MERGE_HEAD"]);
        if (mergeHead === task.resultCommit) await requireUntouchedConflict(git, state.head, task.resultCommit, state.conflict);
        else if (mergeHead || !state.conflict.resolution && !state.conflict.reviewedResolution && !choice.retained) {
          throw failure("Native conflict operation changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
        } else await requireClean(git);
        const accepted = await verifyStep(state.head, task.resultCommit, choice.binding.commit, { taskId: task.taskId, ownedResolution: true });
        // Retain the accepted boundary BEFORE abort/checkout, so either side of
        // a lost local response is read back through this same journal.
        state.conflict.resolution = accepted;
        await writeJson(stateFile, state);
        if (mergeHead) await git(["merge", "--abort"]);
        await requireClean(git);
        await git(["checkout", "--detach", "--no-overwrite-ignore", choice.binding.commit]);
        head = String(await git(["rev-parse", "HEAD^{commit}"]));
      }
      const parents = String(await git(["show", "-s", "--format=%P", head])).split(" ");
      if (head === state.head || await maybe(git, ["rev-parse", "--verify", "MERGE_HEAD"]) !== null) {
        throw failure(`Resolve the native Git merge for Task ${task.taskId} in ${repository}`,
          "RELEASE_NATIVE_MERGE_CONFLICT", { conflictRoot: repository, conflicts: state.conflict.paths });
      }
      if (parents.length !== 2 || parents[0] !== state.head || parents[1] !== task.resultCommit) {
        throw failure("Native resolution has different merge parents", "RELEASE_NATIVE_CHECKOUT_CHANGED");
      }
      await requireClean(git);
      const resolution = await verifyStep(state.head, task.resultCommit, head, { taskId: task.taskId, ownedResolution: true });
      if (resolution) resolutions.push(resolution);
      state.merges.push({ taskId: task.taskId, resultCommit: task.resultCommit, commit: head, resolved: true,
        ...(resolution ? { resolution } : {}), ...(keepChangelog ? { keptChangelog: true } : {}) });
      state.head = head;
      state.conflict = null;
      state.merging = false;
      state.next += 1;
      await writeJson(stateFile, state);
      continue;
    }
    await requireClean(git);
    if (String(await git(["rev-parse", "HEAD^{commit}"])) !== state.head) {
      throw failure("Native merge prefix changed", "RELEASE_NATIVE_CHECKOUT_CHANGED");
    }
    if (await maybe(git, ["merge-base", "--is-ancestor", task.resultCommit, state.head]) !== null) {
      state.merges.push({ taskId: task.taskId, resultCommit: task.resultCommit, commit: state.head, contained: true });
      state.next += 1;
      await writeJson(stateFile, state);
      continue;
    }
    state.merging = true;
    await writeJson(stateFile, state);
    const conflict = await measureTaskOperation("native:merge", async () => {
      const stopBeforeCommit = mergeInput !== task.resultCommit
        || keepChangelog && await rootChangelogChanged(git, state.head, task.resultCommit);
      try {
        await git([...nativeCommitConfig, "merge", "--no-ff", "--no-edit", "--no-overwrite-ignore",
          ...(stopBeforeCommit ? ["--no-commit"] : []), mergeInput]);
      } catch (error) {
        if (error.processTreeStopped === false) throw error;
        return pendingMergeConflict(git, task.resultCommit, { keepChangelog, mergeError: error, mergeInput });
      }
      return stopBeforeCommit ? pendingMergeConflict(git, task.resultCommit, { keepChangelog, mergeInput }) : null;
    });
    if (conflict) {
      state.conflict = conflict;
      await writeJson(stateFile, state);
      if (reuse && (await readCandidates()).length) continue;
      throw failure(`Resolve the native Git merge for Task ${task.taskId} in ${repository}`,
        "RELEASE_NATIVE_MERGE_CONFLICT", { conflictRoot: repository, conflicts: conflict.paths });
    }
    const head = String(await git(["rev-parse", "HEAD^{commit}"]));
    const parents = String(await git(["show", "-s", "--format=%P", head])).split(" ");
    if (parents.length !== 2 || parents[0] !== state.head || parents[1] !== task.resultCommit) {
      throw failure("Native Git merge did not retain the exact selected parents");
    }
    await requireClean(git);
    state.merges.push({ taskId: task.taskId, resultCommit: task.resultCommit, commit: head,
      ...(keepChangelog ? { keptChangelog: true } : {}) });
    state.head = head;
    state.merging = false;
    state.next += 1;
    await writeJson(stateFile, state);
  }
  await requireClean(git);
  if (String(await git(["rev-parse", "HEAD^{commit}"])) !== state.head) throw failure("Native final merge head changed");
  assertCurrentInputs();
  const tree = String(await git(["rev-parse", `${state.head}^{tree}`]));
  await measureTaskOperation("native:selected-content", () => assertSelectedContent({ git, baseCommit, tasks,
    head: state.head, tree, resolutions, identity, merges: state.merges,
    manualCompatibilityReview: state.manualCompatibilityReview ?? null, verifyManualReview, root }));
  return { root: repository, head: state.head, tree, merges: state.merges };
}
