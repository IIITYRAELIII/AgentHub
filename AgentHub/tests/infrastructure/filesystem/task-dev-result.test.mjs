import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { composeDevTrees, devCommit, devTree, verifyDevResult } from "../../../src/infrastructure/filesystem/task-dev-result.mjs";

for (const emptied of [false, true]) {
  const change = emptied ? "emptied by the last Integrate" : "added empty by the first Integrate";
  test(`repeated Integrates retain a subtree ${change} and allow a disjoint sibling`, async t => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "hub-dev-tree-"));
    t.after(() => rm(cwd, { force: true, recursive: true }));
    const git = (args, { input, rawOutput = false } = {}) => {
      const output = execFileSync("git", args, { cwd, input, windowsHide: true });
      return rawOutput ? output : output.toString("utf8").trim();
    };
    git(["init", "--bare"]);
    const tree = (...entries) => git(["mktree"], { input: entries.join("\n") + (entries.length ? "\n" : "") });
    const blob = content => git(["hash-object", "-w", "--stdin"], { input: content });
    const firstFile = `100644 blob ${blob("first\n")}\tfirst.txt`;
    const secondFile = `100644 blob ${blob("second\n")}\tsecond.txt`;
    const sibling = `100644 blob ${blob("later\n")}\tsibling.txt`;
    const empty = `040000 tree ${tree()}\tbare`;
    const lastFile = `100644 blob ${blob("removed in the second Integrate\n")}\tlast.txt`;
    const firstSubtree = emptied ? `040000 tree ${tree(lastFile)}\tbare` : empty;
    const folder = (...entries) => `040000 tree ${tree(...entries)}\tfolder`;
    const base = await devCommit(git, tree(), [], "main");
    const firstSource = await devCommit(git, tree(folder(firstSubtree, firstFile)), [base], "first source");
    const firstTree = await composeDevTrees(git, { base, head: base, incoming: firstSource });
    const first = await devCommit(git, firstTree, [base, firstSource], "first Integrate");
    const resultCommit = await devCommit(git, tree(folder(empty, firstFile, secondFile)), [firstSource], "second source");
    const secondTree = await composeDevTrees(git, { base: firstSource, head: first, incoming: resultCommit });
    const second = await devCommit(git, secondTree, [first, resultCommit], "second Integrate");
    assert.equal(git(["ls-tree", first, "folder/bare"]), firstSubtree.replace("\tbare", "\tfolder/bare"));
    const results = [
      { operationId: "first", resultCommit: firstSource, devBeforeCommit: base, devCommit: first },
      { operationId: "second", resultCommit, devBeforeCommit: first, devCommit: second },
    ];
    assert.equal(git(["ls-tree", second, "folder/bare"]), empty.replace("\tbare", "\tfolder/bare"));

    const advanced = await devCommit(git, tree(folder(empty, firstFile, secondFile, sibling)), [second], "later sibling");
    const verify = async head => verifyDevResult(git, { head, tree: await devTree(git, head), resultCommit, results });
    assert.equal((await verify(advanced)).devCommit, advanced);

    const removed = await devCommit(git, tree(folder(firstFile, secondFile, sibling)), [advanced], "drop empty subtree");
    git(["merge-base", "--is-ancestor", resultCommit, removed]);
    await assert.rejects(verify(removed), { code: "TASK_DEV_RESULT_MISSING" });
  });
}
