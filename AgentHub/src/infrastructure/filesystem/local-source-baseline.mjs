import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rmdir, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { LOCAL_SOURCE_BASELINE_PROVENANCE, localSourceSelectionHash,
  normalizedReleaseBaseProvenance, assertHistoricalChangelogOriginal } from "../../domain/release-base-provenance.mjs";
import { runtimeRetirementCandidates } from "./runtime-release-retention-policy.mjs";
import { runtimeHostSourceHash } from "../process/runtime-host-source-identity.mjs";
import { TaskPreparationRejectedError } from "../../domain/task-preparation-error.mjs";
import { readNativeUpstreamAdoptions, assertNativeUpstreamOrigin } from "./native-upstream-adoption.mjs";
import { publicationStateRepositories } from "../persistence/publication-state.mjs";
import { canonicalPath } from "./config.mjs";
import { taskGitIdentityHash } from "../../domain/task-git-reference.mjs";
import { createSelectedGitBundle } from "./selected-git-bundle.mjs";
import { measureTaskOperation } from "../process/task-operation-timing.mjs";
import { observeRuntimeContent } from "./runtime-installation-custody.mjs";
import { isRuntimeSourceFile, verifyRuntimeManifest, releasePath } from "./runtime-manifest-verifier.mjs";
import { preparedRuntimeVariantMatchesPublic } from "../../domain/runtime-package-identity.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const reject = message => { throw new TaskPreparationRejectedError(`Installed local source baseline: ${message}`); };
const normalized = bytes => Buffer.from(Buffer.from(bytes).toString("utf8").replace(/\r\n/gu, "\n"));
const metadata = name => /^(?:docs|tests)\//u.test(name)
  || /(?:^|\/)[^/]+\.test\.(?:mjs|cjs|js)$/u.test(name) || /^(?:README|AGENTS)\.md$/u.test(name)
  || name === "distribution/INSTALL.md";
const hostInputs = new Set(["RuntimeHost/AgentHub.RuntimeHost.cs", "RuntimeHost/AgentHub.IconBuilder.cs",
  "RuntimeHost/app.manifest", "VSCodeExtension/media/agent-hub-mark.png"]);

const gitObjectId = value => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value ?? "");

async function readRetainedSourceCheckout(readSource, sourceRoot) {
  const [commit, tree, extra] = String(await readSource(sourceRoot, ["rev-parse", "HEAD^{commit}", "HEAD^{tree}"]))
    .trimEnd().split(/\r?\n/u);
  const directory = await lstat(sourceRoot, { bigint: true });
  if (!directory.isDirectory() || directory.isSymbolicLink()) reject("retained source directory changed");
  if (extra !== undefined || !gitObjectId(commit) || !gitObjectId(tree)
      || await readSource(sourceRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])) {
    reject("retained source checkout changed");
  }
  return { commit, tree, directory };
}

async function assertRetainedSourceCheckout(readSource, sourceRoot, expected) {
  const { commit, tree, directory } = await readRetainedSourceCheckout(readSource, sourceRoot);
  if (commit !== expected.commit || tree !== expected.tree
      || directory.dev !== expected.directory.dev || directory.ino !== expected.directory.ino
      || directory.birthtimeNs !== expected.directory.birthtimeNs) reject("retained source checkout changed");
}

// Object availability is not source authority. Import only the exact retained
// HEAD's reachable graph, without fetch/config/ref/FETCH_HEAD writes. The full
// installed-byte, selection, adoption and origin verifiers still decide carry.
async function ensureRetainedSourceHistory({ git, readSource, sourceRoot, source }) {
  const { commit, tree } = source;
  const present = String(await git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: `${commit}\n` }));
  if (present === `${commit} commit`) {
    const graph = String(await git(["rev-list", "--objects", "--missing=print", "--quiet", commit]));
    if (!graph.split(/\r?\n/u).some(line => line.startsWith("?"))) return;
  } else if (present !== `${commit} missing`) reject("consumer source object identity changed");

  const root = await mkdtemp(path.join(os.tmpdir(), "hub-installed-history-"));
  const rootIdentity = await lstat(root, { bigint: true });
  const bundle = path.join(root, "source.bundle");
  try {
    await createSelectedGitBundle({ root, sourceRoot, bundle, inputs: [commit], gitAt: readSource });
    const fileIdentity = await lstat(bundle, { bigint: true });
    await assertRetainedSourceCheckout(readSource, sourceRoot, source);
    await git(["bundle", "verify", bundle]);
    await git(["bundle", "unbundle", bundle]);
    if (await git(["rev-parse", `${commit}^{commit}`]) !== commit
        || await git(["rev-parse", `${commit}^{tree}`]) !== tree
        || String(await git(["rev-list", "--objects", "--missing=print", "--quiet", commit]))
          .split(/\r?\n/u).some(line => line.startsWith("?"))) reject("imported source graph changed");
    await assertRetainedSourceCheckout(readSource, sourceRoot, source);
    const [named, directory] = await Promise.all([lstat(bundle, { bigint: true }), lstat(root, { bigint: true })]);
    if (!named.isFile() || named.isSymbolicLink() || named.dev !== fileIdentity.dev || named.ino !== fileIdentity.ino
        || !directory.isDirectory() || directory.isSymbolicLink() || directory.dev !== rootIdentity.dev
        || directory.ino !== rootIdentity.ino || directory.birthtimeNs !== rootIdentity.birthtimeNs) {
      reject("installed history transport custody changed");
    }
    await unlink(bundle);
    await rmdir(root);
  } catch (error) {
    // Preserve failed/ambiguous transport for its caller; never remove a
    // replacement or reinterpret imported objects as an accepted mutation.
    error.installedHistoryTransportRoot = root;
    throw error;
  }
}

