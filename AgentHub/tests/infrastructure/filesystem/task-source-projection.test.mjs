import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareLocalBranch } from "../../../src/runtime/local-window-branches.mjs";

import {
  NATIVE_RELEASE_POLICY,
  assertNativePreparedComposition,
  prepareNativeGitObjects,
  mergeSelectedResults,
} from "../../../src/infrastructure/filesystem/native-release-merge.mjs";
import {
  materializeTaskSourceTree,
  projectTaskSource,
  taskSourceVersionOwner,
} from "../../../src/infrastructure/filesystem/task-source-projection.mjs";

import { TaskGitWorkspaceService } from "../../../src/infrastructure/filesystem/task-git-workspace.mjs";

async function repository(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-source-meta-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const gitAt = async (cwd, args, { env, input, rawOutput, acceptableExitCodes = [] } = {}) => {
    const result = spawnSync("git", ["-c", "user.name=Hub Test", "-c", "user.email=hub-test@invalid", ...args],
      { cwd, env: { ...gitEnv, ...env }, input, windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0 && !acceptableExitCodes.includes(result.status)) throw new Error(String(result.stderr));
    return rawOutput ? result.stdout : String(result.stdout).trim();
  };
  const git = (args, options) => gitAt(root, args, options);
  await git(["init", "-b", "main"]);
  const write = (name, value) => writeFile(path.join(root, name),
    typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
  const source = "AgentHub/";
  await mkdir(path.join(root, source));
  const pkg = { name: "agent-hub", private: true, version: "2.1.0", scripts: { test: "node --test" } };
  const lock = { name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true,
    packages: { "": { name: pkg.name, version: pkg.version } } };
  await write(source + "package.json", pkg);
  await write(source + "package-lock.json", lock);
  await write("CHANGELOG.md", "Release 2.1.0\n");
  await git(["add", "--all"]);
  await git(["commit", "-m", "Released"]);
  const main = await git(["rev-parse", "HEAD"]);
  return { root, git, gitAt, write, source, pkg, lock, main };
}

test("a shared Task source tree physically omits release metadata and materializes exact owner bytes", async t => {
  const f = await repository(t);
  const anchor = await projectTaskSource(f.git, f.main);
  assert.equal(await projectTaskSource(f.git, f.main), anchor);
  assert.equal(await f.git(["show", "-s", "--format=%P", anchor]), f.main);
  assert.equal(await f.git(["ls-tree", anchor, "--", "CHANGELOG.md"]), "");
  await f.git(["switch", "-c", "task", anchor]);
  const manifest = JSON.parse(await f.git(["show", "HEAD:" + f.source + "package.json"]));
  assert.equal(Object.hasOwn(manifest, "version"), false);
  assert.deepEqual(manifest.scripts, f.pkg.scripts);
  const lock = JSON.parse(await f.git(["show", "HEAD:" + f.source + "package-lock.json"]));
  assert.equal(Object.hasOwn(lock, "version"), false);
  assert.equal(Object.hasOwn(lock.packages[""], "version"), false);
  const cwd = path.join(f.root, f.source);
  const args = ["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"];
  const [runner, npmArgs] = process.platform === "win32"
    ? ["cmd.exe", ["/d", "/s", "/c", "npm.cmd " + args.join(" ")]]
    : ["npm", args];
  execFileSync(runner, npmArgs, { cwd, windowsHide: true, stdio: "pipe" });
  assert.equal(await f.git(["status", "--porcelain"]), "");
  assert.equal(await materializeTaskSourceTree(f.git, anchor, f.main), await f.git(["rev-parse", f.main + "^{tree}"]));
});

test("Integrate and Accept retain exact source ancestors and the destination release metadata", async t => {
  const f = await repository(t);
  const anchor = await projectTaskSource(f.git, f.main);
  await f.git(["switch", "-c", "task", anchor]);
  const sourcePackage = { name: f.pkg.name, private: true, scripts: { ...f.pkg.scripts, smoke: "node smoke.mjs" } };
  await f.write(f.source + "package.json", sourcePackage);
  await f.write(f.source + "smoke.mjs", "export {};\n");
  await f.git(["add", "--all"]);
  await f.git(["commit", "-m", "Task source"]);
  const resultCommit = await f.git(["rev-parse", "HEAD"]);
  const tasks = [{ taskId: "task-source-metadata", baseCommit: f.main, resultCommit }];

  await f.git(["switch", "main"]);
  const published = { ...f.pkg, version: "2.2.0" };
  const publishedLock = { ...f.lock, version: published.version,
    packages: { "": { name: f.pkg.name, version: published.version } } };
  await f.write(f.source + "package.json", published);
  await f.write(f.source + "package-lock.json", publishedLock);
  await f.write("CHANGELOG.md", "New destination notes\n");
  await f.git(["commit", "-am", "Prepare release"]);
  const baseCommit = await f.git(["rev-parse", "HEAD"]);

  for (const policy of ["native-dev-merge-v1", NATIVE_RELEASE_POLICY]) {
    const identity = { policy, baseCommit, tasks };
    const merged = await prepareNativeGitObjects({ git: f.git, baseCommit, tasks, identity });
    assert.ok(merged);
    assert.equal(await f.git(["show", "-s", "--format=%P", merged.head]), baseCommit + " " + resultCommit);
    assert.equal(await f.git(["show", merged.head + ":CHANGELOG.md"]), "New destination notes");
    assert.deepEqual(JSON.parse(await f.git(["show", merged.head + ":" + f.source + "package.json"])),
      { ...published, scripts: sourcePackage.scripts });
    assert.deepEqual(JSON.parse(await f.git(["show", merged.head + ":" + f.source + "package-lock.json"])), publishedLock);
    await assertNativePreparedComposition({ git: f.git, baseCommit, tasks, identity, ...merged });
  }
});

test("ordinary Claim shares the source-only Git base and unchanged Tasks have an empty source delta", async t => {
  const f = await repository(t);
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-source-meta-data-"));
  t.after(() => rm(dataDir, { force: true, recursive: true }));
  const workspace = new TaskGitWorkspaceService({ dataDir });
  const first = await workspace.prepare({
    projectRoot: f.root, taskId: "11111111-1111-4111-8111-111111111111", taskNumber: "HUB-1",
  });
  const second = await workspace.prepare({
    projectRoot: f.root, taskId: "22222222-2222-4222-8222-222222222222", taskNumber: "HUB-2",
  });
  assert.equal(first.baseCommit, f.main);
  assert.notEqual(first.headCommit, f.main);
  assert.equal(first.headCommit, second.headCommit);
  assert.equal(await f.git(["ls-tree", first.headCommit, "--", "CHANGELOG.md"]), "");
  assert.equal(await projectTaskSource(f.git, f.main), first.headCommit);
  const snapshot = await workspace.snapshot({ projectRoot: first.projectRoot, taskId: first.taskId, taskNumber: "HUB-1" });
  assert.deepEqual(snapshot.changedFiles, []);
  assert.equal(await f.git(["rev-parse", "HEAD"]), f.main);
});

test("a real content conflict issues the original Task parent and resumes without changing release metadata", async t => {
  const f = await repository(t);
  await f.write("same.txt", "base\n");
  await f.git(["add", "--all"]);
  await f.git(["commit", "-m", "Shared file"]);
  const agreed = await f.git(["rev-parse", "HEAD"]);
  await f.git(["switch", "-c", "task", await projectTaskSource(f.git, agreed)]);
  await f.write("same.txt", "task change\n");
  await f.git(["commit", "-am", "Task change"]);
  const resultCommit = await f.git(["rev-parse", "HEAD"]);
  await f.git(["switch", "main"]);
  await f.write("same.txt", "destination change\n");
  await f.git(["commit", "-am", "Destination change"]);
  const before = await f.git(["rev-parse", "HEAD"]);
  const root = path.join(f.root, ".git", "isolated-candidate");
  const tasks = [{ taskId: "source-only-conflict", baseCommit: agreed, resultCommit }];
  const identity = { policy: NATIVE_RELEASE_POLICY, baseCommit: before, tasks };
  const options = { root, sourceRoot: f.root, tasks, identity, baseCommit: before, gitAt: f.gitAt,
    readJson: async filename => {
      try { return JSON.parse(await readFile(filename, "utf8")); }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
    },
    writeJson: (filename, state) => writeFile(filename, JSON.stringify(state)),
    provisionNativeObjects: async ({ repository }) => {
      await f.gitAt(root, ["init", repository]);
      await writeFile(path.join(repository, ".git", "objects", "info", "alternates"),
        path.join(f.root, ".git", "objects").replaceAll("\\", "/") + "\n");
      return { kind: "fixture-objects" };
    },
    verifyNativeObjects: async ({ storage }) => assert.equal(storage.kind, "fixture-objects"),
  };
  await assert.rejects(mergeSelectedResults(options), error => error.code === "RELEASE_NATIVE_MERGE_CONFLICT"
    && error.conflicts.length === 1 && error.conflicts[0] === "same.txt");
  const issued = path.join(root, "repository");
  assert.equal(await f.gitAt(issued, ["rev-parse", "MERGE_HEAD"]), resultCommit);
  await writeFile(path.join(issued, "same.txt"), "destination change\ntask change\n");
  await f.gitAt(issued, ["add", "same.txt"]);
  await f.gitAt(issued, ["commit", "--no-edit"]);
  const merged = await mergeSelectedResults(options);
  assert.equal(await f.gitAt(issued, ["show", "-s", "--format=%P", merged.head]), before + " " + resultCommit);
  assert.equal(await f.gitAt(issued, ["show", merged.head + ":CHANGELOG.md"]), "Release 2.1.0");
  assert.equal(await f.git(["rev-parse", "HEAD"]), before);
});

test("source-only lineage refuses release fields or a restored CHANGELOG without discarding ordinary npm edits", async t => {
  const f = await repository(t);
  const projected = await projectTaskSource(f.git, f.main);
  await f.git(["switch", "-c", "task", projected]);
  for (const [file, value] of [
    [f.source + "package.json", { ...f.pkg, scripts: { ...f.pkg.scripts, smoke: "node smoke.mjs" } }],
    [f.source + "package-lock.json", f.lock],
    ["CHANGELOG.md", "Reintroduced notes\n"],
  ]) {
    await f.write(file, value);
    await f.git(["add", "--all"]);
    await f.git(["commit", "-m", "Restore release metadata"]);
    const resultCommit = await f.git(["rev-parse", "HEAD"]);
    const tasks = [{ taskId: "source-only-metadata", baseCommit: f.main, resultCommit }];
    for (const policy of ["native-dev-merge-v1", NATIVE_RELEASE_POLICY]) {
      await assert.rejects(prepareNativeGitObjects({ git: f.git, baseCommit: f.main, tasks,
        identity: { policy, baseCommit: f.main, tasks } }), /Source-only Task result restores release metadata/u);
    }
    await f.git(["switch", "--detach", projected]);
  }
});

test("local build provenance keeps the original versioned main even after main contains the Task", async t => {
  const f = await repository(t);
  const projected = await projectTaskSource(f.git, f.main);
  await f.git(["switch", "-c", "task", projected]);
  await f.write(f.source + "file.txt", "source");
  await f.git(["add", "--all"]);
  await f.git(["commit", "-m", "Task source"]);
  const result = await f.git(["rev-parse", "HEAD"]);
  assert.equal(await taskSourceVersionOwner(f.git, result), f.main);
  const tree = await materializeTaskSourceTree(f.git, result, f.main);
  const published = await f.git(["commit-tree", tree, "-p", f.main, "-p", result, "-m", "Release Task result"]);
  await f.git(["update-ref", "refs/heads/main", published, f.main]);
  assert.equal(await f.git(["merge-base", "refs/heads/main", result]), result);
  await f.write(f.source + "additional.txt", "late source-only edit");
  await f.git(["add", "--all"]);
  await f.git(["commit", "-m", "Continue published Task"]);
  const continued = await f.git(["rev-parse", "HEAD"]);
  assert.equal(await f.git(["merge-base", "refs/heads/main", continued]), result);
  assert.equal(await taskSourceVersionOwner(f.git, result), f.main);
  assert.equal(await taskSourceVersionOwner(f.git, continued), f.main);
  assert.equal(await taskSourceVersionOwner(f.git, published), null);
  await f.write(f.source + "package.json", f.pkg);
  await f.git(["commit", "-am", "Try restoring the release version"]);
  await assert.rejects(taskSourceVersionOwner(f.git, await f.git(["rev-parse", "HEAD"])),
    /Source-only Task result restores release metadata/u);
});

test("prepared local runtimes cannot bypass source-only metadata and version authority", async t => {
  const f = await repository(t);
  const projected = await projectTaskSource(f.git, f.main);
  await f.git(["switch", "-c", "task", projected]);
  const runtime = await mkdtemp(path.join(os.tmpdir(), "hub-source-cache-"));
  t.after(() => rm(runtime, { force: true, recursive: true }));
  const tools = path.join(runtime, "tools");
  await mkdir(path.join(tools, "src"), { recursive: true });
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  const toolFiles = {
    "package.json": JSON.stringify({ name: "test-tools", version: "0.1.0", type: "module" }),
    "src/runtime-build.mjs": "export function prepareRuntime({ releaseId }) { throw new Error('CACHE_PROBE:' + releaseId) }",
  };
  const names = Object.keys(toolFiles).sort();
  for (const name of names) await writeFile(path.join(tools, name), toolFiles[name]);
  await writeFile(path.join(tools, "export-manifest.json"), JSON.stringify({ apiVersion: 1, files: names }));
  const toolHash = sha(JSON.stringify(names.map(name => ({
    path: name, bytes: Buffer.byteLength(toolFiles[name]), sha256: sha(toolFiles[name]),
  }))));
  await writeFile(path.join(runtime, "config.json"), JSON.stringify({
    projectRoot: f.root, localWindow: { releaseToolsRoot: tools, releaseToolsSha256: toolHash },
  }));
  const repositoryRoot = await realpath(await f.git(["rev-parse", "--show-toplevel"]));
  const attempt = commit => prepareLocalBranch(runtime,
    { repository: repositoryRoot, ref: "refs/heads/task", commit }, "reuse-check");
  const prefix = "local-branch-" + projected;
  let cacheSuffix;
  await assert.rejects(attempt(projected), error => {
    if (!error.message.startsWith("CACHE_PROBE:" + prefix)) return false;
    cacheSuffix = error.message.slice(("CACHE_PROBE:" + prefix).length);
    return true;
  });
  async function cache(commit, version) {
    const releaseId = "local-branch-" + commit + cacheSuffix;
    const directory = path.join(runtime, "releases", releaseId);
    await mkdir(directory, { recursive: true });
    const pkg = JSON.stringify({ name: "agent-hub", version });
    const proofPath = "assets/local-window/launch-source.json";
    const proof = JSON.stringify({ schema: 1, commit, launchBranch: "task" }) + "\n";
    await mkdir(path.join(directory, "assets", "local-window"), { recursive: true });
    await writeFile(path.join(directory, proofPath), proof);
    await writeFile(path.join(directory, "package.json"), pkg);
    await writeFile(path.join(directory, "runtime-manifest.json"), JSON.stringify({
      releaseId, publicationRevision: commit, version,
      files: [
        { path: "package.json", bytes: Buffer.byteLength(pkg), sha256: sha(pkg) },
        { path: proofPath, bytes: Buffer.byteLength(proof), sha256: sha(proof) },
      ],
    }));
  }
  await cache(projected, "9.9.9");
  await assert.rejects(attempt(projected), /Prepared source-only runtime version differs from its agreed main/u);
  await cache(projected, f.pkg.version);
  assert.equal((await attempt(projected)).commit, projected);

  await f.write(f.source + "package.json", { ...f.pkg, version: "9.9.9" });
  await f.git(["commit", "-am", "Try restoring Task version"]);
  const invalid = await f.git(["rev-parse", "HEAD"]);
  await cache(invalid, "9.9.9");
  await assert.rejects(attempt(invalid), /Source-only Task result restores release metadata/u);
});
