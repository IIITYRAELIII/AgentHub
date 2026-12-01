import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { installedNativeHistoryBaseline } from "../../../src/infrastructure/filesystem/local-source-baseline.mjs";

const run = promisify(execFile);
async function git(cwd, args) {
  const { stdout } = await run("git", args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function save(root, name, value) {
  const file = path.join(root, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, value);
}

test("a published source stays valid when only old runtime retirement changes during Test", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-published-source-retirement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = path.join(root, "source"), runtimeRoot = path.join(root, "runtime");
  await mkdir(repository);
  await git(repository, ["init", "-b", "main"]);
  await save(repository, "README.md", "exact published content");
  await git(repository, ["add", "README.md"]);
  await git(repository, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "publish"]);
  const publishedRevision = await git(repository, ["rev-parse", "HEAD"]);
  const release = { releaseId: "published", publicationRevision: publishedRevision };
  const manifest = "releases/published/runtime-manifest.json";
  await save(runtimeRoot, manifest, JSON.stringify(release));
  const binding = releaseId => ({ releaseId, manifestSha256: "a".repeat(64),
    root: { dev: "1", ino: "2", birthFileTime: "3" } });
  const pointer = { current: "published", previous: "rollback", updatedAt: "2026-11-28T00:00:00Z",
    runtimeRetention: { version: 1, current: binding("published"), previous: binding("rollback"),
      retired: [{ ...binding("old"), retiredAt: "2026-11-27T00:00:00Z", phase: "pruning" }] } };
  const check = async change => {
    await save(runtimeRoot, "current.json", JSON.stringify(pointer));
    await save(runtimeRoot, manifest, JSON.stringify(release));
    return installedNativeHistoryBaseline({ runtimeRoot, publishedRevision,
      sourceGit: () => assert.fail("published Test must not open a retained source checkout"),
      git: async args => {
        const result = await git(repository, args);
        await change();
        return result;
      },
    });
  };
  const writePointer = value => save(runtimeRoot, "current.json", JSON.stringify(value));
  assert.equal(await check(() => writePointer({ ...pointer,
    runtimeRetention: { ...pointer.runtimeRetention, retired: [] } })), null);
  await assert.rejects(check(() => writePointer({ ...pointer, previous: "other-rollback",
    runtimeRetention: { ...pointer.runtimeRetention, previous: binding("other-rollback"), retired: [] } })),
  /installed release changed/u);
  await assert.rejects(check(() => writePointer({ ...pointer,
    runtimeRetention: { ...pointer.runtimeRetention, current: { ...binding("published"), manifestSha256: "b".repeat(64) },
      retired: [] } })), /installed release changed/u);
  await assert.rejects(check(() => writePointer({ ...pointer,
    runtimeRetention: { ...pointer.runtimeRetention, retired: [{ ...binding("published"), retiredAt: "2026-11-27T00:00:00Z" }] } })),
  /installed release changed/u);
  await assert.rejects(check(async () => {
    await writePointer({ ...pointer, runtimeRetention: { ...pointer.runtimeRetention, retired: [] } });
    await save(runtimeRoot, manifest, JSON.stringify({ ...release, files: [] }));
  }), /installed manifest changed/u);
});