// Existing OWN publication is authority for its exact immutable historical
// notes/version, independently of local installed-source carry. Callers seal
// and recheck this invocation-local identity; it never advances a base or ref.
export async function publishedMetadataContext({ publication, repositoryRoot, git, verified = null }) {
  const root = canonicalPath(repositoryRoot);
  const entry = publicationStateRepositories(publication ?? {})
    .find(item => canonicalPath(item.root) === root);
  if (!publication?.generation || !entry) return null;
  const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
  if (!oid.test(entry.revision)) reject("published metadata identity changed");
  const recordHash = taskGitIdentityHash(entry);
  if (verified?.repositoryRoot === root && verified.generation === publication.generation
      && verified.recordHash === recordHash && verified.commit === entry.revision) return verified;
  const [commit, tree, ...extra] = String(await git(["rev-parse", "--revs-only",
    `${entry.revision}^{commit}`, `${entry.revision}^{tree}`])).split(/\r?\n/u);
  if (commit !== entry.revision || !oid.test(tree) || extra.length) reject("published metadata identity changed");
  return { generation: publication.generation, repositoryRoot: root, recordHash, commit, tree };
}

async function regular(file) {
  const info = await lstat(file).catch(error => {
    if (error.code === "ENOENT") reject("required source or installed artifact is absent");
    throw error;
  });
  if (!info.isFile() || info.isSymbolicLink()) reject("source evidence must be a regular file");
  return readFile(file);
}

async function retainedSourceManifest(installedBytes, environment) {
  const installed = JSON.parse(installedBytes);
  if (!installed.distributionSource || Object.hasOwn(installed, "sourceRoot")) {
    return { manifest: installed, portable: false };
  }
  // Source operator configuration supplies a locator, never Git or delivery
  // authority. The packager's prepared hash binds the whole retained body.
  const pathname = environment.AGENT_HUB_RETAINED_PREPARED_MANIFEST;
  if (!pathname || !path.isAbsolute(pathname)) reject("retained source root is absent");
  const preparedBytes = await regular(pathname);
  if (!preparedRuntimeVariantMatchesPublic(preparedBytes, installedBytes)) {
    reject("prepared manifest does not match installed manifest");
  }
  const manifest = JSON.parse(preparedBytes);
  if (!path.isAbsolute(manifest.sourceRoot)) reject("retained source root is absent");
  return { manifest, portable: true, async assertUnchanged() {
    if (!preparedBytes.equals(await regular(pathname))) reject("prepared manifest changed");
  } };
}

export function sourceMatches(source, physical, relative) {
  const pointer = /^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize (\d+)\n?$/u
    .exec(normalized(source).toString("utf8"));
  if (pointer) return sha(physical) === pointer[1] && physical.length === Number(pointer[2]);
  if (!/\.(?:mjs|cjs|js|json|md|css|html|py|ps1|txt|manifest|cs|sh)$/iu.test(relative)
      || source.includes(0) || physical.includes(0)
      || !Buffer.from(source.toString("utf8")).equals(source)
      || !Buffer.from(physical.toString("utf8")).equals(physical)) return source.equals(physical);
  return normalized(source).equals(normalized(physical));
}

// One invocation-local object read, not a cache of mutable installation facts.
// OID framing handles arbitrary binary/newline bytes without interpreting paths
// as cat-file input. Check every returned object's identity/type/length/content.
export async function sourceBlobs(git, entries, paths) {
  const requested = new Map();
  for (const file of paths) {
    const entry = entries.get(file);
    if (!entry || entry.type !== "blob" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(entry.oid)) reject("Git source entry is absent or malformed");
    requested.set(entry.oid, null);
  }
  if (!requested.size) return new Map();
  const raw = Buffer.from(await git(["cat-file", "--batch"], {
    input: [...requested.keys()].join("\n") + "\n", rawOutput: true,
  }));
  let offset = 0;
  for (const oid of requested.keys()) {
    const end = raw.indexOf(10, offset);
    if (end < offset) reject("Git source batch is truncated");
    const header = /^([a-f0-9]+) blob (0|[1-9][0-9]*)$/u.exec(raw.subarray(offset, end).toString("utf8"));
    const size = header ? Number(header[2]) : NaN;
    if (!header || header[1] !== oid || !Number.isSafeInteger(size) || size > raw.length - end - 2) reject("Git source batch identity or size changed");
    const body = raw.subarray(end + 1, end + 1 + size);
    offset = end + size + 2;
    if (raw[offset - 1] !== 10 || createHash(oid.length === 40 ? "sha1" : "sha256")
      .update(`blob ${size}\0`).update(body).digest("hex") !== oid) reject("Git source batch bytes changed");
    requested.set(oid, body);
  }
  if (offset !== raw.length) reject("Git source batch has trailing data");
  return new Map(paths.map(file => [file, requested.get(entries.get(file).oid)]));
}

