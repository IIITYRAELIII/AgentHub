import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { prepareLocalBranch } from "../../src/runtime/local-window-branches.mjs";
import { verifyRuntimeManifest } from "../../src/infrastructure/filesystem/runtime-manifest-verifier.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Hub Test", "-c", "user.email=hub-test@invalid", ...args],
  { cwd, env: gitEnv, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function fixture(t, { remoteMain = false, builderMode = "success" } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "hub-window-build-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const remote = path.join(root, "remote");
  const repository = path.join(root, "repo");
  const runtime = path.join(root, "runtime");
  const tools = path.join(root, "tools");
  await mkdir(remote);
  git(remote, "init", "-b", "main");
  await mkdir(path.join(remote, "AgentHub"));
  await writeFile(path.join(remote, "AgentHub", "package.json"), JSON.stringify({ name: "agent-hub", version: "1.2.3" }));
  await writeFile(path.join(remote, ".gitignore"), "/build-output/\n");
  git(remote, "add", ".");
  git(remote, "commit", "-m", "Initial");
  git(root, "clone", "--", remote, repository);
  const sourceRepo = remoteMain ? remote : repository;
  if (!remoteMain) git(repository, "switch", "-c", "development");
  await writeFile(path.join(sourceRepo, "AgentHub", "source.txt"), "selected commit");
  git(sourceRepo, "add", ".");
  git(sourceRepo, "commit", "-m", "Selected source");
  const commit = git(sourceRepo, "rev-parse", "HEAD");
  await writeFile(path.join(repository, "private.txt"), "keep original checkout dirty");
  const originalStatus = git(repository, "status", "--porcelain");
  const originalHead = git(repository, "rev-parse", "HEAD");

  const scratchRoot = path.join(runtime, "local-window-builds");
  const neighbor = path.join(scratchRoot, "another-operation");
  await mkdir(neighbor, { recursive: true });
  await writeFile(path.join(neighbor, "sentinel"), "keep neighbor");
  await mkdir(path.join(tools, "src"), { recursive: true });
  const files = [
    { path: "package.json", body: JSON.stringify({ name: "window-fixture", version: "0.1.0", type: "module" }) },
    { path: "src/runtime-build.mjs", body: `
      import { execFileSync } from "node:child_process";
      import { createHash } from "node:crypto";
      import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
      import path from "node:path";
      export async function prepareRuntime({ sourceRoot, runtimeRoot, releaseId, publicationRevision, beforeManifest }) {
        const checkout = path.dirname(sourceRoot);
        const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
        const git = (...args) => execFileSync("git", args, {
          cwd: checkout, env: gitEnv, encoding: "utf8", windowsHide: true,
        }).trim();
        if (git("rev-parse", "--is-shallow-repository") !== "${remoteMain}") throw new Error("unexpected checkout type");
        if (await readFile(path.join(sourceRoot, "source.txt"), "utf8") !== "selected commit") throw new Error("unexpected source");
        await appendFile(path.join(runtimeRoot, "builder-runs"), "build\\n");
        await mkdir(path.join(checkout, "build-output"));
        await writeFile(path.join(checkout, "build-output", "object"), "ignored scratch bytes");
        if ("${builderMode}" === "failed") throw new Error("original build error");
        if ("${builderMode}" === "locked") git("worktree", "lock", "--reason", "fixture lock", checkout);
        const stagingRoot = path.join(runtimeRoot, "releases", releaseId);
        await mkdir(stagingRoot, { recursive: true });
        await beforeManifest({ stagingRoot });
        const manifestFiles = [];
        for (const file of ["package.json", "assets/local-window/launch-source.json"]) {
          if (file === "package.json") await writeFile(path.join(stagingRoot, file), await readFile(path.join(sourceRoot, file)));
          const bytes = await readFile(path.join(stagingRoot, file));
          manifestFiles.push({ path: file, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
        }
        if ("${builderMode}" === "invalid") manifestFiles[0].bytes += 1;
        await writeFile(path.join(stagingRoot, "runtime-manifest.json"), JSON.stringify({
          releaseId, publicationRevision, version: "1.2.3", files: manifestFiles,
        }));
      }
    ` },
  ];
  for (const { path: name, body } of files) await writeFile(path.join(tools, name), body);
  await writeFile(path.join(tools, "export-manifest.json"), JSON.stringify({ apiVersion: 1, files: files.map(file => file.path) }));
  await writeFile(path.join(runtime, "config.json"), JSON.stringify({
    projectRoot: repository,
    localWindow: { releaseToolsRoot: tools, releaseToolsSha256: sha(JSON.stringify(files.map(({ path: name, body }) => ({
      path: name, bytes: Buffer.byteLength(body), sha256: sha(body),
    })))) },
  }));
  const branch = { repository, ref: remoteMain ? "refs/remotes/origin/main" : "refs/heads/development", commit };
  return {
    runtime, repository, commit, scratchRoot,
    build: operationId => prepareLocalBranch(runtime, branch, operationId),
    worktrees: () => git(repository, "worktree", "list", "--porcelain"),
    async assertNeighbors() {
      assert.equal(git(repository, "rev-parse", "HEAD"), originalHead);
      assert.equal(git(repository, "status", "--porcelain"), originalStatus);
      assert.equal(await readFile(path.join(repository, "private.txt"), "utf8"), "keep original checkout dirty");
      assert.equal(await readFile(path.join(neighbor, "sentinel"), "utf8"), "keep neighbor");
    },
  };
}

for (const remoteMain of [false, true]) {
  test(`verified Local Window package removes its ${remoteMain ? "shallow origin/main checkout" : "detached worktree"} and is reusable`, async t => {
    const f = await fixture(t, { remoteMain });
    const before = f.worktrees();
    const result = await f.build("original");
    assert.equal(result.commit, f.commit);
    await assert.rejects(access(path.join(f.scratchRoot, "original")), { code: "ENOENT" });
    assert.equal(f.worktrees(), before);
    const release = path.join(f.runtime, "releases", result.releaseId);
    await verifyRuntimeManifest(release, result.releaseId);
    assert.deepEqual(await f.build("original"), result);
    assert.deepEqual(await f.build("replay"), result);
    await assert.rejects(access(path.join(f.scratchRoot, "replay")), { code: "ENOENT" });
    assert.equal(await readFile(path.join(f.runtime, "builder-runs"), "utf8"), "build\n");
    await f.assertNeighbors();
  });
}

test("an existing operation directory is not available for a new checkout", async t => {
  const f = await fixture(t);
  const before = f.worktrees();
  await assert.rejects(f.build("another-operation"), { code: "EEXIST" });
  assert.equal(f.worktrees(), before);
  await f.assertNeighbors();
});

test("a failed build leaves the original error and its checkout", async t => {
  const f = await fixture(t, { builderMode: "failed" });
  await assert.rejects(f.build("failed"), /original build error/u);
  assert.equal(await readFile(path.join(f.scratchRoot, "failed", "build-output", "object"), "utf8"), "ignored scratch bytes");
  await f.assertNeighbors();
});

test("a package that fails manifest verification does not trigger cleanup", async t => {
  const f = await fixture(t, { remoteMain: true, builderMode: "invalid" });
  await assert.rejects(f.build("invalid"), /manifest|size/iu);
  await access(path.join(f.scratchRoot, "invalid", ".git"));
  await f.assertNeighbors();
});

test("a refused Git removal returns a warning and leaves the verified package reusable", async t => {
  const f = await fixture(t, { builderMode: "locked" });
  const { sourceCleanupWarning, ...prepared } = await f.build("locked");
  assert.match(sourceCleanupWarning, /Could not remove the prepared source checkout:.*lock/iu);
  assert.deepEqual(await f.build("replay"), prepared);
  assert.equal(await readFile(path.join(f.runtime, "builder-runs"), "utf8"), "build\n");
  assert.match(f.worktrees(), /locked fixture lock/u);
  await access(path.join(f.scratchRoot, "locked", ".git"));
  await f.assertNeighbors();
});

for (const remoteMain of [false, true]) {
  test(`a replacement during ${remoteMain ? "origin/main" : "worktree"} cleanup is retained`, async t => {
    const f = await fixture(t, { remoteMain });
    const scratch = path.join(f.scratchRoot, "replaced");
    const movedOriginal = path.join(f.scratchRoot, "original-stashed-by-fixture");
    const originalLstat = fs.lstat;
    let checks = 0;
    const mocked = t.mock.method(fs, "lstat", async (entry, ...args) => {
      const identity = await originalLstat(entry, ...args);
      if (entry === scratch && ++checks === 2) {
        const registration = remoteMain ? null : await readFile(path.join(scratch, ".git"));
        await rename(scratch, movedOriginal);
        await mkdir(scratch);
        if (registration) await writeFile(path.join(scratch, ".git"), registration);
        await writeFile(path.join(scratch, "foreign.txt"), "keep replacement");
      }
      return identity;
    });
    syncBuiltinESMExports();
    t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });

    const { sourceCleanupWarning, ...prepared } = await f.build("replaced");
    assert.equal(checks, 2);
    const [disposal] = (await readdir(f.scratchRoot)).filter(name => name.startsWith(".retire-"));
    const replacement = path.join(f.scratchRoot, disposal ?? "", "replaced", "foreign.txt");
    assert.equal(await readFile(replacement, "utf8"), "keep replacement");
    assert.match(sourceCleanupWarning, /Build checkout no longer matches the created directory/u);
    assert.equal(await readFile(path.join(movedOriginal, "AgentHub", "source.txt"), "utf8"), "selected commit");
    assert.deepEqual(await f.build("replay"), prepared);
    await f.assertNeighbors();
  });
}
