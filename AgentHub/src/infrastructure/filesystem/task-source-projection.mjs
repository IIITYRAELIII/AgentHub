import { semanticVersion } from "../../domain/agent-hub-version.mjs";

const sourceDirectory = "AgentHub";
const notesFile = "CHANGELOG.md";
const packageFile = "package.json";
const lockFile = "package-lock.json";
const projectionMessage = "Agent Hub source tree without release metadata";
const projectionIdentity = "Agent Hub <agent-hub@local.invalid> 946684800 +0000";
const oid = /^[0-9a-f]{40}$/u;

async function entries(git, tree) {
  const raw = await git(["ls-tree", "-z", tree], { rawOutput: true });
  const text = String(raw);
  if (Buffer.isBuffer(raw) && !Buffer.from(text).equals(raw)) throw new Error("Git source tree paths are not UTF-8");
  const result = new Map();
  for (const record of text.split("\0").filter(Boolean)) {
    const [, mode, kind, object, name] = /^([0-7]+) (blob|tree|commit) ([0-9a-f]{40})\t([\s\S]+)$/u.exec(record) ?? [];
    if (!object || result.has(name)) throw new Error("Invalid Git source tree");
    result.set(name, { mode, kind, object });
  }
  return result;
}

async function makeTree(git, items) {
  const input = [...items.entries()].map(([name, { mode, kind, object }]) =>
    mode + " " + kind + " " + object + "\t" + name + "\0").join("");
  return String(await git(["mktree", "-z"], { input }));
}

function isFile(entry) {
  return entry?.kind === "blob" && (entry.mode === "100644" || entry.mode === "100755");
}

async function readPackage(git, entry) {
  if (!isFile(entry)) throw new Error("Agent Hub package is not a regular Git file");
  const original = String(await git(["cat-file", "blob", entry.object], { rawOutput: true }));
  const value = JSON.parse(original);
  return { entry, original, value };
}