async function readAgentHubSourceTree(git, revision) {
  const entries = String(await git(["ls-tree", "-r", "-z", revision, "--", "AgentHub"])).split("\0").filter(Boolean);
  return new Map(entries.map(entry => {
    const split = entry.indexOf("\t"), [mode, type, oid] = entry.slice(0, split).split(" ");
    return [entry.slice(split + 1), { mode, type, oid }];
  }));
}

async function assertCompiledHost({ sources, files, releaseRoot, sourceRoot }) {
  const expected = files.get("AgentHub.RuntimeHost.source.sha256");
  const artifact = files.get("AgentHub.RuntimeHost.exe");
  if (!expected || !artifact || !sourceRoot) reject("compiled Host provenance or artifact manifest is absent");
  const binary = await regular(path.join(releaseRoot, artifact.path));
  if (sha(binary) !== artifact.sha256 || binary.length !== artifact.bytes) reject("compiled Host installed bytes changed");
  const bytes = await regular(path.join(releaseRoot, expected.path));
  if (sha(bytes) !== expected.sha256 || bytes.length !== expected.bytes
      || (await runtimeHostSourceHash(sourceRoot)) !== bytes.toString("utf8").trim()) reject("compiled Host source changed");
  for (const relative of hostInputs) {
    const source = sources.get("AgentHub/" + relative);
    if (!source || !sourceMatches(source, await regular(path.join(sourceRoot, relative)), relative)) {
      reject("Host Git source differs from compiled inputs");
    }
  }
}

async function assertPortableAncestorSource({ git, manifest, files, releaseRoot }) {
  // The installed ancestor proves the running runtime. Its source inventory
  // has no influence on the newer published composition or its carry diff.
  const tree = await readAgentHubSourceTree(git, manifest.publicationRevision);
  const paths = [...tree.keys()].filter(file => isRuntimeSourceFile(file.slice(9)));
  const hasCompiledHost = files.has("AgentHub.RuntimeHost.source.sha256") || files.has("AgentHub.RuntimeHost.exe");
  const sources = await sourceBlobs(git, tree, paths);
  for (const [file, source] of sources) {
    const relative = file.slice(9);
    if (hasCompiledHost && hostInputs.has(relative)) continue;
    if (!sourceMatches(source, await regular(path.join(manifest.sourceRoot, relative)), relative)) {
      reject("retained source checkout changed (physical bytes): " + relative);
    }
  }
  if (hasCompiledHost) await assertCompiledHost({ sources, files, releaseRoot, sourceRoot: manifest.sourceRoot });
}

async function assertInheritedRepositoryFiles({ git, sourceCommit, agreedMainCommit, publishedCommit, tasks,
  inheritedMainMetadata }) {
  const outside = async commit => {
    const raw = Buffer.from(await git(["ls-tree", "-r", "-z", "--full-tree", commit], { rawOutput: true }));
    if (raw.length && raw.at(-1) !== 0) reject("repository inventory is malformed");
    const paths = new Set(), retained = new Map();
    let offset = 0;
    while (offset < raw.length) {
      const end = raw.indexOf(0, offset);
      const record = raw.subarray(offset, end);
      const tab = record.indexOf(9);
      if (tab < 0 || !/^(?:100644 blob|100755 blob|120000 blob|160000 commit) (?:[a-f0-9]{40}|[a-f0-9]{64})$/u
        .test(record.subarray(0, tab).toString("utf8")) || tab + 1 === record.length) reject("repository inventory is malformed");
      const name = record.subarray(tab + 1);
      const key = name.toString("hex");
      if (paths.has(key)) reject("repository inventory has ambiguous paths");
      paths.add(key);
      if (!name.subarray(0, 9).equals(Buffer.from("AgentHub/"))) retained.set(key, record.toString("base64"));
      offset = end + 1;
    }
    return retained;
  };
  const source = await outside(sourceCommit);
  const agreed = await outside(agreedMainCommit);
  const differences = [...new Set([...source.keys(), ...agreed.keys()])]
    .filter(key => source.get(key) !== agreed.get(key));
  if (!differences.length) return;
  const published = await outside(publishedCommit);
  const documentation = ["README.md", "AGENTS.md"].map(name => Buffer.from(name).toString("hex"));
  const changelog = Buffer.from("CHANGELOG.md").toString("hex");
  // Publication owns its already-published notes. Selected registered results
  // own exact root documentation, not arbitrary repository code/configuration.
  // Only TaskGit's protected Integrate preview may supply its existing dev metadata;
  // release callers never inherit rolling dev or a caller-provided public flag.
  const selected = tasks.filter(task => task.baseCommit === agreedMainCommit).map(task => task.resultCommit);
  const candidates = [...new Set([...selected, ...inheritedMainMetadata])];
  if (candidates.some(commit => typeof commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit))) {
    reject("repository metadata identity is malformed");
  }
  const known = [];
  for (const commit of candidates) {
    await git(["merge-base", "--is-ancestor", agreedMainCommit, commit]);
    known.push(await outside(commit));
  }
  for (const key of differences) {
    const entry = source.get(key);
    const regular = value => value && Buffer.from(value, "base64").subarray(0, 12).equals(Buffer.from("100644 blob "));
    if (key === changelog && regular(entry) && entry === published.get(key)) continue;
    if (documentation.includes(key) && regular(entry) && regular(agreed.get(key))
        && known.some(table => table.get(key) === entry)) continue;
    reject("repository files differ from agreed main");
  }
}

