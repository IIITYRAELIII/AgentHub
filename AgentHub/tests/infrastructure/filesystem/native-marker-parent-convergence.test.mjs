import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runTaskGitCommand } from "../../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { assertNativeMergedResults, NATIVE_RELEASE_POLICY }
  from "../../../src/infrastructure/filesystem/native-release-merge.mjs";

// Literal Git data, not inspected application source. Repeated read headers
// model a real criss-cross conflict without a supplied compatibility capability.
const rows = "      rows: readRows(),\n      generations: readGenerations(),\n    });\n";
const first = "  if (first) {\n    const proof = recovery;\n    const failed = read({\n" + rows
  + "    if (!proof || !failed) throw Error('first');\n  }\n";
const admission = "  const admission = selected;\n  if (admission) {\n    const boundary = read({\n" + rows
  + "    if (!boundary) throw Error('admission');\n  }\n";
const executor = "  const executor = update;\n  if (executor) {\n    const boundary = read({\n" + rows
  + "    if (!boundary) throw Error('executor');\n  }\n";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const bytes = (...parts) => Buffer.concat(parts.map(part => Buffer.isBuffer(part) ? part : Buffer.from(part)));
const top = Array.from({ length: 8 }, (_, index) => `topAnchor${index}();\n`).join("");
const bottom = Array.from({ length: 8 }, (_, index) => `bottomAnchor${index}();\n`).join("");

async function fixture(t, { choice = "right", leftPrefix = "start();\n", rightPrefix = "start();\n",
  leftSuffix = "finish();\n", rightSuffix = "finish();\n", leftMode,
  targetMode, selectedPayload = executor } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "native-marker-parent-"));
  t.after(async () => {
    assert.ok(path.basename(path.resolve(root)).startsWith("native-marker-parent-"));
    await rm(root, { recursive: true, force: true });
  });
  const git = (args, options = {}) => runTaskGitCommand(args, { ...options, cwd: root });
  await git(["init", "--initial-branch=main"]);
  await writeFile(path.join(root, ".gitattributes"), "selection.txt -text merge=text\n");
  async function commit(body, message, parents = [], mode = "100644") {
    await writeFile(path.join(root, "selection.txt"), body);
    await git(["add", "."]);
    const blob = await git(["hash-object", "-w", "--stdin"], { input: bytes(body) });
    await git(["update-index", "--cacheinfo", `${mode},${blob},selection.txt`]);
    const tree = await git(["write-tree"]);
    const commit = await git(["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid",
      "commit-tree", tree, ...parents.flatMap(parent => ["-p", parent])], { input: bytes(message + "\n") });
    return { commit, tree };
  }
  const baseline = await commit("start();\n" + top + bottom + "finish();\n", "publication");
  const a = await commit("start();\n" + top + first + bottom + "finish();\n", "first branch", [baseline.commit]);
  const b = await commit("start();\n" + top + admission + bottom + "finish();\n", "admission branch", [baseline.commit]);
  const leftBody = bytes(leftPrefix, top, first, admission, bottom, leftSuffix);
  const rightBody = bytes(rightPrefix, top, selectedPayload, first, admission, bottom, rightSuffix);
  const earlier = await commit(leftBody, "prior selected result", [a.commit, b.commit], leftMode);
  const incoming = await commit(rightBody, "new selected result", [b.commit, a.commit]);
  const before = await commit(leftBody, "earlier integration", [baseline.commit, earlier.commit], leftMode);
  const final = await commit(choice === "left" ? leftBody : rightBody, "resolved integration",
    [before.commit, incoming.commit], targetMode ?? (choice === "left" ? leftMode : undefined));
  const raw = await git(["merge-tree", "--write-tree", "--name-only", "-z", before.commit, incoming.commit],
    { rawOutput: true, acceptableExitCodes: [1] });
  const automaticTree = String(raw).split("\0")[0];
  const automaticBody = await git(["show", `${automaticTree}:selection.txt`], { rawOutput: true });
  if (!bytes(selectedPayload).includes(0)) {
    assert.ok(String(automaticBody).includes(`<<<<<<< ${before.commit}`), "fixture needs an actual text conflict");
  }
  const binding = { parents: [before.commit, incoming.commit], commit: final.commit, tree: final.tree, automaticTree,
    diffSha256: sha(await git(["diff", "--binary", "--full-index", "--no-renames", automaticTree, final.tree], { rawOutput: true })) };
  const tasks = [{ taskId: "earlier", baseCommit: baseline.commit, resultCommit: earlier.commit },
    { taskId: "incoming", baseCommit: baseline.commit, resultCommit: incoming.commit }];
  const input = { git, baseCommit: baseline.commit, tasks, head: final.commit, tree: final.tree,
    merges: [{ taskId: "earlier", resultCommit: earlier.commit, commit: before.commit },
      { taskId: "incoming", resultCommit: incoming.commit, commit: final.commit, resolved: true, resolution: { binding } }],
    identity: { policy: NATIVE_RELEASE_POLICY, baseCommit: baseline.commit, tasks } };
  return { input, git, automaticBody, final, before, incoming, leftBody, rightBody, binding, commit };
}

