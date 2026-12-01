import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { LOCAL_SOURCE_BASELINE_PROVENANCE, localSourceSelectionHash, releaseBaseProvenanceApprovedBase,
  normalizedReleaseBaseProvenance, assertReleaseBaseProvenance,
  releasePublicationBaseCommit } from "../../../src/domain/release-base-provenance.mjs";
import { assertInstalledLocalSourceBaseline, installedNativeHistoryBaseline } from "../../../src/infrastructure/filesystem/local-source-baseline.mjs";
import { TaskIntegrationGitService } from "../../../src/infrastructure/filesystem/task-integration-git.mjs";
import { defaultRuntimeRoot } from "../../../src/infrastructure/filesystem/runtime-layout.mjs";
import { readAgentHubVersion } from "../../../src/infrastructure/filesystem/agent-hub-package.mjs";
import { RUNTIME_HOST_SOURCE_INPUTS, runtimeHostSourceHash } from "../../../src/infrastructure/process/runtime-host-source-identity.mjs";


const run = promisify(execFile);
const hash = value => createHash("sha256").update(value).digest("hex");
async function git(root, args, options = {}) {
  const pending = run("git", args, { cwd: root, windowsHide: true, encoding: "buffer", maxBuffer: 8 * 1024 * 1024 });
  pending.child.stdin.end(options.input ?? "");
  const { stdout } = await pending;
  return options.rawOutput ? stdout : stdout.toString("utf8").trim();
}
async function save(root, name, value) {
  const file = path.join(root, name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, value);
}
async function commit(root, message) {
  await git(root, ["add", "-A"]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}
async function fixture(t, { conflict = false, retainedSource = false, selectedCount = 1, compiledHost = false,
  sourceOnlyInstaller = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-local-source-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = path.join(root, "origin.git"), primary = path.join(root, "primary"), carry = path.join(root, "carry");
  await git(root, ["init", "--bare", "--initial-branch=main", origin]);
  await git(root, ["clone", origin, primary]);
  await git(primary, ["config", "core.autocrlf", "false"]);
  await save(primary, ".gitattributes", "* text eol=lf\n");
  await save(primary, "AgentHub/package.json", JSON.stringify({ name: "agent-hub", version: "2026.10.12" }) + "\n");
  await save(primary, "AgentHub/package-lock.json", JSON.stringify({ name: "agent-hub", version: "2026.10.12",
    packages: { "": { name: "agent-hub", version: "2026.10.12" } } }) + "\n");
  await save(primary, "AgentHub/server.mjs", "export const repair = 0;\n");
  if (compiledHost) {
    for (const file of RUNTIME_HOST_SOURCE_INPUTS) await save(primary, "AgentHub/" + file, "Host input " + file + "\n");
  }
  const main = await commit(primary, "agreed main");
  await git(primary, ["push", "origin", "main"]);
  await git(primary, ["worktree", "add", "-b", "local-carry", carry, main]);
  await save(carry, "AgentHub/README.md", "Previously published OWN code.\n");
  if (conflict) await save(carry, "AgentHub/server.mjs", "export const repair = 3;\n");
  const published = await commit(carry, "OWN publication");
  await git(carry, ["push", "origin", "HEAD:main"]);
  await save(carry, "AgentHub/server.mjs", "export const repair = 1;\n");
  if (sourceOnlyInstaller) await save(carry, "AgentHub/distribution/install_release.py", "# dev-only installer\n");
  const source = await commit(carry, "installed local repair");
  const feature = path.join(root, "feature");
  await git(primary, ["worktree", "add", "-b", "selected-feature", feature, main]);
  await save(feature, conflict ? "AgentHub/server.mjs" : "AgentHub/feature.mjs",
    conflict ? "export const repair = 2;\n" : "export const selected = true;\n");
  const resultCommit = await commit(feature, "selected feature");
  const tasks = [{ taskId: "only-selected", taskRevision: 2, baseCommit: main, resultCommit }];
  for (let index = 1; index < selectedCount; index++) {
    const selectedRoot = path.join(root, `feature-${index}`);
    await git(primary, ["worktree", "add", "-b", `selected-feature-${index}`, selectedRoot, main]);
    await save(selectedRoot, `AgentHub/feature-${index}.mjs`, `export const selected = ${index};\n`);
    tasks.push({ taskId: `selected-${index}`, taskRevision: 2, baseCommit: main,
      resultCommit: await commit(selectedRoot, `selected feature ${index}`) });
  }
  const environment = { ...process.env, LOCALAPPDATA: path.join(root, "state"), XDG_STATE_HOME: path.join(root, "state") };
  const runtimeRoot = defaultRuntimeRoot({ environment });
  const release = path.join(runtimeRoot, "releases", "installed-repair");
  const version = readAgentHubVersion({ packageFile: path.join(carry, "AgentHub", "package.json") });
  const releaseVersion = version + ".1";
  const physical = Buffer.from("export const repair = 1;\r\n");
  await save(release, "server.mjs", physical);
  const files = [{ path: "server.mjs", bytes: physical.length, sha256: hash(physical) }];
  if (compiledHost) {
    for (const [file, text] of [
      ["AgentHub.RuntimeHost.exe", "compiled fixture"],
      ["AgentHub.RuntimeHost.source.sha256", await runtimeHostSourceHash(path.join(carry, "AgentHub"))],
    ]) {
      const bytes = Buffer.from(text);
      await save(release, file, bytes);
      files.push({ path: file, bytes: bytes.length, sha256: hash(bytes) });
    }
  }
  const manifest = Buffer.from(JSON.stringify({ releaseId: "installed-repair", version, releaseVersion,
    ...(retainedSource ? { sourceRoot: path.join(carry, "AgentHub"), publicationRevision: source } : {}), files }));
  await save(release, "runtime-manifest.json", manifest);
  await save(runtimeRoot, "current.json", JSON.stringify({ current: "installed-repair" }));
  await save(runtimeRoot, "publication-state.json", JSON.stringify({ repositories: [{ root: primary, revision: published }] }));
  const p = { schemaVersion: 1, kind: LOCAL_SOURCE_BASELINE_PROVENANCE, publishedBaseCommit: published,
    agreedMainCommit: main, sourceBaseCommit: source, sourceBaseTree: await git(primary, ["rev-parse", source + "^{tree}"]),
    sourcePatchSha256: hash(await git(primary, ["diff", "--binary", "--full-index", "--no-renames", published, source], { rawOutput: true })),
    installedReleaseId: "installed-repair", installedManifestSha256: hash(manifest),
    planRevision: "exact-plan", selectionHash: localSourceSelectionHash(tasks) };
  const verify = (extra = {}) => assertInstalledLocalSourceBaseline({ provenance: p,
    git: (args, options) => git(primary, args, options), primaryMainCommit: main,
    publishedRevision: published, planRevision: "exact-plan", tasks, runtimeRoot, ...extra });
  return { root, primary, carry, main, published, source, tasks, environment, runtimeRoot, release, physical, manifest, p, verify };
}

async function installPortableManifest(f, prepared = f.manifest) {
  const preparedFile = path.join(f.root, "retained-prepared-manifest.json");
  const installedFile = path.join(f.release, "runtime-manifest.json");
  const { sourceRoot, ...packageIdentity } = JSON.parse(prepared);
  assert.equal(sourceRoot, path.join(f.carry, "AgentHub"));
  const installed = Buffer.from(JSON.stringify({ ...packageIdentity, distributionSource: {
    repository: "IIITYRAELIII/AgentHub", commit: f.source, preparedManifestSha256: hash(prepared),
  } }));
  await writeFile(preparedFile, prepared);
  await writeFile(installedFile, installed);
  const environment = { ...f.environment, AGENT_HUB_RETAINED_PREPARED_MANIFEST: preparedFile };
  return { preparedFile, installedFile, installed, environment };
}

async function portableSourceFixture(t, options = {}) {
  const f = await fixture(t, { retainedSource: true, ...options });
  const portable = await installPortableManifest(f);
  const { environment } = portable;
  const currentFile = path.join(f.runtimeRoot, "current.json");
  const service = new TaskIntegrationGitService({ dataDir: path.join(f.root, "candidate-data"), environment });
  const selection = { projectRoot: f.primary, planRevision: f.p.planRevision, tasks: f.tasks };
  const input = { git: (args, options) => git(f.primary, args, options), sourceGit: git,
    repositoryRoot: f.primary, primaryMainCommit: f.main, publishedRevision: f.published,
    tasks: f.tasks, runtimeRoot: f.runtimeRoot, planRevision: f.p.planRevision, environment };
  return { ...f, ...portable, input, service, selection, currentFile,
    derive: () => service.deriveInstalledLocalSourceBaselineForSelection({ ...selection, publishedRevision: f.published }) };
}

test("portable installation prepares a PUBLIC candidate using the exact retained manifest", async t => {
  const f = await portableSourceFixture(t, { selectedCount: 2, sourceOnlyInstaller: true });
  const before = await Promise.all([f.currentFile, f.installedFile, f.preparedFile].map(file => readFile(file)));
  const provenance = await f.derive();
  assert.equal(provenance.installedManifestSha256, hash(f.installed));
  assert.equal(provenance.sourceBaseCommit, f.source);
  assert.equal(provenance.compositionBaseCommit, f.published);
  const candidate = await f.service.prepareCandidate({ projectRoot: f.primary, workspaceId: "workspace",
    planRevision: f.selection.planRevision, frozenTasks: f.tasks,
    approvedBaseCommit: releaseBaseProvenanceApprovedBase(provenance), baseProvenance: provenance });
  assert.equal(candidate.baseCommit, f.published);
  assert.deepEqual(candidate.manifest.tasks.map(task => task.resultCommit), f.tasks.map(task => task.resultCommit));
  assert.equal(await git(candidate.releaseRoot, ["show", candidate.preReleaseHead + ":AgentHub/server.mjs"]),
    "export const repair = 0;");
  assert.equal(await git(candidate.releaseRoot, ["show", candidate.preReleaseHead + ":AgentHub/feature.mjs"]),
    "export const selected = true;");
  assert.equal(await git(candidate.releaseRoot, ["show", candidate.preReleaseHead + ":AgentHub/feature-1.mjs"]),
    "export const selected = 1;");
  await assert.rejects(git(candidate.releaseRoot, ["merge-base", "--is-ancestor", f.source, candidate.preReleaseHead]),
    { code: 1 });
  await assert.rejects(git(candidate.releaseRoot,
    ["cat-file", "-e", candidate.preReleaseHead + ":AgentHub/distribution/install_release.py"]), { code: 128 });
  assert.deepEqual(await Promise.all([f.currentFile, f.installedFile, f.preparedFile].map(file => readFile(file))), before);
  assert.deepEqual(await readFile(path.join(f.release, "server.mjs")), f.physical);
  assert.equal(await git(f.carry, ["rev-parse", "HEAD"]), f.source);
  assert.equal(await git(f.primary, ["rev-parse", "HEAD"]), f.main);
});

test("portable dev verifies excluded installer source and still requires changed runtime files", async t => {
  const f = await portableSourceFixture(t, { sourceOnlyInstaller: true });
  const relative = "AgentHub/distribution/install_release.py";
  const original = await readFile(path.join(f.carry, relative));
  let recheck;
  const proof = await installedNativeHistoryBaseline({ ...f.input, onVerified: (_proof, verify) => { recheck = verify; } });
  assert.equal(proof.sourceBaseCommit, f.source);
  assert.equal(proof.compositionBaseCommit, f.published);
  assert.equal(typeof recheck, "function");
  await recheck();

  await git(f.carry, ["update-index", "--assume-unchanged", relative]);
  await save(f.carry, relative, "# substituted source\n");
  assert.equal(await git(f.carry, ["status", "--porcelain=v1"]), "");
  await assert.rejects(recheck(), /file changed after content proof/u);
  await assert.rejects(installedNativeHistoryBaseline(f.input), /retained source checkout changed \(physical bytes\)/u);
  await save(f.carry, relative, original);
  await git(f.carry, ["update-index", "--no-assume-unchanged", relative]);

  const prepared = JSON.parse(await readFile(f.preparedFile));
  prepared.files = prepared.files.filter(file => file.path !== "server.mjs");
  const omitted = await installPortableManifest(f, Buffer.from(JSON.stringify(prepared)));
  await assert.rejects(installedNativeHistoryBaseline({ ...f.input, environment: omitted.environment }),
    /carry path is absent from the installed runtime: server.mjs/u);
});

test("portable installation refuses absent or substituted prepared evidence, source and physical bytes", async t => {
  const f = await portableSourceFixture(t);
  await assert.rejects(installedNativeHistoryBaseline({ ...f.input, environment: {} }), /retained source root is absent/u);

  await writeFile(f.preparedFile, Buffer.concat([f.manifest, Buffer.from(" ")]));
  await assert.rejects(f.derive(), /prepared manifest does not match installed manifest/u);
  await writeFile(f.preparedFile, f.manifest);
  await writeFile(f.installedFile, JSON.stringify({ ...JSON.parse(f.installed), version: "2.0.0" }));
  await assert.rejects(f.derive(), /prepared manifest does not match installed manifest/u);
  await writeFile(f.installedFile, f.installed);

  const provenance = await f.derive();
  await writeFile(f.installedFile, Buffer.concat([f.installed, Buffer.from(" ")]));
  await assert.rejects(f.service.validateLocalSourceBaseline({ ...f.selection, provenance }), /installed manifest changed/u);
  await writeFile(f.installedFile, f.installed);

  await save(f.carry, "AgentHub/server.mjs", "dirty retained checkout\n");
  await assert.rejects(f.derive(), /retained source checkout changed/u);
  await save(f.carry, "AgentHub/server.mjs", "export const repair = 1;\n");
  await git(f.carry, ["update-index", "--assume-unchanged", "AgentHub/server.mjs"]);
  await save(f.carry, "AgentHub/server.mjs", "changed behind the clean index\n");
  assert.equal(await git(f.carry, ["status", "--porcelain=v1"]), "");
  await assert.rejects(f.derive(), /retained source checkout changed \(physical bytes\)/u);
  await save(f.carry, "AgentHub/server.mjs", "export const repair = 1;\n");
  await git(f.carry, ["update-index", "--no-assume-unchanged", "AgentHub/server.mjs"]);
  await git(f.carry, ["switch", "--detach", f.published]);
  await assert.rejects(f.derive(), /retained installed source identity changed/u);
  await git(f.carry, ["switch", "local-carry"]);
  await save(f.release, "server.mjs", "changed installed bytes\n");
  await assert.rejects(f.derive(), /installed bytes changed/u);
});

test("portable baseline revalidation refuses late changes to either manifest, current pointer or checkout", async t => {
  const f = await portableSourceFixture(t);
  const provenance = await f.derive();
  for (const [file, pattern] of [[f.preparedFile, /prepared manifest changed/u],
    [f.installedFile, /installed manifest changed/u], [f.currentFile, /installed release changed/u],
    [path.join(f.carry, "AgentHub", "server.mjs"), /retained source checkout changed/u]]) {
    const before = await readFile(file);
    let changed = false;
    const watchedGit = async (args, options) => {
      const result = await f.input.git(args, options);
      if (args[0] === "ls-remote" && !changed) {
        changed = true;
        await writeFile(file, Buffer.concat([before, Buffer.from(" ")]));
      }
      return result;
    };
    await assert.rejects(assertInstalledLocalSourceBaseline({ ...f.input, provenance, git: watchedGit }), pattern);
    assert.equal(changed, true);
    await writeFile(file, before);
  }
  assert.equal((await f.service.validateLocalSourceBaseline({ ...f.selection, provenance })).runtimeFiles, 1);
});

test("portable baseline refuses a late advance of ordinary origin main", async t => {
  const f = await portableSourceFixture(t);
  const provenance = await f.derive();
  const successorRoot = path.join(f.root, "public-successor");
  await git(f.primary, ["worktree", "add", "-b", "public-successor", successorRoot, f.published]);
  await save(successorRoot, "AgentHub/new-public.mjs", "export const publicSuccessor = true;\n");
  const successor = await commit(successorRoot, "public successor");
  let readOrigin = false;
  let advancedOrigin = false;
  const watchedGit = async (args, options) => {
    const result = await f.input.git(args, options);
    if (args[0] === "ls-remote") readOrigin = true;
    if (readOrigin && !advancedOrigin && args[0] === "diff" && args.includes("--name-only")) {
      await git(successorRoot, ["push", "origin", "HEAD:main"]);
      advancedOrigin = true;
    }
    return result;
  };
  await assert.rejects(assertInstalledLocalSourceBaseline({ ...f.input, provenance, git: watchedGit }), /origin differs/u);
  assert.equal(advancedOrigin, true);
  assert.equal((await git(f.primary, ["ls-remote", "origin", "refs/heads/main"])).split(/\s/u)[0], successor);
});

async function inheritedRepositoryFixture(t) {
  const f = await fixture(t);
  await save(f.primary, "TEAM_SKILLS/[Ж]/route.py", "accepted main routing\n");
  await save(f.primary, "CHANGELOG.md", "accepted main history\n");
  const main = await commit(f.primary, "accepted repository metadata after publication");
  await git(f.carry, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "merge", "--no-ff", "--no-edit", main]);
  const source = await git(f.carry, ["rev-parse", "HEAD"]);
  const provenance = async (commitId = source) => ({ ...f.p, agreedMainCommit: main,
    sourceBaseCommit: commitId, sourceBaseTree: await git(f.primary, ["rev-parse", commitId + "^{tree}"]),
    sourcePatchSha256: hash(await git(f.primary, ["diff", "--binary", "--full-index", "--no-renames",
      f.published, commitId], { rawOutput: true })) });
  return { ...f, main, source, provenance,
    verifyInherited: async (extra = {}) => f.verify({ primaryMainCommit: main,
      provenance: await provenance(), ...extra }) };
}

async function publishedAfterInstalledFixture(t, relation = "behind", options = {}) {
  const f = await fixture(t, options);
  const packageBytes = await readFile(path.join(f.carry, "AgentHub/package.json"));
  await save(f.release, "package.json", packageBytes);
  const manifest = { ...JSON.parse(f.manifest), publicationRevision: f.source,
    sourceRoot: path.join(f.carry, "AgentHub") };
  manifest.files.push({ path: "package.json", bytes: packageBytes.length, sha256: hash(packageBytes) });
  await save(f.release, "runtime-manifest.json", JSON.stringify(manifest));
  let published = f.published;
  if (relation !== "ahead") {
    const later = path.join(f.root, "later-public");
    await git(f.primary, ["worktree", "add", "-b", "later-public", later,
      relation === "behind" ? f.source : f.published]);
    if (relation === "unrelated") await git(later, ["checkout", "--orphan", "unrelated-public"]);
    await save(later, "AgentHub/server.mjs", "export const repair = 3;\n");
    await save(later, "AgentHub/new-public.mjs", "export const newPublic = true;\n");
    published = await commit(later, "newer public source");
    await git(later, ["push", ...(relation === "unrelated" ? ["--force"] : []), "origin", "HEAD:main"]);
  }
  await save(f.runtimeRoot, "publication-state.json", JSON.stringify({ repositories: [{ root: f.primary, revision: published }] }));
  const input = { git: (args, options) => git(f.primary, args, options), sourceGit: git,
    repositoryRoot: f.primary, primaryMainCommit: f.main, publishedRevision: published,
    tasks: f.tasks, runtimeRoot: f.runtimeRoot, planRevision: "published-plan", adoptions: [] };
  const candidate = new TaskIntegrationGitService({ dataDir: path.join(f.root, "candidate-data"), environment: f.environment });
  const derive = () => candidate.deriveInstalledLocalSourceBaselineForSelection({
    projectRoot: f.primary, planRevision: input.planRevision, tasks: f.tasks, publishedRevision: published });
  return { ...f, input, published, manifest, candidate, derive };
}

test("newer published ancestor continuation composes from public without installing or reverting it", async t => {
  const f = await publishedAfterInstalledFixture(t);
  const pointer = await readFile(path.join(f.runtimeRoot, "current.json"));
  const manifest = await readFile(path.join(f.release, "runtime-manifest.json"));
  const p = await f.derive();
  assert.equal(p.sourceBaseCommit, f.published);
  assert.equal(p.publishedBaseCommit, f.published);
  assert.equal(p.sourcePatchSha256, hash(Buffer.alloc(0)));
  assert.equal(p.installedReleaseId, "installed-repair");
  assert.equal(p.installedManifestSha256, hash(manifest));
  assert.equal(p.selectionHash, localSourceSelectionHash(f.tasks));
  const candidate = await f.candidate.prepareCandidate({ projectRoot: f.primary, workspaceId: "workspace",
    planRevision: f.input.planRevision, frozenTasks: f.tasks, approvedBaseCommit: p.sourceBaseCommit, baseProvenance: p });
  assert.equal(await git(candidate.releaseRoot, ["show", candidate.preReleaseHead + ":AgentHub/server.mjs"]), "export const repair = 3;");
  assert.equal(await git(candidate.releaseRoot, ["show", candidate.preReleaseHead + ":AgentHub/new-public.mjs"]), "export const newPublic = true;");
  assert.equal(await git(candidate.releaseRoot, ["show", candidate.preReleaseHead + ":AgentHub/feature.mjs"]), "export const selected = true;");
  assert.equal(candidate.manifest.baseProvenance.sourceBaseCommit, f.published);
  assert.deepEqual(await readFile(path.join(f.runtimeRoot, "current.json")), pointer);
  assert.deepEqual(await readFile(path.join(f.release, "runtime-manifest.json")), manifest);
  assert.deepEqual(await readFile(path.join(f.release, "server.mjs")), f.physical);
  assert.equal(await git(f.carry, ["rev-parse", "HEAD"]), f.source);
  assert.equal(await git(f.primary, ["rev-parse", "main"]), f.main);
  assert.equal(await git(f.primary, ["status", "--porcelain=v1"]), "");
});

test("portable installed ancestor prepares from newer PUBLIC and verifies its older runtime", async t => {
  const f = await publishedAfterInstalledFixture(t, "behind", { compiledHost: true });
  const prepared = await readFile(path.join(f.release, "runtime-manifest.json"));
  const portable = await installPortableManifest(f, prepared);
  const service = new TaskIntegrationGitService({ dataDir: path.join(f.root, "portable-candidate-data"),
    environment: portable.environment });
  const selection = { projectRoot: f.primary, planRevision: f.input.planRevision, tasks: f.tasks,
    publishedRevision: f.published };
  const provenance = await service.deriveInstalledLocalSourceBaselineForSelection(selection);
  assert.equal(provenance.sourceBaseCommit, f.published);
  assert.equal(provenance.compositionBaseCommit, f.published);
  assert.equal(provenance.installedManifestSha256, hash(portable.installed));
  assert.equal(provenance.sourcePatchSha256, hash(Buffer.alloc(0)));
  const candidate = await service.prepareCandidate({ ...selection, workspaceId: "workspace", frozenTasks: f.tasks,
    approvedBaseCommit: releaseBaseProvenanceApprovedBase(provenance), baseProvenance: provenance });
  assert.equal(candidate.baseCommit, f.published);
  assert.equal(await git(candidate.releaseRoot, ["show", candidate.preReleaseHead + ":AgentHub/server.mjs"]),
    "export const repair = 3;");
  assert.equal(await git(candidate.releaseRoot, ["show", candidate.preReleaseHead + ":AgentHub/feature.mjs"]),
    "export const selected = true;");
  assert.deepEqual(await readFile(portable.installedFile), portable.installed);
  assert.deepEqual(await readFile(path.join(f.release, "server.mjs")), f.physical);
  for (const [relative, message] of [
    ["server.mjs", /retained source checkout changed \(physical bytes\): server\.mjs/u],
    ["package-lock.json", /retained source checkout changed \(physical bytes\): package-lock\.json/u],
    [RUNTIME_HOST_SOURCE_INPUTS[0], /compiled Host source changed/u],
  ]) {
    const file = "AgentHub/" + relative;
    const original = await readFile(path.join(f.carry, file));
    await git(f.carry, ["update-index", "--assume-unchanged", file]);
    await save(f.carry, file, "source changed behind the clean index\n");
    assert.equal(await git(f.carry, ["status", "--porcelain=v1"]), "");
    assert.equal(await git(f.carry, ["rev-parse", "HEAD"]), f.source);
    await assert.rejects(service.deriveInstalledLocalSourceBaselineForSelection(selection), message);
    await save(f.carry, file, original);
    await git(f.carry, ["update-index", "--no-assume-unchanged", file]);
  }
  await save(f.release, "server.mjs", "changed older runtime bytes\n");
  await assert.rejects(service.deriveInstalledLocalSourceBaselineForSelection(selection), /hash|size|bytes/u);
});

test("installed ancestor continuation keeps physical, origin and retained-source refusals", async t => {
  const f = await publishedAfterInstalledFixture(t);
  const manifest = await readFile(path.join(f.release, "runtime-manifest.json"));
  await save(f.release, "server.mjs", "tampered\n");
  await assert.rejects(f.derive(), /runtime file (?:size|hash) mismatch/u);
  await save(f.release, "server.mjs", f.physical);
  await save(f.carry, "AgentHub/server.mjs", "dirty source\n");
  await assert.rejects(f.derive(), /retained source checkout changed/u);
  await save(f.carry, "AgentHub/server.mjs", "export const repair = 1;\n");
  await save(f.release, "runtime-manifest.json", JSON.stringify({ ...f.manifest, publicationRevision: f.main }));
  await assert.rejects(f.derive(), /retained installed source identity changed/u);
  await save(f.release, "runtime-manifest.json", manifest);
  const p = await f.derive();
  assert.throws(() => normalizedReleaseBaseProvenance({ ...p, sourcePatchSha256: "0".repeat(64) }), /provenance pins/u);
  await git(f.carry, ["push", "--force", "origin", "HEAD:main"]);
  await assert.rejects(f.derive(), /origin differs/u);
  assert.equal(await git(f.carry, ["rev-parse", "HEAD"]), f.source);
  assert.equal(await git(f.primary, ["status", "--porcelain=v1"]), "");
});

test("installed ancestor continuation rereads pointer and manifest after verification", async t => {
  const f = await publishedAfterInstalledFixture(t);
  const currentFile = path.join(f.runtimeRoot, "current.json"), manifestFile = path.join(f.release, "runtime-manifest.json");
  const pointer = await readFile(currentFile), manifest = await readFile(manifestFile);
  for (const which of ["pointer", "manifest"]) {
    let changed = false;
    const port = async (args, options) => {
      const result = await f.input.git(args, options);
      if (!changed && args[0] === "-C" && args.includes("status")) {
        // The first sourceGit clean read is separate; this is the verifier's
        // late retained-source read, after physical manifest verification.
        changed = true;
        await save(f.runtimeRoot, which === "pointer" ? "current.json" : "releases/installed-repair/runtime-manifest.json",
          which === "pointer" ? JSON.stringify({ current: "replacement" }) : Buffer.concat([manifest, Buffer.from(" ")]));
      }
      return result;
    };
    await assert.rejects(installedNativeHistoryBaseline({ ...f.input, git: port }), /installed (?:release|manifest) changed/u);
    assert.equal(changed, true);
    await writeFile(currentFile, pointer); await writeFile(manifestFile, manifest);
  }
});

test("ordinary Test derives and verifies the same installed source patch with one Git diff", async t => {
  const f = await publishedAfterInstalledFixture(t, "ahead");
  let patchReads = 0;
  const countedGit = async (args, options) => {
    if (args[0] === "diff" && args.includes("--binary")) patchReads += 1;
    return f.input.git(args, options);
  };
  const provenance = await installedNativeHistoryBaseline({ ...f.input, git: countedGit });
  assert.equal(provenance.sourceBaseCommit, f.source);
  assert.equal(provenance.sourcePatchSha256, f.p.sourcePatchSha256);
  assert.equal(patchReads, 1);
  await assertInstalledLocalSourceBaseline({ ...f.input, git: countedGit, provenance });
  assert.equal(patchReads, 2);
});

test("private installed repair ahead of publication remains an exact physical carry", async t => {
  const f = await publishedAfterInstalledFixture(t, "ahead");
  const p = await f.derive();
  assert.equal(p.sourceBaseCommit, f.source);
  assert.notEqual(p.sourceBaseCommit, p.publishedBaseCommit);
  assert.equal((await assertInstalledLocalSourceBaseline({ ...f.input, provenance: p })).runtimeFiles, 1);
  await assert.rejects(assertInstalledLocalSourceBaseline({ ...f.input, provenance: {
    ...p, sourceBaseCommit: f.published, sourceBaseTree: await git(f.primary, ["rev-parse", f.published + "^{tree}"]),
    sourcePatchSha256: hash(Buffer.alloc(0)),
  } }));
  assert.equal(await git(f.carry, ["rev-parse", "HEAD"]), f.source);
});

for (const relation of ["diverged", "unrelated"]) test(`unpublished ${relation} installed source is retained and refused`, async t => {
  const f = await publishedAfterInstalledFixture(t, relation);
  const pointer = await readFile(path.join(f.runtimeRoot, "current.json"));
  await assert.rejects(f.derive());
  assert.equal(await git(f.carry, ["rev-parse", "HEAD"]), f.source);
  assert.deepEqual(await readFile(path.join(f.runtimeRoot, "current.json")), pointer);
  assert.deepEqual(await readFile(path.join(f.release, "server.mjs")), f.physical);
  assert.equal(await git(f.primary, ["status", "--porcelain=v1"]), "");
});

test("valid installed source evidence is verified beyond the former record byte ceiling", async t => {
  const f = await fixture(t);
  const large = Buffer.concat([f.manifest, Buffer.alloc(17 * 1024 * 1024, 32)]);
  await save(f.release, "runtime-manifest.json", large);
  const result = await f.verify({ provenance: { ...f.p, installedManifestSha256: hash(large) } });
  assert.equal(result.runtimeFiles, 1);
  assert.deepEqual(await readFile(path.join(f.release, "runtime-manifest.json")), large);
  await assert.rejects(f.verify(), /installed manifest changed/u);
});

test("PUBLIC preparation composes the published base and three exact selected results without installed private code", async t => {
  const f = await fixture(t, { retainedSource: true, selectedCount: 3 });
  const service = new TaskIntegrationGitService({ dataDir: path.join(f.root, "data"), environment: f.environment });
  const beforePointer = await readFile(path.join(f.runtimeRoot, "current.json"));
  const beforeManifest = await readFile(path.join(f.release, "runtime-manifest.json"));
  const provenance = await service.deriveInstalledLocalSourceBaselineForSelection({ projectRoot: f.primary,
    publishedRevision: f.published, planRevision: f.p.planRevision, tasks: f.tasks });
  const candidate = await service.prepareCandidate({ projectRoot: f.primary, workspaceId: "workspace",
    planRevision: f.p.planRevision, frozenTasks: f.tasks,
    approvedBaseCommit: releaseBaseProvenanceApprovedBase(provenance), baseProvenance: provenance });
  assert.equal(await git(candidate.releaseRoot, ["show", candidate.preReleaseHead + ":AgentHub/server.mjs"]),
    "export const repair = 0;", "unselected installed repair must not enter PUBLIC source");
  assert.equal(candidate.baseCommit, f.published);
  assert.equal(candidate.manifest.baseProvenance.sourceBaseCommit, f.source);
  assert.equal(candidate.manifest.baseProvenance.compositionBaseCommit, f.published);
  assert.deepEqual(candidate.manifest.tasks.map(task => task.resultCommit), f.tasks.map(task => task.resultCommit));
  assert.equal(await git(candidate.releaseRoot, ["show", candidate.preReleaseHead + ":AgentHub/feature.mjs"]), "export const selected = true;");
  for (let index = 1; index < 3; index++) assert.equal(await git(candidate.releaseRoot,
    ["show", `${candidate.preReleaseHead}:AgentHub/feature-${index}.mjs`]), `export const selected = ${index};`);
  assert.deepEqual(await readFile(path.join(f.runtimeRoot, "current.json")), beforePointer);
  assert.deepEqual(await readFile(path.join(f.release, "runtime-manifest.json")), beforeManifest);
  assert.deepEqual(await readFile(path.join(f.release, "server.mjs")), f.physical);
  assert.equal(await git(f.carry, ["rev-parse", "HEAD"]), f.source);
  assert.equal(await git(f.primary, ["rev-parse", "HEAD"]), f.main);
  assert.equal(await git(f.primary, ["status", "--porcelain=v1"]), "");
  const checkpointFile = (await service.frozenCandidate(f.primary)).checkpointFile;
  const checkpoint = await readFile(checkpointFile);
  const manifest = await readFile(candidate.manifestFile);
  const request = { projectRoot: f.primary, workspaceId: "workspace", planRevision: f.p.planRevision,
    frozenTasks: f.tasks, approvedBaseCommit: f.published, baseProvenance: provenance };
  for (const changed of [
    { ...provenance, compositionBaseCommit: f.source },
    { ...provenance, sourceBaseTree: "0".repeat(40) },
    { ...provenance, selectionHash: "0".repeat(64) },
  ]) await assert.rejects(service.prepareCandidate({ ...request, baseProvenance: changed }), /changed|pins/u);
  await assert.rejects(service.prepareCandidate({ ...request, approvedBaseCommit: f.source,
    baseProvenance: f.p }), /operational only/u);
  await assert.rejects(service.prepareCandidate({ ...request, approvedBaseCommit: f.source, baseProvenance: {
    ...provenance, compositionBaseCommit: f.source, approvedOriginMainCommit: f.source, adoptions: [],
    ownGitPublication: { kind: "validated-own-git-publication-v1", operationId: "invented-publication", generation: 1,
      identitySha256: "0".repeat(64), repositoryRoot: f.primary, publishedBaseCommit: f.published,
      agreedMainCommit: f.main, commit: f.source, tree: provenance.sourceBaseTree },
  } }), /OWN Git publication|OWN publication/u);
  const publicationFile = path.join(f.runtimeRoot, "publication-state.json");
  const publication = await readFile(publicationFile);
  for (const value of [{}, { repositories: [{ root: path.join(f.root, "foreign"), revision: f.published }] }]) {
    await save(f.runtimeRoot, "publication-state.json", JSON.stringify(value));
    await assert.rejects(service.prepareCandidate(request), /changed|provenance/u);
  }
  await writeFile(publicationFile, publication);
  assert.deepEqual(await readFile(checkpointFile), checkpoint);
  assert.deepEqual(await readFile(candidate.manifestFile), manifest);
  const reused = await service.prepareCandidate(request);
  assert.equal(reused.preReleaseHead, candidate.preReleaseHead);
  assert.equal(reused.manifestHash, candidate.manifestHash);
  assert.deepEqual(await readFile(path.join(f.runtimeRoot, "current.json")), beforePointer);
  assert.deepEqual(await readFile(path.join(f.release, "server.mjs")), f.physical);
});

test("PUBLIC provenance separates exact operational source from the sole published composition base", () => {
  const p = { schemaVersion: 1, kind: LOCAL_SOURCE_BASELINE_PROVENANCE, publishedBaseCommit: "1".repeat(40),
    agreedMainCommit: "2".repeat(40), sourceBaseCommit: "3".repeat(40), sourceBaseTree: "4".repeat(40),
    sourcePatchSha256: "5".repeat(64), installedReleaseId: "private", installedManifestSha256: "6".repeat(64),
    planRevision: "plan", selectionHash: "7".repeat(64) };
  assert.deepEqual(normalizedReleaseBaseProvenance(p), p, "legacy operational shape is unchanged");
  assert.throws(() => assertReleaseBaseProvenance({ publishedBaseCommit: p.publishedBaseCommit,
    baseCommit: p.sourceBaseCommit, provenance: p }), /operational only/u);
  const publicInput = { ...p, compositionBaseCommit: p.publishedBaseCommit };
  const normalized = normalizedReleaseBaseProvenance(publicInput, p.publishedBaseCommit);
  assert.equal(releaseBaseProvenanceApprovedBase(normalized), p.publishedBaseCommit);
  assert.equal(releasePublicationBaseCommit({ baseCommit: p.publishedBaseCommit, baseProvenance: normalized }), p.publishedBaseCommit);
  assert.equal(normalized.sourceBaseCommit, p.sourceBaseCommit);
  for (const compositionBaseCommit of [p.sourceBaseCommit, "", null, "8".repeat(40)]) {
    assert.throws(() => normalizedReleaseBaseProvenance({ ...p, compositionBaseCommit }), /pins/u);
  }
  assert.throws(() => normalizedReleaseBaseProvenance(publicInput, p.sourceBaseCommit), /pins/u);
  assert.throws(() => normalizedReleaseBaseProvenance({ ...publicInput, skipIntegrity: true }), /exact/u);
  assert.throws(() => assertReleaseBaseProvenance({ publishedBaseCommit: "8".repeat(40),
    baseCommit: p.publishedBaseCommit, provenance: normalized }), /belongs/u);
  const native = normalizedReleaseBaseProvenance({ schemaVersion: 1, kind: "agreed-main-native-git-v1",
    publishedBaseCommit: p.publishedBaseCommit, agreedMainCommit: p.agreedMainCommit,
    compositionBaseCommit: p.publishedBaseCommit }, p.publishedBaseCommit);
  assert.equal(native.agreedMainCommit, p.agreedMainCommit);
  assert.equal(releaseBaseProvenanceApprovedBase(native), p.publishedBaseCommit);
});

test("installed source preserves exact inherited repository files from agreed main", { timeout: 90000 }, async t => {
  const f = await inheritedRepositoryFixture(t);
  const result = await f.verifyInherited();
  assert.equal(result.runtimeFiles, 1);
  assert.equal(await git(f.primary, ["rev-parse", "main"]), f.main);
  assert.equal(await git(f.primary, ["status", "--porcelain=v1"]), "");
  assert.equal(await git(f.primary, ["show", f.source + ":TEAM_SKILLS/[Ж]/route.py"]), "accepted main routing");
  await git(f.carry, ["push", "origin", "HEAD:main"]);
  await assert.rejects(f.verifyInherited(), /origin differs from the pinned OWN publication/u);
});



test("inherited repository proof refuses malformed or oversized raw Git manifests", async t => {
  const f = await inheritedRepositoryFixture(t);
  for (const defect of ["unterminated", "duplicate", "oversized", 41, 63, 65]) {
    await assert.rejects(f.verifyInherited({ git: async (args, options) => {
      const result = await git(f.primary, args, options);
      if (args[0] !== "ls-tree" || !args.includes("--full-tree")) return result;
      const raw = Buffer.from(result);
      if (defect === "unterminated") return raw.subarray(0, raw.length - 1);
      if (defect === "duplicate") return Buffer.concat([raw, raw.subarray(0, raw.indexOf(0) + 1)]);
      if (typeof defect === "number") {
        const start = raw.indexOf(32, raw.indexOf(32) + 1) + 1;
        const end = raw.indexOf(9);
        return Buffer.concat([raw.subarray(0, start), Buffer.alloc(defect, 97), raw.subarray(end)]);
      }
      return Buffer.alloc(4 * 1024 * 1024 + 1);
    } }), /repository inventory/u);
  }
});

// Deterministic Git port with real disposable inputs, manifest and artifact.
// The existing tests below separately exercise the native Git candidate owner.
async function hostFixture(t, { changed = "RuntimeHost/AgentHub.RuntimeHost.cs",
  artifact = "exact", manifestArtifact = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-local-host-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtimeRoot = path.join(root, "runtime"), inputs = path.join(root, "inputs");
  const release = path.join(runtimeRoot, "releases", "installed-host");
  const sources = new Map([
    ["RuntimeHost/AgentHub.RuntimeHost.cs", Buffer.from("// exact host input\n")],
    ["RuntimeHost/AgentHub.IconBuilder.cs", Buffer.from("// exact icon builder\n")],
    ["RuntimeHost/app.manifest", Buffer.from("<exact/>\n")],
    ["VSCodeExtension/media/agent-hub-mark.png", Buffer.from("synthetic image bytes")],
  ]);
  for (const [name, bytes] of sources) await save(inputs, name, bytes);
  const marker = Buffer.from(await runtimeHostSourceHash(inputs));
  const binary = Buffer.from("original compiled host artifact");
  const changedBinary = Buffer.from(binary); changedBinary[0] ^= 1;
  await save(release, "AgentHub.RuntimeHost.source.sha256", marker);
  if (artifact === "directory") await mkdir(path.join(release, "AgentHub.RuntimeHost.exe"), { recursive: true });
  else if (artifact !== "missing") await save(release, "AgentHub.RuntimeHost.exe",
    artifact === "changed" ? changedBinary :
      artifact === "truncated" ? binary.subarray(0, 5) : binary);
  const files = [{ path: "AgentHub.RuntimeHost.source.sha256", bytes: marker.length, sha256: hash(marker) }];
  if (manifestArtifact) files.push({ path: "AgentHub.RuntimeHost.exe", bytes: binary.length, sha256: hash(binary) });
  const manifest = Buffer.from(JSON.stringify({ releaseId: "installed-host", sourceRoot: inputs, files }));
  await save(release, "runtime-manifest.json", manifest);
  await save(runtimeRoot, "current.json", JSON.stringify({ current: "installed-host" }));
  const patch = Buffer.from("exact pinned diff for " + changed);
  const tasks = [{ taskId: "selected", taskRevision: 1, baseCommit: "1".repeat(40), resultCommit: "2".repeat(40) }];
  const p = { schemaVersion: 1, kind: LOCAL_SOURCE_BASELINE_PROVENANCE, publishedBaseCommit: "3".repeat(40),
    agreedMainCommit: "1".repeat(40), sourceBaseCommit: "4".repeat(40), sourceBaseTree: "5".repeat(40),
    sourcePatchSha256: hash(patch), installedReleaseId: "installed-host", installedManifestSha256: hash(manifest),
    planRevision: "exact-plan", selectionHash: localSourceSelectionHash(tasks) };
  const sourceOid = bytes => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const blobs = new Map([...sources.values()].map(bytes => [sourceOid(bytes), bytes]));
  const gitPort = async (args, options = {}) => {
    if (args[0] === "ls-remote") return p.publishedBaseCommit + "\trefs/heads/main";
    if (args[0] === "merge-base") return "";
    if (args[0] === "rev-parse") return p.sourceBaseTree;
    if (args[0] === "diff") return args.includes("--binary") ? patch : "AgentHub/" + changed + "\0";
    if (args[0] === "ls-tree") return [...new Set([...sources.keys(), changed])]
      .map(name => "100644 blob " + (sources.has(name) ? sourceOid(sources.get(name)) : "a".repeat(40)) + "\tAgentHub/" + name + "\0").join("");
    if (args[0] === "cat-file" && args[1] === "--batch") return Buffer.concat(String(options.input).trim().split("\n").map(oid => {
      assert.ok(blobs.has(oid), "unexpected Git object " + oid);
      const bytes = blobs.get(oid);
      return Buffer.concat([Buffer.from(`${oid} blob ${bytes.length}\n`), bytes, Buffer.from("\n")]);
    }));
    if (args[0] === "show") {
      const name = args[1].split(":AgentHub/")[1];
      assert.ok(sources.has(name), "unexpected Git source read " + name);
      return sources.get(name);
    }
    throw new Error("unexpected Git operation " + args[0]);
  };
  return () => assertInstalledLocalSourceBaseline({ provenance: p, git: gitPort,
    primaryMainCommit: p.agreedMainCommit, publishedRevision: p.publishedBaseCommit,
    planRevision: p.planRevision, tasks, runtimeRoot });
}

test("compiled Host accepts only exact supported inputs and the manifest-matching artifact", async t => {
  for (const changed of ["RuntimeHost/AgentHub.RuntimeHost.cs", "RuntimeHost/AgentHub.IconBuilder.cs",
    "RuntimeHost/app.manifest", "VSCodeExtension/media/agent-hub-mark.png"]) {
    const verify = await hostFixture(t, { changed });
    assert.equal((await verify()).hostChanged, true);
  }
});







test("installed local source rejects substituted pins, selection, source and actual runtime bytes", async t => {
  const f = await fixture(t);
  assert.equal((await f.verify()).runtimeFiles, 1);
  for (const key of ["sourceBaseTree", "sourcePatchSha256", "installedManifestSha256"]) {
    const p = { ...f.p, [key]: "0".repeat(key === "sourceBaseTree" ? 40 : 64) };
    await assert.rejects(f.verify({ provenance: p }), /changed/);
  }
  await assert.rejects(f.verify({ primaryMainCommit: "0".repeat(40) }), /changed/);
  await assert.rejects(f.verify({ publishedRevision: "0".repeat(40) }), /changed/);
  await assert.rejects(f.verify({ planRevision: "another-plan" }), /changed/);
  await assert.rejects(f.verify({ tasks: [{ ...f.tasks[0], resultCommit: f.source }] }), /changed/);
  assert.throws(() => normalizedReleaseBaseProvenance({ ...f.p, skipIntegrity: true }), /exact/);
  await save(f.release, "server.mjs", "tampered\n");
  await assert.rejects(f.verify(), /installed bytes changed/);
  await save(f.release, "server.mjs", f.physical);
  await save(f.runtimeRoot, "current.json", JSON.stringify({ current: "another-release" }));
  await assert.rejects(f.verify(), /installed release changed/);
  await save(f.runtimeRoot, "current.json", JSON.stringify({ current: "installed-repair" }));
  await save(f.carry, "AgentHub/server.mjs", "export const repair = 2;\n");
  const substituted = await commit(f.carry, "uninstalled source");
  const p = { ...f.p, sourceBaseCommit: substituted,
    sourceBaseTree: await git(f.primary, ["rev-parse", substituted + "^{tree}"]),
    sourcePatchSha256: hash(await git(f.primary, ["diff", "--binary", "--full-index", "--no-renames", f.published, substituted], { rawOutput: true })) };
  await assert.rejects(f.verify({ provenance: p }), /source differs/);
  await save(f.carry, "AgentHub/server.mjs", "export const repair = 1;\n");
  await git(f.carry, ["add", "AgentHub/server.mjs"]);
  await git(f.carry, ["update-index", "--chmod=+x", "AgentHub/server.mjs"]);
  await git(f.carry, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "uninstalled mode"]);
  const modeSource = await git(f.carry, ["rev-parse", "HEAD"]);
  const modePin = { ...f.p, sourceBaseCommit: modeSource,
    sourceBaseTree: await git(f.primary, ["rev-parse", modeSource + "^{tree}"]),
    sourcePatchSha256: hash(await git(f.primary, ["diff", "--binary", "--full-index", "--no-renames", f.published, modeSource], { rawOutput: true })) };
  await assert.rejects(f.verify({ provenance: modePin }), /regular non-executable/);
  await git(f.carry, ["push", "origin", "HEAD:main"]);
  await assert.rejects(f.verify(), /origin differs/);
  assert.equal(await git(f.primary, ["rev-parse", "main"]), f.main);
  assert.equal(await git(f.primary, ["status", "--porcelain=v1"]), "");
});

test("portable source operator admits ordinary Test and Await without composing the installed patch", { timeout: 120_000 }, async t => {
  const f = await portableSourceFixture(t);
  const { executeTaskAwaitCutover, inspectTaskAwaitCutoverSource, openTaskAwaitCutoverRuntime } =
    await import("../../../task-await-cutover.mjs");
  const { openTaskOperationReconciliationStores } = await import(
    "../../../src/interfaces/cli/task-operation-reconciliation-runtime.mjs");
  const { TaskGitWorkspaceService } = await import("../../../src/infrastructure/filesystem/task-git-workspace.mjs");
  const dataDir = path.join(f.runtimeRoot, "data");
  const environment = { LOCALAPPDATA: f.environment.LOCALAPPDATA, XDG_STATE_HOME: f.environment.XDG_STATE_HOME,
    AGENT_HUB_RETAINED_PREPARED_MANIFEST: f.preparedFile };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  try {
    await mkdir(dataDir, { recursive: true });
    await save(f.runtimeRoot, "publication-state.json", JSON.stringify({
      generation: "public-before-portable-fixture", revision: f.published,
      repositories: [{ root: f.primary, revision: f.published }],
    }));
    await git(f.primary, ["config", "user.name", "Test"]);
    await git(f.primary, ["config", "user.email", "test@example.invalid"]);
    const raw = await openTaskOperationReconciliationStores({ databaseFile: path.join(dataDir, "journal.sqlite") });
    let assigned, workspace, stream;
    try {
      const catalog = raw.workspaceCatalogStore;
      workspace = catalog.createWorkspace({ name: "Portable Test", settings: { workingDirectory: f.primary, releaseWorkflowEnabled: true } });
      stream = catalog.createStream({ workspaceId: workspace.id, name: "Executor", settings: {} });
      catalog.bindThread({ provider: "codex", threadId: "fixture-thread", streamId: stream.id });
      const task = raw.taskBoardStore.create({ text: "Selected ordinary Test", bucket: "workspace", workspaceId: workspace.id });
      raw.taskBoardStore.claim(task.id, { workspaceId: workspace.id, streamId: stream.id,
        provider: "codex", threadId: "fixture-thread", turnId: "fixture-turn",
        operationId: "fixture-claim" });
      assigned = raw.taskBoardStore.task(task.id);
    } finally {
      raw.taskBoardStore.close();
      raw.workspaceCatalogStore.close();
    }
    const owner = new TaskGitWorkspaceService({ dataDir, recordTiming: () => {} });
    const managed = await owner.prepare({ taskId: assigned.id, taskNumber: assigned.taskNumber,
      projectRoot: f.primary, dependencyMode: "skip" });
    await save(managed.projectRoot, "AgentHub/selected.mjs", "export const ordinaryTest = true;\n");
    const selected = await commit(managed.projectRoot, "ordinary Test source");
    const sourceTree = await git(managed.projectRoot, ["rev-parse", "HEAD^{tree}"]);
    const outcome = await executeTaskAwaitCutover({
      ordinaryTest: true, workspaceId: workspace.id, streamId: stream.id, provider: "codex", threadId: "fixture-thread",
      taskId: assigned.id, requestId: "portable-ordinary-test", repositoryRoot: f.primary,
      expectedTaskRevision: assigned.revision, expectedSourceCommit: selected,
      expectedSourceTree: sourceTree, expectedSourceBranch: managed.branch,
    }, {
      inspectSource: input => inspectTaskAwaitCutoverSource(input, { sourceRoot: managed.projectRoot }),
      openRuntime: () => openTaskAwaitCutoverRuntime({ config: { dataDir, taskBoard: { autoPlaceConfidence: 0 } },
        taskGitWorkspaces: owner }),
    });
    assert.equal(outcome.result.workflowStatus, "testing");
    assert.equal(outcome.result.gitReferences[0].resultCommit, selected);
    const dev = await git(f.primary, ["rev-parse", "dev^{commit}"]);
    await git(f.primary, ["merge-base", "--is-ancestor", selected, dev]);
    await assert.rejects(git(f.primary, ["merge-base", "--is-ancestor", f.source, dev]), { code: 1 });
    assert.equal(await git(f.primary, ["show", dev + ":AgentHub/server.mjs"]), "export const repair = 0;");
    const resumed = await openTaskAwaitCutoverRuntime({ config: { dataDir, taskBoard: { autoPlaceConfidence: 0 } },
      taskGitWorkspaces: owner });
    try {
      const context_token = resumed.service.contextToken({ provider: "codex", threadId: "fixture-thread", streamId: stream.id });
      const tested = resumed.taskBoard.task(assigned.id);
      const accepted = await resumed.service.call("hub_task_status_update", { context_token,
        task_id: assigned.id, request_id: "portable-ordinary-await", status: "awaiting_implementation",
        expected_task_revision: tested.revision, expected_workflow_status: "testing",
      });
      assert.equal(accepted.workflowStatus, "awaiting_implementation");
      assert.equal(accepted.releaseIntegration.resultCommit, selected);
      const composition = new TaskIntegrationGitService({ dataDir, environment: f.input.environment });
      const candidate = await composition.frozenCandidate(f.primary);
      assert.equal(candidate.baseCommit, f.published);
      assert.deepEqual(candidate.manifest.tasks.map(task => task.resultCommit), [selected]);
      assert.equal(await git(candidate.releaseRoot, ["show", candidate.preReleaseHead + ":AgentHub/server.mjs"]), "export const repair = 0;");
      await git(candidate.releaseRoot, ["merge-base", "--is-ancestor", f.published, candidate.preReleaseHead]);
      await git(candidate.releaseRoot, ["merge-base", "--is-ancestor", selected, candidate.preReleaseHead]);
      await assert.rejects(git(candidate.releaseRoot, ["merge-base", "--is-ancestor", f.source, candidate.preReleaseHead]), { code: 1 });
    } finally { resumed.close(); }
    assert.equal(await git(f.primary, ["rev-parse", "HEAD"]), f.main);
    assert.deepEqual(await readFile(f.installedFile), f.installed);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