// Read-only verifier inside the existing candidate owner. No base/ref, runtime
// overlay, adoption, receipt or additional recovery registry is written here.
export async function assertInstalledAgreedMainOrigin({ provenance, git }) {
  const p = normalizedReleaseBaseProvenance(provenance);
  if (p?.kind !== LOCAL_SOURCE_BASELINE_PROVENANCE || !Array.isArray(p.adoptions) || p.adoptions.length) {
    reject("missing exact agreed main origin authority");
  }
  if (await git(["rev-parse", "refs/heads/main^{commit}"]) !== p.agreedMainCommit
      || String(await git(["ls-remote", "origin", "refs/heads/main"])).split(/\s/u)[0]
        !== p.approvedOriginMainCommit) reject("agreed main origin changed");
}

export async function assertOwnGitPublicationOrigin({ provenance, git, readOwnGitPublication, repositoryRoot, tasks }) {
  const p = normalizedReleaseBaseProvenance(provenance), proof = p?.ownGitPublication;
  if (!proof || typeof readOwnGitPublication !== "function") reject("OWN Git publication owner is unavailable");
  const originCommit = String(await git(["ls-remote", "origin", "refs/heads/main"])).split(/\s/u)[0];
  const current = readOwnGitPublication({ repositoryRoot, localMainCommit: p.agreedMainCommit,
    publishedRevision: p.publishedBaseCommit, originCommit, taskIds: tasks.map(task => task.taskId) });
  if (JSON.stringify(current) !== JSON.stringify(proof) || originCommit !== proof.commit
      || await git(["rev-parse", "refs/heads/main^{commit}"]) !== p.agreedMainCommit
      || await git(["rev-parse", `${proof.commit}^{tree}`]) !== proof.tree) reject("OWN Git publication origin changed");
  await git(["merge-base", "--is-ancestor", p.agreedMainCommit, proof.commit]);
  await git(["merge-base", "--is-ancestor", p.sourceBaseCommit, proof.commit]);
}

export async function assertHistoricalChangelog({ provenance, originalAuthority, tasks, repositoryRoot, git, runtimeRoot }) {
  const p = normalizedReleaseBaseProvenance(provenance), binding = p?.historicalChangelog;
  if (!binding) return [];
  assertHistoricalChangelogOriginal(p, originalAuthority, tasks, repositoryRoot);
  const pointer = JSON.parse(await regular(path.join(runtimeRoot, "current.json")));
  if (runtimeRetirementCandidates({ pointer, runningReleaseId: pointer.current }).reason !== null) reject("historical runtime retention is unproved");
  const retained = [pointer.runtimeRetention.current, pointer.runtimeRetention.previous, ...pointer.runtimeRetention.retired].filter(Boolean);
  if (retained.filter(r => r.releaseId === p.installedReleaseId && r.manifestSha256 === p.installedManifestSha256).length !== 1
      || retained.filter(r => r.releaseId === binding.installedReleaseId && r.manifestSha256 === binding.installedManifestSha256).length !== 1
      || binding.installedReleaseId === pointer.current) reject("historical installed manifest is not an exact retained binding");
  const bytes = await regular(path.join(runtimeRoot, "releases", binding.installedReleaseId, "runtime-manifest.json"));
  if (sha(bytes) !== binding.installedManifestSha256) reject("historical installed manifest changed");
  const manifest = JSON.parse(bytes.toString("utf8"));
  if (manifest.releaseId !== binding.installedReleaseId || typeof manifest.publicationRevision !== "string"
      || manifest.publicationRevision !== binding.sourceCommit || typeof manifest.sourceRoot !== "string"
      || !path.isAbsolute(manifest.sourceRoot)) reject("historical source manifest identity changed");
  const readGit = (args, options) => git(["--no-optional-locks", "--no-lazy-fetch", "--no-replace-objects",
    "-c", "core.fsmonitor=false", ...args], options);
  const root = await lstat(manifest.sourceRoot);
  if (!root.isDirectory() || root.isSymbolicLink()
      || await readGit(["-C", manifest.sourceRoot, "rev-parse", "HEAD^{commit}"]) !== binding.sourceCommit
      || await readGit(["-C", manifest.sourceRoot, "rev-parse", "HEAD^{tree}"]) !== binding.sourceTree
      || await readGit(["-C", manifest.sourceRoot, "status", "--porcelain=v1", "-z", "--untracked-files=all"])) reject("historical source HEAD/tree/clean custody changed");
  await readGit(["merge-base", "--is-ancestor", binding.sourceCommit, p.sourceBaseCommit]);
  const expected = `${binding.mode} blob ${binding.blob}\t${binding.path}\0`;
  for (const commit of [binding.sourceCommit, binding.resultCommit]) {
    if (String(await readGit(["--literal-pathspecs", "ls-tree", "--full-tree", "-z", commit, "--", binding.path], { rawOutput: true })) !== expected) {
      reject("historical root CHANGELOG path/mode/blob changed");
    }
  }
  return [{ taskId: binding.taskId, resultCommit: binding.resultCommit, path: binding.path, mode: binding.mode, blob: binding.blob }];
}

