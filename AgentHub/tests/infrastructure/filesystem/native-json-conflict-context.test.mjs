import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runTaskGitCommand } from "../../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { assertNativeMergeGraph } from "../../../src/infrastructure/filesystem/native-release-merge.mjs";

async function fixture(t, { file = "selection.json", scalar = "1", multiple = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "native-json-context-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (args, options = {}) => runTaskGitCommand(args, { ...options, cwd: root });
  const identified = args => git(["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", ...args]);
  await git(["init", "--initial-branch=main"]);
  await git(["config", "core.autocrlf", "false"]);
  const gap = Array.from({ length: 12 }, (_, index) => `  ,"stable${index}": ${index}\n`).join("");
  const body = side => `{\n  "a": ${scalar}\n`
    + (side ? `  ,"${side}": true\n` : "")
    + (multiple ? gap + (side ? `  ,"second${side}": false\n` : "") : "") + "}\n";
  const commit = async (message, text) => {
    await writeFile(path.join(root, file), text);
    await git(["add", "--", file]);
    await identified(["commit", "-m", message]);
    return git(["rev-parse", "HEAD"]);
  };
  const base = await commit("base", body(null));
  const before = await commit("left", body("left"));
  await git(["checkout", "--detach", base]);
  const result = await commit("right", body("right"));
  const automaticTree = String(await git(["merge-tree", "--write-tree", "--name-only", "-z", before, result],
    { acceptableExitCodes: [1], rawOutput: true })).split("\0")[0];
  const automatic = String(await git(["show", `${automaticTree}:${file}`], { rawOutput: true }));
  assert.equal(automatic.split(`<<<<<<< ${before}\n`).length - 1, multiple ? 2 : 1);
  const verify = async (text, { mode = "100644" } = {}) => {
    const blob = await git(["hash-object", "-w", "--stdin"], { input: text });
    await git(["read-tree", automaticTree]);
    await git(["update-index", "--add", "--cacheinfo", `${mode},${blob},${file}`]);
    const tree = await git(["write-tree"]);
    const head = await identified(["commit-tree", tree, "-p", before, "-p", result, "-m", "resolution"]);
    const tasks = [{ taskId: "selected", resultCommit: result }];
    return assertNativeMergeGraph({ git, baseCommit: before, tasks,
      merges: [{ ...tasks[0], commit: head, resolved: true }], head, tree,
      identity: { policy: "native-dev-merge-v1" } });
  };
  const refuses = async (text, options) => assert.rejects(verify(text, options),
    error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes(file));
  return { verify, refuses, automatic, before, result };
}

test("native graph accepts JSON whitespace changes with exact clean tokens around one conflict", async t => {
  const f = await fixture(t);
  const resolutions = await f.verify('{"a":1,"left":true,"right":true}');
  assert.equal(resolutions.length, 1);
  assert.deepEqual(resolutions[0].conflictPaths, ["selection.json"]);
  assert.match(resolutions[0].binding.diffSha256, /^[a-f0-9]{64}$/u);
});

test("JSON clean scalar cannot extend across the conflict boundary", async t => {
  const f = await fixture(t);
  for (const scalar of ["10", "1.0", "1e1", "1E+1", "-1", "2"]) {
    await f.refuses(`{"a":${scalar},"left":true,"right":true}`);
  }
});

test("JSON clean strings retain spaces and raw escape spelling", async t => {
  const f = await fixture(t, { scalar: '"a b"' });
  await f.verify('{"a":"a b","left":true,"right":true}');
  await f.refuses('{"a":"ab","left":true,"right":true}');
  await f.refuses('{"a":"a\\u0020b","left":true,"right":true}');
});

test("JSON lexer preserves complete literals and consumes only JSON whitespace", async t => {
  for (const scalar of ["true", "false", "null"]) {
    const f = await fixture(t, { scalar });
    await f.verify(`{\t"a"\r:\n${scalar},"left":true,"right":true}`);
    await f.refuses(`{"a":${scalar === "true" ? "false" : "true"},"left":true,"right":true}`);
    await f.refuses(`{\u00a0"a":${scalar},"left":true,"right":true}`);
    await f.refuses(`{"a":${scalar},"left":true,"right":true} trailing`);
  }
});

test("JSON whitespace proof refuses malformed targets, changed clean order and regular mode drift", async t => {
  const f = await fixture(t);
  await f.refuses('{"a":1,"left":true,"right":true,}');
  await f.refuses(Buffer.concat([
    Buffer.from('{"a":1,"left":"'), Buffer.from([0xff]), Buffer.from('","right":true}'),
  ]));
  await f.refuses('{"left":true,"a":1,"right":true}');
  await f.refuses('{"a":1,"left":true,"right":true}', { mode: "100755" });
});

test("non-JSON and multiple-conflict files retain the existing line-context proof", async t => {
  const text = await fixture(t, { file: "selection.txt" });
  await text.refuses('{"a":1,"left":true,"right":true}');
  const multi = await fixture(t, { multiple: true });
  const stable = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`stable${index}`, index]));
  await multi.refuses(JSON.stringify({ a: 1, left: true, right: true, ...stable,
    secondleft: false, secondright: false }));
});