for (const choice of ["left", "right"]) test(`actual marker-only reconstruction may converge wholly to ${choice}`, async t => {
  const f = await fixture(t, { choice });
  const parent = choice === "left" ? f.before.commit : f.incoming.commit;
  assert.deepEqual(await f.git(["show", `${f.final.commit}:selection.txt`], { rawOutput: true }),
    await f.git(["show", `${parent}:selection.txt`], { rawOutput: true }));
  await assertNativeMergedResults(f.input);
});

for (const [label, options] of [
  ["earlier selected unique clean line", { leftPrefix: "start();\nuniqueEarlier();\n" }],
  ["incoming selected unique clean line", { choice: "left", rightSuffix: "uniqueIncoming();\nfinish();\n" }],
  ["one raw outside byte", { leftPrefix: "start(); \n" }],
  ["outside near match", { leftPrefix: "startX();\n" }],
  ["outside order", { leftPrefix: "second();\nstart();\n" }],
  ["outside duplicate", { leftPrefix: "start();\nstart();\n" }],
  ["outside selected deletion", { leftSuffix: "" }],
  ["regular mode change plus unique clean line", { leftMode: "100755", leftPrefix: "start();\nuniqueEarlier();\n" }],
]) test(`whole-parent equality cannot discard ${label}`, async t => {
  const f = await fixture(t, options);
  await assert.rejects(assertNativeMergedResults(f.input), { code: "RELEASE_SELECTED_CONTENT_MISSING" });
});

for (const [label, payload] of [
  ["invalid UTF-8", bytes(Buffer.from([0xff]), executor)],
  ["foreign marker", "<<<<<<< " + "a".repeat(40) + "\n" + executor],
  ["nested marker", "<<<<<<< nested\n" + executor + "=======\n>>>>>>> nested\n"],
  ["malformed separator", "========\n" + executor],
  ["orphan end", ">>>>>>> " + "b".repeat(40) + "\n" + executor],
]) test(`${label} cannot authorize losing automatic clean context`, async t => {
  const f = await fixture(t, { selectedPayload: payload, leftPrefix: "start();\nuniqueEarlier();\n" });
  await assert.rejects(assertNativeMergedResults(f.input), { code: "RELEASE_SELECTED_CONTENT_MISSING" });
});

test("binary NUL does not waive an independently changed regular mode", async t => {
  const f = await fixture(t, { selectedPayload: bytes("\0", executor), targetMode: "100755" });
  await assert.rejects(assertNativeMergedResults(f.input), { code: "RELEASE_SELECTED_CONTENT_MISSING" });
});

test("changed ordered Task, parent or resolution identity refuses before content credit", async t => {
  const f = await fixture(t);
  for (const mutate of [
    input => { input.tasks[1].resultCommit = f.before.commit; },
    input => { input.merges[1].resolution.binding.parents.reverse(); },
    input => { input.merges[1].resolution.binding.tree = f.before.tree; },
    input => { input.merges[1].resolution.binding.diffSha256 = "0".repeat(64); },
    input => { input.merges[1].taskId = "foreign"; },
    input => { input.baseCommit = f.incoming.commit; },
  ]) {
    const { git, ...values } = f.input, changed = { ...structuredClone(values), git };
    mutate(changed);
    await assert.rejects(assertNativeMergedResults(changed));
  }
});