export function assertInstalledLocalSourceBaseline(input) {
  return verifyInstalledLocalSourceBaseline(input);
}

const sourcePatchHash = async (git, from, to) =>
  sha(await git(["diff", "--binary", "--full-index", "--no-renames", from, to], { rawOutput: true }));

async function verifyInstalledLocalSourceBaseline({
  provenance, git, primaryMainCommit, publishedRevision, planRevision, tasks, runtimeRoot,
  adoptionGit = git, repositoryRoot = null,
  originalAuthority = null,
  readOwnGitPublication = null,
  inheritedMainMetadata = [], environment = process.env, onVerified = null,
}, retainedHistory = null) {
  // A newly derived native baseline computes this hash here. Public and
  // recovered envelopes still compare their saved hash with a fresh Git read.
  const p = normalizedReleaseBaseProvenance(retainedHistory
    ? { ...provenance, sourcePatchSha256: await sourcePatchHash(git, publishedRevision, provenance.sourceBaseCommit) }
    : provenance);
  if (p?.kind !== LOCAL_SOURCE_BASELINE_PROVENANCE) reject("missing provenance");
  if (p.agreedMainCommit !== primaryMainCommit || p.publishedBaseCommit !== publishedRevision
      || p.planRevision !== planRevision || p.selectionHash !== localSourceSelectionHash(tasks)) reject("base, plan or selection changed");
  const currentFile = path.join(runtimeRoot, "current.json");
  const currentBytes = await regular(currentFile);
  const current = JSON.parse(currentBytes);
  if (current.current !== p.installedReleaseId) reject("installed release changed");
  const releaseRoot = path.join(runtimeRoot, "releases", p.installedReleaseId);
  const manifestBytes = await regular(path.join(releaseRoot, "runtime-manifest.json"));
  if (sha(manifestBytes) !== p.installedManifestSha256) reject("installed manifest changed");
  const evidence = await retainedSourceManifest(manifestBytes, environment);
  const { manifest, portable } = evidence;
  const publishedOnly = p.sourceBaseCommit === p.publishedBaseCommit;
  if (portable && ((!publishedOnly && manifest.publicationRevision !== p.sourceBaseCommit)
      || p.compositionBaseCommit !== (p.ownGitPublication?.commit ?? publishedRevision))) {
    reject("portable source or PUBLIC composition changed");
  }
  if (typeof manifest.publicationRevision === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(manifest.publicationRevision)
      && typeof manifest.sourceRoot === "string" && path.isAbsolute(manifest.sourceRoot)) {
    if (retainedHistory) {
      if (retainedHistory.manifestSha256 !== p.installedManifestSha256
          || retainedHistory.sourceRoot !== manifest.sourceRoot
          || retainedHistory.commit !== manifest.publicationRevision) reject("retained installed source identity changed");
    } else {
      const readSource = (cwd, args, options) => git(["-C", cwd, ...args], options);
      const source = await readRetainedSourceCheckout(readSource, manifest.sourceRoot);
      if (source.commit !== manifest.publicationRevision) reject("retained installed source identity changed");
      await ensureRetainedSourceHistory({ git, readSource, sourceRoot: manifest.sourceRoot, source });
    }
  }
  const readAdoptions = async () => {
    if (!p.adoptions) return [];
    if (!repositoryRoot) reject("adoption repository is absent");
    const adoptions = await readNativeUpstreamAdoptions({ git: adoptionGit, tasks, repositoryRoot,
      localMainCommit: primaryMainCommit });
    const pins = adoptions.map(({ taskId, resultCommit, recordRef, recordHash, adoptedCommit, acceptedLocalMainCommit }) =>
      ({ taskId, resultCommit, recordRef, recordHash, adoptedCommit, acceptedLocalMainCommit }));
    if (JSON.stringify(pins) !== JSON.stringify(p.adoptions)) reject("selected adoption receipts changed");
    return adoptions;
  };
  const adoptions = await readAdoptions();
  const validateOrigin = async (currentAdoptions = adoptions) => {
    if (p.ownGitPublication) return assertOwnGitPublicationOrigin({ provenance: p, git: adoptionGit,
      readOwnGitPublication, repositoryRoot, tasks });
    if (!p.adoptions) {
      if (String(await git(["ls-remote", "origin", "refs/heads/main"])).split(/\s/u)[0] !== publishedRevision) {
        reject("origin differs from the pinned OWN publication");
      }
      return;
    }
    await adoptionGit(["merge-base", "--is-ancestor", publishedRevision, p.approvedOriginMainCommit]);
    if (currentAdoptions.length) {
      await assertNativeUpstreamOrigin({ git: adoptionGit, adoptions: currentAdoptions, originCommit: p.approvedOriginMainCommit });
    } else {
      // No new incoming is adopted when origin is the exact already agreed main.
      // Seal that identity; an existing envelope cannot switch back to published.
      await git(["merge-base", "--is-ancestor", p.agreedMainCommit, p.sourceBaseCommit]);
      await assertInstalledAgreedMainOrigin({ provenance: p, git: adoptionGit });
    }
  };
  await validateOrigin();
  await git(["merge-base", "--is-ancestor", publishedRevision, p.sourceBaseCommit]);
  if (String(await git(["rev-parse", `${p.sourceBaseCommit}^{tree}`])) !== p.sourceBaseTree) reject("source tree changed");
  if (!retainedHistory && await sourcePatchHash(git, publishedRevision, p.sourceBaseCommit) !== p.sourcePatchSha256) {
    reject("source patch changed");
  }
  if (publishedOnly) {
    // No installed code is overlaid: the newer durable publication is the base.
    // Retain the old installation's separate identity and physical verification.
    if (!/^[a-f0-9]{40}$/u.test(manifest.publicationRevision ?? "")
        || manifest.publicationRevision === p.sourceBaseCommit
        || typeof manifest.sourceRoot !== "string" || !path.isAbsolute(manifest.sourceRoot)) {
      reject("published baseline requires an older retained installed source");
    }
  }
  if (manifest.releaseId !== p.installedReleaseId || !Array.isArray(manifest.files)
      || manifest.files.some(file => typeof file.path !== "string"
        || !/^[a-f0-9]{64}$/u.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 0)) reject("installed identity changed");
  const files = new Map(manifest.files.map(file => [file.path, file]));
  if (files.size !== manifest.files.length) reject("duplicate runtime paths");
  if (portable && publishedOnly) await assertPortableAncestorSource({ git, manifest, files, releaseRoot });
  const changed = String(await git(["diff", "--name-only", "--no-renames", "-z", publishedRevision, p.sourceBaseCommit]))
    .split("\0").filter(Boolean);
  const objects = await readAgentHubSourceTree(git, p.sourceBaseCommit);
  const changedSources = changed.filter(file => file.startsWith("AgentHub/") && !metadata(file.slice(9))
    && !file.slice(9).startsWith("RuntimeHost/") && !hostInputs.has(file.slice(9)));
  // Portable source proves the checkout separately from the packaged runtime.
  // A changed runtime input must still be present in the installed manifest.
  const retainedOnly = new Set(portable ? changedSources.filter(file => {
    const relative = file.slice(9);
    return !files.has(relative) && !isRuntimeSourceFile(relative);
  }) : []);
  for (const file of changedSources) {
    if (objects.get(file)?.mode !== "100644") reject("carry requires regular non-executable Git source entries");
  }
  const needsHost = changed.some(file => file.startsWith("AgentHub/") && hostInputs.has(file.slice(9)));
  const sources = await sourceBlobs(git, objects, [...new Set([...changedSources,
    ...(needsHost ? [...hostInputs].map(relative => `AgentHub/${relative}`) : [])])]);
  const observedFiles = onVerified ? await observeRuntimeContent([
    path.join(releaseRoot, "runtime-manifest.json"), path.join(runtimeRoot, "current.json"),
    ...(publishedOnly ? manifest.files.map(file => releasePath(releaseRoot, file.path))
      : changedSources.map(file => releasePath(retainedOnly.has(file) ? manifest.sourceRoot : releaseRoot, file.slice(9)))),
    ...(needsHost ? [
      path.join(releaseRoot, "AgentHub.RuntimeHost.exe"),
      path.join(releaseRoot, "AgentHub.RuntimeHost.source.sha256"),
      ...[...hostInputs].map(file => path.join(manifest.sourceRoot ?? releaseRoot, file)),
    ] : []),
  ], releaseRoot) : null;
  if (publishedOnly) await verifyRuntimeManifest(releaseRoot, p.installedReleaseId);
  let runtimeFiles = 0;
  let hostChanged = false;
  let repositoryFilesVerified = false;
  for (const file of changed) {
    if (!file.startsWith("AgentHub/")) {
      if (!repositoryFilesVerified) {
        await assertInheritedRepositoryFiles({ git, sourceCommit: p.sourceBaseCommit,
          agreedMainCommit: primaryMainCommit, publishedCommit: publishedRevision, tasks, inheritedMainMetadata });
        repositoryFilesVerified = true;
      }
      continue;
    }
    const relative = file.slice("AgentHub/".length);
    if (relative.startsWith("RuntimeHost/") && !hostInputs.has(relative)) reject(`unsupported Host source: ${relative}`);
    if (metadata(relative)) continue;
    if (objects.get(file)?.mode !== "100644") reject("carry requires regular non-executable Git source entries");
    if (hostInputs.has(relative)) { hostChanged = true; continue; }
    const source = sources.get(file);
    if (retainedOnly.has(file)) {
      if (!sourceMatches(source, await regular(releasePath(manifest.sourceRoot, relative)), relative)) {
        reject("retained source checkout changed (physical bytes): " + relative);
      }
      continue;
    }
    const installed = files.get(relative);
    if (!installed) reject(`carry path is absent from the installed runtime: ${relative}`);
    const physical = await regular(path.join(releaseRoot, relative));
    if (sha(physical) !== installed.sha256 || physical.length !== installed.bytes) reject(`installed bytes changed: ${relative}`);
    if (!sourceMatches(source, physical, relative)) reject("source differs from installed bytes: " + relative);
    if (portable && !sourceMatches(source, await regular(path.join(manifest.sourceRoot, relative)), relative)) {
      reject("retained source checkout changed (physical bytes): " + relative);
    }
    runtimeFiles += 1;
  }
  if (hostChanged) await assertCompiledHost({ sources, files, releaseRoot, sourceRoot: manifest.sourceRoot });
  const metadataBases = [p.sourceBaseCommit, ...(p.ownGitPublication ? [p.ownGitPublication.commit] : [])];
  // Keep the exact installed source's inherited metadata when an explicitly
  // verified source base has incorporated a later agreed main. This identity
  // comes from the hash-pinned installed manifest, never from Task arguments.
  const installedSource = typeof manifest.sourceRoot === "string" && path.isAbsolute(manifest.sourceRoot)
    && /^[a-f0-9]{40}$/u.test(manifest.publicationRevision ?? "") ? manifest.publicationRevision : null;
  const installedTree = portable && installedSource
    ? (publishedOnly ? await git(["rev-parse", installedSource + "^{tree}"]) : p.sourceBaseTree) : null;
  const assertSource = async () => {
    if (installedSource && (await git(["-C", manifest.sourceRoot, "rev-parse", "HEAD^{commit}"]) !== installedSource
        || (installedTree && await git(["-C", manifest.sourceRoot, "rev-parse", "HEAD^{tree}"]) !== installedTree)
        || await git(["-C", manifest.sourceRoot, "status", "--porcelain=v1", "-z", "--untracked-files=all"]))) {
      reject("retained installed source identity changed");
    }
  };
  if (installedSource) {
    await assertSource();
    await git(["merge-base", "--is-ancestor", installedSource, p.sourceBaseCommit]);
    if (installedSource !== p.sourceBaseCommit) metadataBases.push(installedSource);
  }
  await validateOrigin();
  const readChangelog = () => assertHistoricalChangelog({ provenance: p, originalAuthority, tasks, repositoryRoot, git, runtimeRoot });
  const changelogEntries = await readChangelog();
  const assertInstalledIdentity = async () => {
    const pointerBytes = await regular(path.join(runtimeRoot, "current.json"));
    if (current.current !== JSON.parse(pointerBytes).current
        || (portable || publishedOnly) && !currentBytes.equals(pointerBytes)) reject("installed release changed");
    if (!manifestBytes.equals(await regular(path.join(releaseRoot, "runtime-manifest.json")))) reject("installed manifest changed");
    await observedFiles?.();
    await evidence.assertUnchanged?.();
  };
  await assertInstalledIdentity();
  onVerified?.(async () => {
    await validateOrigin(await readAdoptions());
    await assertSource();
    await readChangelog();
    await assertInstalledIdentity();
  });
  return { provenance: p, runtimeFiles, hostChanged,
    metadataBases: portable ? [...new Set([p.compositionBaseCommit, publishedRevision])] : metadataBases,
    ...(changelogEntries.length ? { changelogEntries } : {}), ...(p.adoptions ? { adoptions } : {}) };
}

