import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  composeDevTrees, devCommit, devReleaseReverts, devReleaseTaskChanges, devTree, verifyDevIntegrationReceipt, verifyDevResult,
} from "../../../src/infrastructure/filesystem/task-dev-result.mjs";

async function bareRepository(t) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "hub-dev-tree-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const git = (args, { input, rawOutput = false, acceptableExitCodes = [] } = {}) => {
    let output;
    try { output = execFileSync("git", args, { cwd, input, windowsHide: true }); }
    catch (error) {
      if (!acceptableExitCodes.includes(error.status)) throw error;
      output = error.stdout;
    }
    return rawOutput ? output : output.toString("utf8").trim();
  };
  git(["init", "--bare"]);
  const tree = (...entries) => git(["mktree"], { input: entries.join("\n") + (entries.length ? "\n" : "") });
  const file = (name, content) => {
    const blob = git(["hash-object", "-w", "--stdin"], { input: content });
    return `100644 blob ${blob}\t${name}`;
  };
  return { cwd, git, tree, file };
}

test("Accept binds the latest Integrate receipt to its result and current dev ancestry", async t => {
  const { git, tree, file } = await bareRepository(t);
  const baseTree = tree();
  const taskTree = tree(file("result.txt", "tested bytes\n"));
  const base = await devCommit(git, baseTree, [], "main");
  const source = await devCommit(git, taskTree, [base], "Task result");
  const first = await devCommit(git, taskTree, [base, source], "First Integrate");
  const latest = await devCommit(git, taskTree, [first], "Later Integrate");
  const advanced = await devCommit(git, baseTree, [latest], "Later content removal");
  const otherDev = await devCommit(git, taskTree, [first], "Different integration history");
  const receipts = [
    { operationId: "first", resultCommit: source, devCommit: first },
    { operationId: "latest", resultCommit: source, devCommit: latest, alreadyIntegrated: true },
  ];
  const verify = (head, results = receipts) => verifyDevIntegrationReceipt(git, {
    head, results, resultCommit: source,
  });
  assert.deepEqual(await verify(advanced), { resultCommit: source, integrationOperationId: "latest" });
  const missing = { code: "TASK_DEV_RESULT_MISSING" };
  await assert.rejects(verify(advanced, []), missing);
  await assert.rejects(verify(advanced, [...receipts, { ...receipts[1], resultCommit: base }]), missing);
  await assert.rejects(verify(otherDev), missing);
  await assert.rejects(verify(advanced, [...receipts, { ...receipts[1], devCommit: base }]), missing);
});

test("a receipt that only observed dev cannot attribute a neighbor or hide an explicit revert", async t => {
  const { git, tree, file } = await bareRepository(t);
  const empty = tree();
  const sourceTree = tree(file("result", "effect\n"));
  const base = await devCommit(git, empty, [], "main");
  const resultCommit = await devCommit(git, sourceTree, [base], "Task result");
  const neighbor = await devCommit(git, sourceTree, [resultCommit], "Neighbor");
  const reverted = await devCommit(git, empty, [neighbor], `Undo Task\n\nThis reverts commit ${resultCommit}.`);
  const head = await devCommit(git, empty, [reverted], `Undo neighbor\n\nThis reverts commit ${neighbor}.`);
  git(["update-ref", "refs/heads/task", resultCommit]);
  const reverts = await devReleaseReverts(git, head);
  const changes = await devReleaseTaskChanges(git, {
    branch: "task", resultCommit, reverts, results: [
      { resultCommit, devCommit: neighbor, alreadyIntegrated: true },
      { resultCommit, devCommit: head, alreadyIntegrated: true },
    ],
  });
  assert.deepEqual(changes.newCommits, []);
  assert.deepEqual(changes.devReverts, [{ commit: reverted, subject: "Undo Task", target: resultCommit }]);
});

test("signature display does not change exact Git commits in a release decision", async t => {
  const { cwd, git, tree, file } = await bareRepository(t);
  const bundled = path.resolve(git(["--exec-path"]), "../../../usr/bin/ssh-keygen.exe");
  const signer = process.platform === "win32" && existsSync(bundled) ? bundled : "ssh-keygen";
  const key = path.join(cwd, "fixture-key");
  const generated = spawnSync(signer, ["-q", "-t", "ed25519", "-N", "", "-f", key], { cwd, encoding: "utf8", windowsHide: true });
  if (generated.error?.code === "ENOENT") return t.skip("Git SSH signature fixture requires ssh-keygen");
  assert.ifError(generated.error);
  assert.equal(generated.status, 0, generated.stderr);
  const allowed = path.join(cwd, "allowed-signers");
  await writeFile(allowed, `fixture@example.invalid ${await readFile(`${key}.pub`, "utf8")}`);
  git(["config", "gpg.format", "ssh"]);
  git(["config", "gpg.ssh.program", signer]);
  git(["config", "gpg.ssh.allowedSignersFile", allowed]);
  git(["config", "user.signingKey", key]);

  const empty = tree();
  const sourceTree = tree(file("result", "effect\n"));
  const base = await devCommit(git, empty, [], "main");
  const resultCommit = await devCommit(git, sourceTree, [base], "Task result");
  const signed = (treeId, subject) => git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit-tree", "-S", treeId, "-p", resultCommit, "-m", subject]);
  const newer = signed(sourceTree, "Later Task commit");
  const reverted = signed(empty, `Undo result\n\nThis reverts commit ${resultCommit}.`);
  git(["update-ref", "refs/heads/task", newer]);
  const changes = async () => devReleaseTaskChanges(git, {
    branch: "task", resultCommit, results: [{ resultCommit, devCommit: resultCommit }],
    reverts: await devReleaseReverts(git, reverted),
  });
  git(["config", "log.showSignature", "false"]);
  const expected = await changes();
  assert.deepEqual(expected.newCommits, [{ commit: newer, subject: "Later Task commit" }]);
  assert.deepEqual(expected.devReverts, [{ commit: reverted, subject: "Undo result", target: resultCommit }]);
  git(["config", "log.showSignature", "true"]);
  assert.notEqual(git(["log", "-1", "--format=%H", reverted]), reverted);
  assert.deepEqual(await changes(), expected);
});

