import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { ReleaseGitWorkspaceService } from "../../../src/infrastructure/filesystem/release-git-workspace.mjs";
import { preparationGitInvocation, withPreparationGitIsolation } from "../../../src/infrastructure/filesystem/preparation-git-isolation.mjs";
import { withTaskOperationTiming } from "../../../src/infrastructure/process/task-operation-timing.mjs";

const exec = promisify(execFile), sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-primary-queries-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) if (/^GIT_/iu.test(key)) delete environment[key];
  environment.GIT_CONFIG_NOSYSTEM = "1";
  environment.GIT_CONFIG_GLOBAL = path.join(root, ".git", "fixture-global");
  const git = async (args, { input = null, owned = false } = {}) => {
    const invocation = owned ? preparationGitInvocation(args, root) : { args, env: environment };
    const pending = exec("git", invocation.args, { cwd: root, env: invocation.env,
      encoding: "buffer", windowsHide: true });
    pending.child.stdin.end(input ?? "");
    return (await pending).stdout;
  };
  await git(["init", "--initial-branch=main"]);
  await writeFile(environment.GIT_CONFIG_GLOBAL, "");
  await git(["config", "core.autocrlf", "false"]);
  const save = async (file, body) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), body);
  };
  await save(".gitignore", "ignored/\ntracked-ignored.txt\n");
  for (const file of ["clean.txt", "staged.txt", "unstaged.txt", "deleted.txt", "before.txt", "mode.txt"])
    await save(file, `synthetic ${file}\n`.repeat(8));
  await save("tracked-ignored.txt", "already tracked\n");
  await git(["add", "-A"]); await git(["add", "-f", "tracked-ignored.txt"]);
  await git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "primary fixture"]);
  const isolation = path.join(root, ".git", "fixture-isolation");
  await mkdir(path.join(isolation, "empty-hooks"), { recursive: true });
  await writeFile(path.join(isolation, "empty-gitconfig"), "");
  const service = new ReleaseGitWorkspaceService({ dataDir: path.join(root, ".git", "data"),
    environment: { LOCALAPPDATA: path.join(root, ".git", "state") } });
  const snapshot = async () => withPreparationGitIsolation(isolation, async () => {
    const index = await readFile(path.join(root, ".git", "index")), events = [];
    const old = await Promise.all([
      git(["--no-optional-locks", "diff", "--name-only", "-z", "--"], { owned: true }),
      git(["--no-optional-locks", "diff", "--cached", "--name-only", "-z", "--"], { owned: true }),
      git(["--no-optional-locks", "ls-files", "--others", "--exclude-standard", "-z"], { owned: true }),
      git(["--no-optional-locks", "ls-files", "--stage", "-z"], { owned: true }),
    ]);
    const paths = [...new Set(old.slice(0, 3).flatMap(bytes => bytes.toString("utf8").trim().split("\0").filter(Boolean)))].sort();
    const files = [];
    for (const file of paths) {
      const bytes = await readFile(path.join(root, file)).catch(error => {
        if (["ENOENT", "EISDIR"].includes(error.code)) return null;
        throw error;
      });
      files.push({ path: file, sha256: bytes === null ? null : sha(bytes) });
    }
    const actual = await withTaskOperationTiming({ operationId: "primary-query", record: event => events.push(event) },
      () => service.assertPrimaryInvariant(root));
    assert.deepEqual(actual.dirtyPaths, paths);
    assert.equal(actual.dirtyFingerprint, sha(JSON.stringify(files)));
    assert.equal(actual.indexFingerprint, sha(old[3].toString("utf8").trim()));
    assert.deepEqual(await readFile(path.join(root, ".git", "index")), index);
    const summary = events.find(event => event.stage === "trace-summary");
    return { actual, groups: summary.stageAggregates.filter(group => group.stage === "release:git-command") };
  });
  return { root, git, save, snapshot, service, isolation };
}