function samePublishedInstallation(pointer, expectedBytes, observedBytes) {
  if (expectedBytes.equals(observedBytes)) return true;
  let observed;
  try {
    observed = JSON.parse(observedBytes);
  } catch {
    return false;
  }
  if (runtimeRetirementCandidates({ pointer }).reason !== null
      || runtimeRetirementCandidates({ pointer: observed }).reason !== null) return false;
  // Published Integrate relies on the active and rollback bindings. Retirement of
  // already inactive releases changes only the separately owned retired list.
  const withoutRetired = value => ({ ...value, runtimeRetention: { ...value.runtimeRetention, retired: [] } });
  return isDeepStrictEqual(withoutRetired(pointer), withoutRetired(observed));
}

// Integrate uses the same installed-byte proof as preparation. Only the manifest's
// retained source checkout supplies a candidate commit; it is not trusted until
// the complete ordinary baseline verifier above accepts it.
export async function installedNativeHistoryBaseline({ git, sourceGit, repositoryRoot,
  primaryMainCommit, publishedRevision, tasks, runtimeRoot, planRevision, adoptions = [], readOwnGitPublication = null,
  inheritedMainMetadata = [], environment = process.env, onVerified = null, onNoBaseline = null }) {
  const currentFile = path.join(runtimeRoot, "current.json");
  const readCurrentEntry = () => lstat(currentFile).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!await readCurrentEntry()) {
    onNoBaseline?.(async () => {
      if (await readCurrentEntry()) reject("installed release appeared");
    });
    return null;
  }
  const currentBytes = await regular(currentFile);
  const current = JSON.parse(currentBytes);
  if (!/^[A-Za-z0-9._-]{1,200}$/u.test(current.current) || current.current.includes("..")) reject("installed identity changed");
  const manifestFile = path.join(runtimeRoot, "releases", current.current, "runtime-manifest.json");
  const bytes = await regular(manifestFile);
  const installed = JSON.parse(bytes);
  if (installed.releaseId !== current.current) reject("installed identity changed");
  const assertInstalled = async () => {
    if (!currentBytes.equals(await regular(currentFile))) reject("installed release changed");
    if (!bytes.equals(await regular(manifestFile))) reject("installed manifest changed");
  };
  // A normal published runtime already names the caller's durable publication.
  // Its generation checkout is disposable: it supplies no additional installed
  // local-source authority. Return the same no-carry result as an exact retained
  // published HEAD, using the immutable object in the registered repository.
  // Legacy/local repairs still require the complete retained-checkout proof below.
  if (installed.publicationRevision === publishedRevision) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(publishedRevision)
        || await git(["rev-parse", `${publishedRevision}^{commit}`]) !== publishedRevision) reject("published source identity changed");
    const assertPublished = async () => {
      if (!samePublishedInstallation(current, currentBytes, await regular(currentFile))) reject("installed release changed");
      if (!bytes.equals(await regular(manifestFile))) reject("installed manifest changed");
    };
    await assertPublished();
    onNoBaseline?.(assertPublished);
    return null;
  }
  const evidence = await retainedSourceManifest(bytes, environment);
  const { manifest, portable } = evidence;
  if (typeof manifest.sourceRoot !== "string" || !path.isAbsolute(manifest.sourceRoot)) reject("retained source root is absent");
  const readSource = sourceGit ?? ((cwd, args, options) => git(["-C", cwd, ...args], options));
  const source = await readRetainedSourceCheckout(readSource, manifest.sourceRoot);
  const { commit: sourceBaseCommit, tree: sourceBaseTree } = source;
  if (typeof manifest.publicationRevision === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(manifest.publicationRevision)
      && manifest.publicationRevision !== sourceBaseCommit) reject("retained installed source identity changed");
  if (sourceBaseCommit === publishedRevision) {
    onNoBaseline?.(async () => {
      await assertInstalled();
      await evidence.assertUnchanged?.();
      await assertRetainedSourceCheckout(readSource, manifest.sourceRoot, source);
    });
    return null;
  }
  await ensureRetainedSourceHistory({ git, readSource, sourceRoot: manifest.sourceRoot, source });
  // A confirmed publication already containing this exact installation owns
  // composition; it is not an installed-file carry or an installation outcome.
  const verifiedSource = manifest.publicationRevision === sourceBaseCommit
    && await git(["merge-base", sourceBaseCommit, publishedRevision]) === sourceBaseCommit
    ? publishedRevision : sourceBaseCommit;
  const verifiedTree = verifiedSource === sourceBaseCommit ? sourceBaseTree
    : await git(["rev-parse", verifiedSource + "^{tree}"]);
  const originCommit = !adoptions.length && (primaryMainCommit !== publishedRevision || readOwnGitPublication)
    ? String(await git(["ls-remote", "origin", "refs/heads/main"])).split(/\s/u)[0] : null;
  const agreedOrigin = primaryMainCommit !== publishedRevision && originCommit === primaryMainCommit;
  const ownGitPublication = !adoptions.length && !agreedOrigin && readOwnGitPublication
    ? readOwnGitPublication({ repositoryRoot, localMainCommit: primaryMainCommit, publishedRevision,
      originCommit, taskIds: tasks.map(task => task.taskId) }) : null;
  const p = { schemaVersion: 1, kind: LOCAL_SOURCE_BASELINE_PROVENANCE, publishedBaseCommit: publishedRevision,
    agreedMainCommit: primaryMainCommit, sourceBaseCommit: verifiedSource, sourceBaseTree: verifiedTree,
    ...(portable ? { compositionBaseCommit: ownGitPublication?.commit ?? publishedRevision } : {}),
    installedReleaseId: current.current, installedManifestSha256: sha(bytes), planRevision,
    selectionHash: localSourceSelectionHash(tasks), ...(adoptions.length ? {
      approvedOriginMainCommit: adoptions[0].adoptedCommit,
      adoptions: adoptions.map(({ taskId, resultCommit, recordRef, recordHash, adoptedCommit, acceptedLocalMainCommit }) =>
        ({ taskId, resultCommit, recordRef, recordHash, adoptedCommit, acceptedLocalMainCommit })),
    } : ownGitPublication ? { approvedOriginMainCommit: ownGitPublication.commit, adoptions: [], ownGitPublication }
      : agreedOrigin ? { approvedOriginMainCommit: primaryMainCommit, adoptions: [] } : {}) };
  let assertCurrent;
  const verified = await measureTaskOperation("native:installed-source-proof", () =>
    verifyInstalledLocalSourceBaseline({ provenance: p, git, repositoryRoot, primaryMainCommit,
      publishedRevision, planRevision, tasks, runtimeRoot, readOwnGitPublication, inheritedMainMetadata, environment,
      ...(onVerified ? { onVerified: recheck => { assertCurrent = recheck; } } : {}) },
    { manifestSha256: p.installedManifestSha256, sourceRoot: manifest.sourceRoot, commit: sourceBaseCommit }));
  await assertInstalled();
  await assertRetainedSourceCheckout(readSource, manifest.sourceRoot, source);
  await evidence.assertUnchanged?.();
  onVerified?.(verified, assertCurrent);
  return verified.provenance;
}