for (const emptied of [false, true]) {
  const change = emptied ? "emptied by the last Integrate" : "added empty by the first Integrate";
  test(`repeated Integrates retain a subtree ${change} and allow a disjoint sibling`, async t => {
    const { git, tree, file } = await bareRepository(t);
    const firstFile = file("first.txt", "first\n");
    const secondFile = file("second.txt", "second\n");
    const sibling = file("sibling.txt", "later\n");
    const empty = `040000 tree ${tree()}\tbare`;
    const lastFile = file("last.txt", "removed in the second Integrate\n");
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

for (const multipleEdits of [false, true]) {
  const gap = multipleEdits ? "several intervening commits" : "one intervening commit";
  test(`Release content verification follows the same text through ${gap}`, async t => {
    const { git, tree, file } = await bareRepository(t);
    const lines = (name, count) => Array.from({ length: count }, (_, index) => `${name} ${index + 1}`);
    const block = (name, middle) => [...lines(`${name} top`, 3), middle, ...lines(`${name} bottom`, 3)];
    const separator = multipleEdits ? ["shared separator", "original slot end"] : lines("separator", 12);
    const tail = multipleEdits ? ["shared separator", ...lines("tail", 3)] : [];
    const accepted = "line added by first Integrate";
    const previous = "original destination line";
    const originalCopy = block("context", accepted);
    const original = [...originalCopy, ...separator, ...block("destination", previous), ...tail];
    const firstText = [...originalCopy, ...separator, ...block("destination", accepted), ...tail];
    const shared = body => file("shared.txt", body.join("\n") + "\n");
    const extra = file("second.txt", "second independent effect\n");

    const base = await devCommit(git, tree(shared(original)), [], "main");
    const firstSource = await devCommit(git, tree(shared(firstText)), [base], "first source");
    const firstTree = await composeDevTrees(git, { base, head: base, incoming: firstSource });
    const first = await devCommit(git, firstTree, [base, firstSource], "first Integrate");
    const resultCommit = await devCommit(git, tree(shared(firstText), extra), [firstSource], "second source");
    async function verifyAfterInterveningChanges(edits, lateText) {
      let foreign = first;
      for (const edit of edits) {
        foreign = await devCommit(git, tree(shared(edit)), [foreign], "intervening edit");
      }
      const secondTree = await composeDevTrees(git, { base: firstSource, head: foreign, incoming: resultCommit });
      assert.equal(secondTree, tree(shared(edits.at(-1)), extra));
      const second = await devCommit(git, secondTree, [foreign, resultCommit], "second Integrate");
      const lateTree = tree(shared(lateText), extra);
      const head = await devCommit(git, lateTree, [second], "later edit");
      git(["merge-base", "--is-ancestor", resultCommit, head]);
      return verifyDevResult(git, { head, tree: lateTree, resultCommit, results: [
        { operationId: "first", resultCommit: firstSource, devBeforeCommit: base, devCommit: first },
        { operationId: "second", resultCommit, devBeforeCommit: foreign, devCommit: second },
      ] });
    }

    const preface = lines("intervening preface", multipleEdits ? 2 : 1);
    const shifted = preface.map((_, index) => [...preface.slice(0, index + 1), ...firstText]);
    const changedOtherCopy = [...preface, ...block("context", "later change to original copy"),
      ...separator, ...block("destination", accepted), ...tail];
    assert.equal((await verifyAfterInterveningChanges(shifted, changedOtherCopy)).resultCommit, resultCommit);
    const replacedContext = block("context", "previous occurrence retired");
    const edits = multipleEdits ? [
      [...replacedContext, ...separator, ...block("destination", accepted), ...tail],
      [...replacedContext, ...separator, ...originalCopy, ...tail],
      [...originalCopy, ...tail],
    ] : [[...separator, ...originalCopy]];
    const reverted = multipleEdits ? [...block("context", previous), ...tail] : [...separator, ...block("context", previous)];
    await assert.rejects(verifyAfterInterveningChanges(edits, reverted), { code: "TASK_DEV_RESULT_CONFLICT" });
  });
}