async function writePackage(git, { entry, original, value }) {
  // Format the two npm objects with the same indentation and line ending as
  // their source, retaining all other package and dependency fields.
  if (JSON.stringify(value) === JSON.stringify(JSON.parse(original))) return entry;
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  const indent = /^\{\r?\n([ \t]+)"/u.exec(original)?.[1];
  const body = JSON.stringify(value, null, indent).replaceAll("\n", newline)
    + (original.endsWith("\n") ? newline : "");
  return { ...entry, object: String(await git(["hash-object", "-w", "--stdin"], { input: body })) };
}

async function readTree(git, commit) {
  const root = await entries(git, commit);
  const source = root.get(sourceDirectory);
  if (source?.kind !== "tree") return null;
  const files = await entries(git, source.object);
  if (!files.has(packageFile) || !files.has(lockFile)) return null;
  const manifest = await readPackage(git, files.get(packageFile));
  if (manifest.value?.name !== "agent-hub") return null;
  const lock = await readPackage(git, files.get(lockFile));
  if (lock.value?.name !== manifest.value.name || lock.value?.packages?.[""]?.name !== manifest.value.name) {
    throw new Error("Agent Hub package and lock roots do not match");
  }
  return { root, source, files, manifest, lock };
}

function versionFields(tree) {
  return [tree.manifest.value, tree.lock.value, tree.lock.value.packages[""]];
}

async function writeTree(git, tree) {
  tree.files.set(packageFile, await writePackage(git, tree.manifest));
  tree.files.set(lockFile, await writePackage(git, tree.lock));
  tree.root.set(sourceDirectory, { ...tree.source, object: await makeTree(git, tree.files) });
  return makeTree(git, tree.root);
}

// Preserve the original commit-tree bytes even when the release Git adapter
// isolates the command from author, date and configuration settings.
async function writeProjectionCommit(git, tree, parent, message) {
  const input = `tree ${tree}\nparent ${parent}\nauthor ${projectionIdentity}\ncommitter ${projectionIdentity}\n\n${message}\n`;
  return String(await git(["hash-object", "-t", "commit", "-w", "--stdin"], { input }));
}

// Write one deterministic source commit in the existing object database. Tasks
// created from the same agreed main use the same parent and shared Git objects.
export async function projectTaskSource(git, agreedMain) {
  if (!oid.test(agreedMain)) throw new Error("Task source projection requires an exact agreed main");
  const tree = await readTree(git, agreedMain);
  if (!tree) return null;
  const versions = versionFields(tree);
  if (!tree.root.has(notesFile) && versions.every(value => !Object.hasOwn(value, "version"))) {
    return agreedMain;
  }
  tree.root.delete(notesFile);
  for (const value of versions) delete value.version;
  const sourceTree = await writeTree(git, tree);
  return writeProjectionCommit(git, sourceTree, agreedMain, projectionMessage);
}

// Keep the owner's position for the version entry. Materializing a projection
// that made no source edits then restores the same standard npm JSON bytes.
function setVersion(source, owner) {
  if (Object.hasOwn(owner, "version") && Object.hasOwn(source, "version")) return { ...source, version: owner.version };
  const values = Object.entries(source).filter(([key]) => key !== "version");
  const ownerKeys = Object.keys(owner);
  const position = ownerKeys.indexOf("version");
  if (position === -1) return Object.fromEntries(values);
  const following = new Set(ownerKeys.slice(position + 1));
  const next = values.findIndex(([key]) => following.has(key));
  values.splice(next === -1 ? values.length : next, 0, ["version", owner.version]);
  return Object.fromEntries(values);
}

// Materialize the destination owner's metadata on an already composed source
// tree. npm scripts, lock graph and every other source entry come from source.
export async function materializeTaskSourceTree(git, source, release) {
  const tree = await readTree(git, source);
  const owner = await readTree(git, release);
  if (!tree || !owner) throw new Error("Task and release package trees are required");
  const notes = owner.root.get(notesFile);
  if (!isFile(notes)) throw new Error("Release-owned CHANGELOG is missing from its Git tree");
  tree.root.set(notesFile, notes);
  const versions = materializeTaskPackageVersions(tree.manifest.value, tree.lock.value, owner.manifest.value, owner.lock.value);
  tree.manifest.value = versions.manifest;
  tree.lock.value = versions.lock;
  return writeTree(git, tree);
}

// Only the installed release or a verified main checkout supplies these
// three version entries. Dependency package versions stay in the lock graph.
export function materializeTaskPackageVersions(manifest, lock, ownerManifest, ownerLock) {
  const version = ownerManifest.version;
  semanticVersion(version);
  if (manifest.name !== "agent-hub" || [lock.name, lock.packages?.[""]?.name, ownerManifest.name,
    ownerLock.name, ownerLock.packages?.[""]?.name].some(name => name !== manifest.name)
      || ownerLock.version !== version || ownerLock.packages[""].version !== version) {
    throw new Error("Release-owned package and lock roots or versions do not match");
  }
  return {
    manifest: setVersion(manifest, ownerManifest),
    lock: { ...setVersion(lock, ownerLock), packages: {
      ...lock.packages,
      "": setVersion(lock.packages[""], ownerLock.packages[""]),
    } },
  };
}

async function sourceProjectionCandidates(git, history) {
  return String(await git(["log", "--format=%H%x09%P", "--grep=^" + projectionMessage + "$", ...history]))
    .split(/\r?\n/u).filter(Boolean).map(line => line.split("\t"));
}

async function assertSourceOnlyResult(git, result) {
  const source = await readTree(git, result);
  if (!source || source.root.has(notesFile) || versionFields(source).some(value => Object.hasOwn(value, "version"))) {
    throw new Error("Source-only Task result restores release metadata");
  }
}

// The agreed-main base ref is still the custody authority. Recognize its
// exact projection before looking for release fields in the result itself.
export async function taskSourceProjection(git, task) {
  if (!task.baseCommit) return null;
  const candidates = await sourceProjectionCandidates(git, ["--ancestry-path", task.baseCommit + ".." + task.resultCommit]);
  const projected = candidates.filter(([, parent]) => parent === task.baseCommit);
  if (!projected.length) return null;
  const base = await projectTaskSource(git, task.baseCommit);
  if (!projected.some(([commit]) => commit === base)) return null;
  await assertSourceOnlyResult(git, task.resultCommit);
  return { base };
}

// A source-only Task keeps the version of the agreed main that created its
// first-parent projection, including after this Task is contained in main.
export async function taskSourceVersionOwner(git, result) {
  const candidates = await sourceProjectionCandidates(git, ["--first-parent", result]);
  for (const [commit, parent] of candidates) {
    if (!oid.test(parent) || await projectTaskSource(git, parent) !== commit) continue;
    await assertSourceOnlyResult(git, result);
    return parent;
  }
  return null;
}

// Adapt Git's right-hand tree to the metadata of the common ancestor. Its
// synthetic commit is only a merge input and never a published merge parent.
export async function taskSourceMergeInput(git, before, result, projection, explicitBase = null) {
  if (!projection) return result;
  const common = explicitBase || String(await git(["merge-base", before, result]));
  const owner = await readTree(git, common);
  if (!owner) throw new Error("Task source merge has no matching npm package base");
  const source = await readTree(git, result);
  const notes = owner.root.get(notesFile);
  if (notes) source.root.set(notesFile, notes);
  else source.root.delete(notesFile);
  source.manifest.value = setVersion(source.manifest.value, owner.manifest.value);
  source.lock.value = setVersion(source.lock.value, owner.lock.value);
  source.lock.value.packages[""] = setVersion(source.lock.value.packages[""], owner.lock.value.packages[""]);
  const tree = await writeTree(git, source);
  if (tree === String(await git(["rev-parse", result + "^{tree}"]))) return result;
  return writeProjectionCommit(git, tree, result, "Materialize common release metadata for native merge");
}