test("primary snapshot preserves canonical diff policies, path bytes and complete index entries", async t => {
  const f = await fixture(t);
  await f.snapshot(); // Empty/default/unset observation.
  await f.save("staged.txt", "staged content\n");
  await f.save("copied.txt", "synthetic staged.txt\n".repeat(8));
  await f.save("unstaged.txt", "unstaged content\n");
  await unlink(path.join(f.root, "deleted.txt"));
  await rename(path.join(f.root, "before.txt"), path.join(f.root, " after.txt"));
  await f.save("  untracked.txt", "leading spaces\n");
  await f.save("H index-looking.txt", "untracked tag-looking name\n");
  await f.save("ignored/retained.txt", "ignored bytes\n");
  await writeFile(path.join(f.root, ".git", "info", "exclude"), "info-ignored.txt\n");
  await writeFile(path.join(f.root, ".git", "fixture-excludes"), "config-ignored.txt\n");
  await f.git(["config", "core.excludesFile", path.join(f.root, ".git", "fixture-excludes")]);
  await f.save("info-ignored.txt", "info excluded bytes\n");
  await f.save("config-ignored.txt", "config excluded bytes\n");
  await f.save("tracked-ignored.txt", "tracked bytes changed\n");
  await f.git(["add", "--", "staged.txt", "copied.txt", "before.txt", " after.txt"]);
  await f.git(["update-index", "--chmod=+x", "mode.txt"]);
  await f.git(["update-index", "--skip-worktree", "clean.txt"]);
  for (const [diff, status, limit] of [[null, null, null], ["true", "false", "1"],
    ["false", "true", "0"], ["copies", "false", "2"]]) {
    if (diff !== null) {
      await f.git(["config", "diff.renames", diff]);
      await f.git(["config", "status.renames", status]);
      await f.git(["config", "diff.renameLimit", limit]);
      await f.git(["config", "status.renameLimit", "1"]);
    }
    await f.snapshot();
    if (diff === "copies") assert.match((await f.git(["diff", "--cached", "--name-status"])).toString(), /C100\s+staged\.txt\s+copied\.txt/u);
  }
  const blob = (await f.git(["hash-object", "-w", "--stdin"], { input: "conflict\n" })).toString().trim();
  await f.git(["update-index", "-z", "--index-info"], { input: Buffer.from(
    `100644 ${blob} 1\tconflicted.txt\0` + `100644 ${blob} 2\tconflicted.txt\0`
    + `100644 ${blob} 3\tconflicted.txt\0` + `100644 ${blob} 0\tline\nbreak.txt\0`) });
  await f.save("conflicted.txt", "unmerged physical bytes\n");
  await f.snapshot(); // All conflict stages and a newline-bearing index path.
  const before = await f.snapshot();
  await f.save("staged.txt", "later worktree bytes\n");
  assert.notEqual((await f.snapshot()).actual.dirtyFingerprint, before.actual.dirtyFingerprint);
  await f.git(["config", "diff.renames", "not-a-rename-policy"]);
  // Promise.all keeps the owner's original first error. Join its other finite
  // reads before removing this fixture; do not turn an early error into a retry.
  const active = new Set();
  let idle;
  await assert.rejects(withTaskOperationTiming({ operationId: "primary-query-error", record: event => {
    if (event.stage !== "release:git-command") return;
    if (event.phase === "start") active.add(event.spanId);
    if (event.phase === "end") active.delete(event.spanId);
    if (!active.size) idle?.();
  } }, async () => {
    try { await withPreparationGitIsolation(f.isolation, () => f.service.assertPrimaryInvariant(f.root)); }
    catch (error) {
      if (active.size) await new Promise(resolve => { idle = resolve; });
      throw error;
    }
  }), /renames|boolean/iu);
});

test("one fresh primary snapshot performs two diff queries and one tagged ls-files query", async t => {
  const f = await fixture(t);
  const result = await f.snapshot();
  const count = command => result.groups.find(group => group.command === command)?.count ?? 0;
  console.log(JSON.stringify({ proof: "primary-snapshot-queries", commands: result.groups }));
  assert.equal(count("diff"), 2);
  assert.equal(count("ls-files"), 1);
});
