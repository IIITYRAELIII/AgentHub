import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { taskGitIdentityHash } from "../../../src/domain/task-git-reference.mjs";
import { runTaskGitCommand, TaskGitWorkspaceService } from "../../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { TaskIntegrationGitService } from "../../../src/infrastructure/filesystem/task-integration-git.mjs";
import { TaskBoardStore } from "../../../src/infrastructure/persistence/task-board-store.mjs";
import { assertNativeMergedResults, assertNativePreparedComposition, mergeSelectedResults, nativeIntegrationRecordFile, NATIVE_RELEASE_POLICY, readRepeatedNativeTest, verifyMergeStep }
  from "../../../src/infrastructure/filesystem/native-release-merge.mjs";

const gitAt = (cwd, args, options = {}) => runTaskGitCommand(args, { ...options, cwd });
const readJson = async file => JSON.parse(await readFile(file, "utf8").catch(error => {
  if (error.code === "ENOENT") return "null";
  throw error;
}));
const writeJson = (file, value) => writeFile(file, JSON.stringify(value), "utf8");
async function commit(root, message) {
  await gitAt(root, ["add", "."]);
  await gitAt(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "-m", message]);
  return gitAt(root, ["rev-parse", "HEAD"]);
}
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "native-content-preservation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "source"); await mkdir(sourceRoot);
  await gitAt(sourceRoot, ["init", "--initial-branch=main"]);
  await writeFile(path.join(sourceRoot, "selection.txt"), "old selected\n");
  const base = await commit(sourceRoot, "main");
  const create = async (name, body, from = base) => {
    await gitAt(sourceRoot, ["checkout", "--detach", from]);
    await writeFile(path.join(sourceRoot, "selection.txt"), body);
    return commit(sourceRoot, name);
  };
  const compose = (baseCommit, tasks, options = {}, folder = "capture") => mergeSelectedResults({
    root: path.join(root, folder), sourceRoot, baseCommit, tasks,
    identity: { policy: NATIVE_RELEASE_POLICY, baseCommit, tasks },
    gitAt, readJson, writeJson, ...options,
  });
  return { root, sourceRoot, base, create, compose };
}

async function publishedReplayFixture(t) {
  const f = await fixture(t);
  await writeFile(path.join(f.sourceRoot, ".gitattributes"), "*.txt text eol=lf\n");
  const gap = label => Array.from({ length: 12 }, (_, i) => `${label} stable ${i}\n`).join("");
  const initialization = "owner = bindOwner();\nowner.ready();\nowner.listen();\n";
  const body = ({ published = false, moved = false, selected = false, mode = "legacy" } = {}) =>
    `header\n${moved ? initialization : ""}${gap("first")}middle\n`
      + `${published && !moved ? initialization : ""}${gap("second")}`
      + `guard ${selected ? "selected" : "baseline"}\n${gap("third")}mode ${mode}\n`;
  const main = await f.create("agreed pre-publication base", body());
  const published = await f.create("publication", body({ published: true, mode: "published" }), main);
  const selected = await f.create("selected guard", body({ published: true, selected: true, mode: "published" }), published);
  const moved = await f.create("later selected move and independent context",
    body({ published: true, moved: true, selected: true, mode: "current" }), selected);
  const tasks = [{ taskId: "guard", baseCommit: main, resultCommit: selected },
    { taskId: "move", baseCommit: main, resultCommit: moved }];
  return { ...f, main, published, selected, moved, tasks, initialization, body };
}

test("ordinary selected replay uses captured publication ancestry without duplicating moved context", async t => {
  const f = await publishedReplayFixture(t);
  const value = await f.compose(f.published, f.tasks);
  const identity = { policy: NATIVE_RELEASE_POLICY, baseCommit: f.published, tasks: f.tasks };
  const expected = f.body({ published: true, moved: true, selected: true, mode: "current" });
  assert.equal(await readFile(path.join(value.root, "selection.txt"), "utf8"), expected);
  assert.equal(expected.split(f.initialization).length - 1, 1);
  assert.ok(expected.includes("guard selected\n"));
  await assertNativeMergedResults({ git: (args, options) => gitAt(value.root, args, options),
    baseCommit: f.published, tasks: f.tasks, merges: value.merges, head: value.head, tree: value.tree, identity });
  assert.equal((await f.compose(f.published, f.tasks)).head, value.head);
  const stateFile = path.join(f.root, "capture", "merge.json");
  const state = await readFile(stateFile);
  await assert.rejects(f.compose(f.published, f.tasks, { identity: { ...identity, foreign: true } }),
    { code: "RELEASE_NATIVE_CHECKOUT_CHANGED" });
  assert.deepEqual(await readFile(stateFile), state);
  await writeFile(path.join(value.root, "selection.txt"), expected.replace("guard selected\n", "guard baseline\n"));
  await gitAt(value.root, ["add", "."]);
  await gitAt(value.root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "--amend", "--no-edit"]);
  const lostHead = await gitAt(value.root, ["rev-parse", "HEAD"]);
  const lostTree = await gitAt(value.root, ["rev-parse", "HEAD^{tree}"]);
  const lostMerges = value.merges.map(({ taskId, resultCommit, commit }, index) =>
    ({ taskId, resultCommit, commit: index === value.merges.length - 1 ? lostHead : commit }));
  await assert.rejects(assertNativeMergedResults({ git: (args, options) => gitAt(value.root, args, options),
    baseCommit: f.published, tasks: f.tasks, merges: lostMerges, head: lostHead, tree: lostTree, identity }),
    error => error.code === "RELEASE_SELECTED_CONTENT_MISSING"
    && error.missingPaths.includes("selection.txt"));
  assert.deepEqual(await readFile(stateFile), state);
});

test("ordinary selected replay refuses unbound publication ancestry", async t => {
  const f = await publishedReplayFixture(t);
  const identities = [
    { policy: NATIVE_RELEASE_POLICY, tasks: f.tasks },
    { policy: NATIVE_RELEASE_POLICY, baseCommit: f.main, tasks: f.tasks },
    { policy: NATIVE_RELEASE_POLICY, baseCommit: f.published, tasks: [{ ...f.tasks[0], taskId: "foreign" }, f.tasks[1]] },
  ];
  for (const [index, identity] of identities.entries()) {
    await assert.rejects(f.compose(f.published, f.tasks, { identity }, `unbound-${index}`),
      error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("selection.txt"));
  }
  assert.equal(await gitAt(f.sourceRoot, ["rev-parse", "HEAD"]), f.moved);
});

test("a contained result retains its selected delta after inherited content is retired", async t => {
  const { base, sourceRoot } = await fixture(t);
  const inherited = path.join(sourceRoot, "retired.test.txt");
  await writeFile(inherited, "published test\n");
  const published = await commit(sourceRoot, "published preparation base");
  const own = path.join(sourceRoot, "selected.txt");
  await writeFile(own, "exact selected delta\n");
  const resultCommit = await commit(sourceRoot, "selected result from an earlier Claim");
  await rm(inherited);
  const current = await commit(sourceRoot, "retire the inherited test");
  const tasks = [{ taskId: "selected", baseCommit: base, resultCommit }];
  const verify = async (head, contentReplayBase) => assertNativeMergedResults({
    git: (args, options) => gitAt(sourceRoot, args, options), baseCommit: head, tasks, head,
    tree: await gitAt(sourceRoot, ["rev-parse", head + "^{tree}"]),
    merges: [{ taskId: "selected", resultCommit, commit: head, contained: true }],
    identity: { policy: NATIVE_RELEASE_POLICY, commonGitAppend: { contentReplayBase } },
  });
  await assert.rejects(verify(current), error =>
    error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("retired.test.txt"));
  await verify(current, published);
  await rm(own);
  const lost = await commit(sourceRoot, "drop the selected delta");
  await assert.rejects(verify(lost, published), error =>
    error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("selected.txt"));
});

test("a newer publication does not make an earlier release's content belong to a Task", async t => {
  const f = await publishedReplayFixture(t);
  await gitAt(f.sourceRoot, ["checkout", "--detach", f.published]);
  await writeFile(path.join(f.sourceRoot, "new-release.txt"), "another publication\n");
  const currentPublication = await commit(f.sourceRoot, "next publication on the release branch");
  const value = await f.compose(currentPublication, f.tasks);
  const expected = f.body({ published: true, moved: true, selected: true, mode: "current" });
  assert.equal(await readFile(path.join(value.root, "selection.txt"), "utf8"), expected);
  assert.match(await readFile(path.join(value.root, "new-release.txt"), "utf8"), /another publication/u);
  const identity = { policy: NATIVE_RELEASE_POLICY, baseCommit: currentPublication, tasks: f.tasks };
  await assertNativeMergedResults({ git: (args, options) => gitAt(value.root, args, options),
    baseCommit: currentPublication, tasks: f.tasks, merges: value.merges, head: value.head, tree: value.tree, identity });
  const lostGuardResult = await f.create("later Task drops the selected guard",
    expected.replace("guard selected\n", "guard baseline\n"), f.selected);
  const losingTasks = [f.tasks[0], { ...f.tasks[1], resultCommit: lostGuardResult }];
  await assert.rejects(f.compose(currentPublication, losingTasks, {}, "lost-guard"),
    error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("selection.txt"));
});

test("published Test replay validates metadata and retains exact automatic selected content", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.sourceRoot, "inherited.txt"), "header\n\nmiddle\n\nfooter\n");
  const main = await commit(f.sourceRoot, "agreed base");
  await writeFile(path.join(f.sourceRoot, "inherited.txt"), "header\n\nmiddle\npublished once\nfooter\n");
  const published = await commit(f.sourceRoot, "publication");
  await writeFile(path.join(f.sourceRoot, "inherited.txt"), "header\npublished once\nmiddle\n\nfooter\n");
  const dev = await commit(f.sourceRoot, "move inherited block in dev");
  await gitAt(f.sourceRoot, ["checkout", "--detach", published]);
  await writeFile(path.join(f.sourceRoot, "own.txt"), "exact own delta\n");
  const result = await commit(f.sourceRoot, "own correction");
  const tasks = [{ taskId: "selected", baseCommit: main, resultCommit: result }];
  const metadata = { generation: "original", repositoryRoot: f.sourceRoot,
    recordHash: taskGitIdentityHash({ root: f.sourceRoot, revision: published }), commit: published,
    tree: await gitAt(f.sourceRoot, ["rev-parse", `${published}^{tree}`]) };
  const identity = { policy: "native-dev-merge-v1", taskId: "selected", resultCommit: result, before: dev, mainCommit: main,
    nativeHistoryAuthority: { baseline: null, adoptions: [], publishedMetadata: metadata } };
  const value = await f.compose(dev, tasks, { identity });
  const verify = input => assertNativePreparedComposition({ git: (args, options) => gitAt(value.root, args, options),
    baseCommit: dev, tasks, merges: value.merges, head: value.head, tree: value.tree, identity: input,
    historyAuthority: { bases: [dev], metadataBases: [published] } });
  await verify(identity);
  for (const changed of [
    { ...identity, taskId: "foreign" }, { ...identity, resultCommit: published }, { ...identity, before: main },
    { ...identity, nativeHistoryAuthority: { ...identity.nativeHistoryAuthority,
      publishedMetadata: { ...metadata, tree: await gitAt(f.sourceRoot, ["rev-parse", `${main}^{tree}`]) } } },
    { ...identity, nativeHistoryAuthority: { ...identity.nativeHistoryAuthority,
      sourcePublication: { revision: main } } },
  ]) await assert.rejects(verify(changed), { code: "RELEASE_NATIVE_CHECKOUT_CHANGED" });
  // This complete automatic tree also proves preservation without publication
  // replay credit; removing that optional credit does not imply lost content.
  const automaticTree = (await gitAt(value.root, ["merge-tree", "--write-tree", dev, result])).split(/\r?\n/u)[0];
  assert.equal(automaticTree, value.tree);
  for (const changed of [{ ...identity, nativeHistoryAuthority: { baseline: null, adoptions: [] } },
    { ...identity, policy: NATIVE_RELEASE_POLICY }]) {
    await verify(changed);
  }
  assert.equal(await gitAt(value.root, ["show", "HEAD:own.txt"]), "exact own delta");
  assert.equal(await gitAt(value.root, ["show", "HEAD:inherited.txt"]), "header\npublished once\nmiddle\n\nfooter");
  await gitAt(f.sourceRoot, ["checkout", "--detach", result]);
  await rm(path.join(f.sourceRoot, "own.txt"));
  const regressed = await commit(f.sourceRoot, "lost own correction");
  await assert.rejects(f.compose(regressed, tasks, { identity: { ...identity, before: regressed } }, "lost-own"),
    error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("own.txt"));
  assert.equal(await gitAt(f.sourceRoot, ["rev-parse", "main"]), dev);
});

test("a repeated published Test retains its full own delta when the common parent is an earlier own result", async t => {
  const f = await fixture(t), main = f.base;
  await writeFile(path.join(f.sourceRoot, "inherited.txt"), "published artifact\n");
  const published = await commit(f.sourceRoot, "publication after the agreed Task base");
  await writeFile(path.join(f.sourceRoot, "own.txt"), "first own result\n");
  const first = await commit(f.sourceRoot, "first Task result already integrated into dev");
  await rm(path.join(f.sourceRoot, "inherited.txt"));
  await writeFile(path.join(f.sourceRoot, "other.txt"), "independent dev context\n");
  const dev = await commit(f.sourceRoot, "retire inherited publication artifact in dev");
  await gitAt(f.sourceRoot, ["checkout", "--detach", first]);
  await writeFile(path.join(f.sourceRoot, "correction.txt"), "second own correction\n");
  const result = await commit(f.sourceRoot, "later correction in the same Task");
  const tasks = [{ taskId: "selected", baseCommit: main, resultCommit: result }];
  const publication = { generation: "sealed-publication", repositoryRoot: f.sourceRoot,
    recordHash: taskGitIdentityHash({ root: f.sourceRoot, revision: published }), commit: published,
    tree: await gitAt(f.sourceRoot, ["rev-parse", `${published}^{tree}`]) };
  const identity = { policy: "native-dev-merge-v1", taskId: "selected", resultCommit: result, before: dev, mainCommit: main,
    nativeHistoryAuthority: { baseline: null, adoptions: [], publishedMetadata: publication } };
  assert.equal(await gitAt(f.sourceRoot, ["merge-base", "--all", dev, result]), first);
  const value = await f.compose(dev, tasks, { identity }, "repeated-Test");
  await assert.rejects(gitAt(value.root, ["cat-file", "-e", "HEAD:inherited.txt"]));
  assert.equal(await gitAt(value.root, ["show", "HEAD:own.txt"]), "first own result");
  assert.equal(await gitAt(value.root, ["show", "HEAD:correction.txt"]), "second own correction");
  assert.equal(await gitAt(value.root, ["show", "HEAD:other.txt"]), "independent dev context");
  await gitAt(f.sourceRoot, ["checkout", "--detach", dev]);
  await rm(path.join(f.sourceRoot, "own.txt"));
  const lost = await commit(f.sourceRoot, "lose an earlier own Task addition");
  await assert.rejects(f.compose(lost, tasks, { identity: { ...identity, before: lost } }, "lost-prior-own"),
    error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("own.txt"));
  const unbound = { ...identity, nativeHistoryAuthority: { baseline: null, adoptions: [] } };
  await assert.rejects(f.compose(dev, tasks, { identity: unbound }, "missing-publication"),
    error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("inherited.txt"));
});

test("native replay uses the verified Claim after an older publication", async t => {
  const f = await fixture(t);
  const git = (args, options) => gitAt(f.sourceRoot, args, options);
  const published = f.base;
  const inherited = path.join(f.sourceRoot, "retired-inherited.txt");
  const own = path.join(f.sourceRoot, "earlier-own.txt");
  await writeFile(inherited, "from main after publication\n");
  const claim = await commit(f.sourceRoot, "verified main after publication");
  await writeFile(own, "first own result\n");
  const first = await commit(f.sourceRoot, "first own result shared by dev");
  await rm(inherited);
  const before = await commit(f.sourceRoot, "dev retires inherited file");
  const result = await f.create("new Task correction", "new selected\n", first);
  const task = { taskId: "selected", baseCommit: claim, resultCommit: result };
  const publication = { generation: "sealed-publication", repositoryRoot: f.sourceRoot,
    recordHash: taskGitIdentityHash({ root: f.sourceRoot, revision: published }), commit: published,
    tree: await git(["rev-parse", published + "^{tree}"]) };
  const identity = { policy: "native-dev-merge-v1", taskId: task.taskId, resultCommit: result,
    before, mainCommit: claim, nativeHistoryAuthority: { baseline: null, adoptions: [], publishedMetadata: publication } };
  assert.equal(await git(["merge-base", "--all", before, result]), first);
  const value = await f.compose(before, [task], { identity }, "older-publication");
  assert.equal(await gitAt(value.root, ["show", "HEAD:earlier-own.txt"]), "first own result");
  assert.equal(await gitAt(value.root, ["show", "HEAD:selection.txt"]), "new selected");
  await assert.rejects(gitAt(value.root, ["cat-file", "-e", "HEAD:retired-inherited.txt"]));

  const input = { git: (args, options) => gitAt(value.root, args, options), baseCommit: before,
    tasks: [task], merges: value.merges, head: value.head, tree: value.tree, identity };
  await assert.rejects(assertNativeMergedResults({ ...input, identity: { ...identity, mainCommit: published } }),
    { code: "RELEASE_NATIVE_CHECKOUT_CHANGED" });

  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid"];
  const foreign = await input.git([...author, "commit-tree", publication.tree, "-p", published, "-m", "Foreign Claim"]);
  const unrelated = await input.git([...author,
    "commit-tree", publication.tree, "-m", "Unrelated Claim history"]);
  for (const baseCommit of [foreign, unrelated]) {
    await assert.rejects(assertNativeMergedResults({ ...input, tasks: [{ ...task, baseCommit }],
      identity: { ...identity, mainCommit: baseCommit } }), { code: "RELEASE_NATIVE_CHECKOUT_CHANGED" });
  }

  await git(["checkout", "--detach", before]);
  await rm(own);
  const lost = await commit(f.sourceRoot, "dev loses the earlier own change");
  await assert.rejects(f.compose(lost, [task], { identity: { ...identity, before: lost } }, "lost-earlier-own"),
    error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("earlier-own.txt"));
});

test("native replay uses the sealed agreed main without resurrecting its deleted file", async t => {
  const f = await fixture(t);
  const inherited = path.join(f.sourceRoot, "retired-panel.txt");
  await writeFile(inherited, "panel inherited from agreed main\n");
  const agreed = await commit(f.sourceRoot, "agreed main after Claim");
  const result = await f.create("selected change", "new selected\n", agreed);
  await gitAt(f.sourceRoot, ["checkout", "--detach", agreed]);
  await rm(inherited);
  const before = await commit(f.sourceRoot, "dev retires the inherited panel");
  const tasks = [{ taskId: "selected", baseCommit: f.base, resultCommit: result }];
  const identity = { policy: "native-dev-merge-v1", taskId: "selected", resultCommit: result,
    before, mainCommit: agreed,
    nativeHistoryAuthority: { claimBase: f.base, agreedMainBase: agreed, baseline: null, adoptions: [] } };
  const merged = await f.compose(before, tasks, { identity });
  await assert.rejects(gitAt(merged.root, ["cat-file", "-e", "HEAD:retired-panel.txt"]));
  assert.equal(await gitAt(merged.root, ["show", "HEAD:selection.txt"]), "new selected");
  assert.equal((await f.compose(before, tasks, { identity })).head, merged.head);

  const input = { git: (args, opts) => gitAt(merged.root, args, opts), baseCommit: before,
    tasks, merges: merged.merges, head: merged.head, tree: merged.tree, identity };
  const { agreedMainBase, ...unbound } = identity.nativeHistoryAuthority;
  await assert.rejects(assertNativeMergedResults({ ...input, identity: { ...identity, nativeHistoryAuthority: unbound } }),
    error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("retired-panel.txt"));
  await assert.rejects(assertNativeMergedResults({ ...input, identity: { ...identity, mainCommit: f.base } }),
    { code: "RELEASE_NATIVE_CHECKOUT_CHANGED" });

  // An earlier result is now the common parent, but the next Integrate still
  // needs to check the full selected delta from agreed main.
  await gitAt(f.sourceRoot, ["fetch", "--no-tags", "--no-write-fetch-head", merged.root, merged.head]);
  const repeat = await f.compose(merged.head, tasks, { identity: { ...identity, before: merged.head } }, "repeated");
  assert.equal(repeat.head, merged.head);
  await writeFile(path.join(merged.root, "selection.txt"), "old selected\n");
  await gitAt(merged.root, ["add", "selection.txt"]);
  await gitAt(merged.root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid",
    "commit", "--amend", "--no-edit"]);
  const badHead = await gitAt(merged.root, ["rev-parse", "HEAD"]);
  const badTree = await gitAt(merged.root, ["rev-parse", "HEAD^{tree}"]);
  await assert.rejects(assertNativeMergedResults({ ...input, head: badHead, tree: badTree,
    merges: [{ taskId: "selected", resultCommit: result, commit: badHead }] }),
    error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("selection.txt"));
  await gitAt(f.sourceRoot, ["fetch", "--no-tags", "--no-write-fetch-head", merged.root, badHead]);
  await assert.rejects(f.compose(badHead, tasks, { identity: { ...identity, before: badHead } }, "lost-on-repeat"),
    error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("selection.txt"));
});

test("repeated Test uses agreed main and one exact previously integrated result as its common bases", async t => {
  const f = await fixture(t);
  const panel = path.join(f.sourceRoot, "retired-panel.txt");
  await writeFile(panel, "panel inherited from agreed main\n");
  const agreed = await commit(f.sourceRoot, "agreed main after Claim");
  const prior = await f.create("previous Task result", "prior selected\n");
  const git = (args, options) => gitAt(f.sourceRoot, args, options);
  const merge = target => git(["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid",
    "merge", "--no-ff", "--no-edit", target]);
  await git(["checkout", "--detach", agreed]);
  await merge(prior);
  const priorDev = await git(["rev-parse", "HEAD"]);
  const priorTree = await git(["rev-parse", "HEAD^{tree}"]);
  await rm(panel);
  const before = await commit(f.sourceRoot, "dev retires the inherited panel");
  await git(["checkout", "--detach", prior]);
  await merge(agreed);
  await writeFile(path.join(f.sourceRoot, "selection.txt"), "prior selected\nnew selected\n");
  const result = await commit(f.sourceRoot, "new Task result");
  assert.deepEqual(new Set((await git(["merge-base", "--all", before, result])).split("\n")), new Set([agreed, prior]));
  const dataDir = path.join(f.root, "data");
  await mkdir(dataDir);
  const store = new TaskBoardStore({ databaseFile: path.join(dataDir, "journal.sqlite") });
  try {
    const task = store.create({ text: "Repeat Test", bucket: "workspace", workspaceId: "workspace", taskPrefix: "HUB" });
    const operationId = "prior-native-Test";
    const snapshot = { taskId: task.id, repositoryRoot: f.sourceRoot, baseCommit: f.base, headCommit: result };
    const lookup = { git, dataDir, snapshot, dev: { headCommit: before }, agreedMainBase: agreed };
    assert.equal(await readRepeatedNativeTest(lookup), null);
    const journal = nativeIntegrationRecordFile(dataDir, task.id, f.sourceRoot, operationId);
    await mkdir(path.dirname(journal), { recursive: true });
    const priorJournal = { version: 1, kind: "native-task-integration-v1", phase: "prepared", operationId,
      snapshot: { ...snapshot, headCommit: prior }, before: agreed, mainCommit: agreed, target: priorDev, targetTree: priorTree };
    await writeJson(journal, priorJournal);
    assert.equal(await readRepeatedNativeTest(lookup), null, "Git and a prepared journal alone are not prior Test authority");
    store.beginLifecycleTransition(task.id, { operationId, kind: "workflow",
      targetWorkflowStatus: "testing", expectedRevision: task.revision });
    store.commitWorkflowTransition({ operationId,
      gitReferences: [{ projectRoot: f.sourceRoot, branch: task.taskNumber, resultCommit: prior }],
      evidence: { resultCommit: prior, devHeadCommit: priorDev, outcome: "integrated" } });
    const receipt = store.lifecycleOutcome(operationId);
    const repeatedTest = await readRepeatedNativeTest(lookup);
    assert.equal(repeatedTest.resultCommit, prior);
    assert.equal(repeatedTest.operationId, operationId);
    assert.deepEqual(await readRepeatedNativeTest({ ...lookup, expected: repeatedTest }), repeatedTest);
    await assert.rejects(readRepeatedNativeTest({ ...lookup, expected: { ...repeatedTest, before: f.base } }),
      { code: "RELEASE_NATIVE_CHECKOUT_CHANGED" });

    const tasks = [{ taskId: task.id, baseCommit: f.base, resultCommit: result }];
    const claimAuthority = { claimBase: f.base, agreedMainBase: agreed, baseline: null, adoptions: [] };
    const identity = { policy: "native-dev-merge-v1", taskId: task.id, resultCommit: result, before, mainCommit: agreed,
      nativeHistoryAuthority: { ...claimAuthority, repeatedTest } };
    const tested = await f.compose(before, tasks, { identity });
    assert.equal(await gitAt(tested.root, ["show", "HEAD:selection.txt"]), "prior selected\nnew selected");
    await assert.rejects(gitAt(tested.root, ["cat-file", "-e", "HEAD:retired-panel.txt"]));
    const args = { git: (argv, options) => gitAt(tested.root, argv, options), baseCommit: before,
      tasks, merges: tested.merges, head: tested.head, tree: tested.tree, identity };
    await assert.rejects(assertNativeMergedResults({ ...args, identity: { ...identity, nativeHistoryAuthority: claimAuthority } }),
      error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("retired-panel.txt"));
    await writeFile(path.join(tested.root, "selection.txt"), "prior selected\n");
    await gitAt(tested.root, ["add", "selection.txt"]);
    await gitAt(tested.root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "--amend", "--no-edit"]);
    const lost = await gitAt(tested.root, ["rev-parse", "HEAD"]);
    await assert.rejects(assertNativeMergedResults({ ...args, head: lost,
      tree: await gitAt(tested.root, ["rev-parse", "HEAD^{tree}"]),
      merges: [{ ...tested.merges[0], commit: lost }] }),
      error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("selection.txt"));
    assert.deepEqual(store.lifecycleOutcome(operationId), receipt);
    assert.deepEqual(await readJson(journal), priorJournal);
  } finally { store.close(); }
});

test("an ancestor result cannot silently lose its selected content", async t => {
  const f = await fixture(t);
  const result = await f.create("accepted result", "new head\n");
  const regressed = await f.create("later whole-file rollback", "old selected\n", result);
  assert.equal(await gitAt(f.sourceRoot, ["merge-base", "--is-ancestor", result, regressed]), "");
  await assert.rejects(f.compose(regressed, [{ taskId: "selected", baseCommit: f.base, resultCommit: result }]),
    error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("selection.txt"));
  assert.equal(await gitAt(f.sourceRoot, ["rev-parse", "HEAD"]), regressed);
  assert.equal(await gitAt(f.sourceRoot, ["show-ref", "--heads"]), `${f.base} refs/heads/main`);
});

test("canonical preparation refuses missing selected content before promotion and callback", async t => {
  const f = await fixture(t);
  const result = await f.create("accepted result", "new head\n");
  const regressed = await f.create("later rollback", "old selected\n", result);
  await gitAt(f.sourceRoot, ["branch", "-f", "main", regressed]);
  await gitAt(f.sourceRoot, ["checkout", "main"]);
  const origin = path.join(f.root, "origin.git");
  await gitAt(f.root, ["init", "--bare", "--initial-branch=main", origin]);
  await gitAt(f.sourceRoot, ["remote", "add", "origin", origin]);
  await gitAt(f.sourceRoot, ["push", "origin", "main"]);
  const service = new TaskIntegrationGitService({ dataDir: path.join(f.root, "release-data"),
    environment: { ...process.env, LOCALAPPDATA: path.join(f.root, "state"), XDG_STATE_HOME: path.join(f.root, "state") } });
  const task = { taskId: "selected", taskRevision: 1, baseCommit: f.base, resultCommit: result };
  let callbacks = 0;
  await assert.rejects(service.prepareCandidate({ projectRoot: f.sourceRoot, workspaceId: "fixture",
    planRevision: "missing-content", approvedBaseCommit: regressed, frozenTasks: [task],
    commitPrepared: async () => { callbacks++; } }), error => error.code === "RELEASE_PREPARATION_REJECTED"
      && error.cause.code === "RELEASE_SELECTED_CONTENT_MISSING"
      && error.selectedContentMissing.missingPaths.includes("selection.txt"));
  assert.equal(callbacks, 0);
  assert.equal(await service.frozenCandidate(f.sourceRoot, { allowAbsent: true }), null);
  assert.equal(await gitAt(f.sourceRoot, ["rev-parse", "HEAD"]), regressed);
  assert.equal(await gitAt(f.sourceRoot, ["status", "--porcelain=v1"]), "");
});

test("native Test combines independent Task bases without treating prior dev content as a deletion", async t => {
  const f = await fixture(t);
  const service = new TaskGitWorkspaceService({ dataDir: path.join(f.root, "task-data"),
    readPublication: async () => null });
  const firstId = "11111111-1111-4111-8111-111111111111";
  const secondId = "22222222-2222-4222-8222-222222222222";
  const first = await service.prepare({ taskId: firstId, projectRoot: f.sourceRoot });
  const second = await service.prepare({ taskId: secondId, projectRoot: f.sourceRoot });
  assert.equal(first.baseCommit, f.base);
  assert.equal(second.baseCommit, f.base);
  await writeFile(path.join(first.projectRoot, "first.txt"), "first independent result\n");
  await commit(first.projectRoot, "first Task result");
  await service.snapshotAndMerge({ taskId: firstId, projectRoot: first.projectRoot });
  await writeFile(path.join(second.projectRoot, "second.txt"), "second independent result\n");
  await commit(second.projectRoot, "second Task result");
  await assert.rejects(gitAt(second.projectRoot, ["cat-file", "-e", "HEAD:first.txt"]));
  await service.snapshotAndMerge({ taskId: secondId, projectRoot: second.projectRoot });
  assert.equal(await gitAt(f.sourceRoot, ["show", "dev:first.txt"]), "first independent result");
  assert.equal(await gitAt(f.sourceRoot, ["show", "dev:second.txt"]), "second independent result");
  assert.equal(await gitAt(f.sourceRoot, ["rev-parse", "main"]), f.base);
});

test("preserved selected code coexists with later unrelated changes", async t => {
  const f = await fixture(t);
  const result = await f.create("accepted result", "new head\n");
  await writeFile(path.join(f.sourceRoot, "later.txt"), "keep this\n");
  const later = await commit(f.sourceRoot, "unrelated later content");
  const tasks = [{ taskId: "selected", baseCommit: f.base, resultCommit: result }];
  const value = await f.compose(later, tasks);
  assert.equal(value.head, later);
  assert.equal(await gitAt(value.root, ["show", "HEAD:later.txt"]), "keep this");
  await assertNativePreparedComposition({ git: (args, options) => gitAt(value.root, args, options),
    baseCommit: later, tasks, merges: value.merges, head: value.head, tree: value.tree });
});

test("a later selected result may restore an earlier contained regression", async t => {
  const f = await fixture(t);
  const accepted = await f.create("accepted result", "new head\n");
  const regressed = await f.create("rollback", "old selected\n", accepted);
  const corrected = await f.create("own corrected result", "new head\n", regressed);
  const value = await f.compose(regressed, [
    { taskId: "original", baseCommit: f.base, resultCommit: accepted },
    { taskId: "correction", baseCommit: f.base, resultCommit: corrected },
  ]);
  assert.equal(await gitAt(value.root, ["show", "HEAD:selection.txt"]), "new head");
});

test("completed legacy journal is checked again rather than trusted", async t => {
  const f = await fixture(t);
  const result = await f.create("accepted result", "new head\n");
  const regressed = await f.create("rollback", "old selected\n", result);
  const tasks = [{ taskId: "selected", baseCommit: f.base, resultCommit: result }];
  await assert.rejects(f.compose(regressed, tasks), { code: "RELEASE_SELECTED_CONTENT_MISSING" });
  const state = await readJson(path.join(f.root, "capture", "merge.json"));
  assert.equal(state.next, 1); assert.equal(state.merges[0].contained, true);
  await assert.rejects(f.compose(regressed, tasks), { code: "RELEASE_SELECTED_CONTENT_MISSING" });
});

test("lost selected deletion is not mistaken for already integrated history", async t => {
  const f = await fixture(t);
  await rm(path.join(f.sourceRoot, "selection.txt"));
  const result = await commit(f.sourceRoot, "accepted deletion");
  const regressed = await f.create("accidental resurrection", "old selected\n", result);
  await assert.rejects(f.compose(regressed, [{ taskId: "selected", baseCommit: f.base, resultCommit: result }]),
    { code: "RELEASE_SELECTED_CONTENT_MISSING" });
});

test("lost selected mode is checked with content", async t => {
  const f = await fixture(t);
  await gitAt(f.sourceRoot, ["update-index", "--chmod=+x", "selection.txt"]);
  await gitAt(f.sourceRoot, ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "-m", "accepted mode"]);
  const result = await gitAt(f.sourceRoot, ["rev-parse", "HEAD"]);
  await gitAt(f.sourceRoot, ["update-index", "--chmod=-x", "selection.txt"]);
  await gitAt(f.sourceRoot, ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "-m", "rollback mode"]);
  const regressed = await gitAt(f.sourceRoot, ["rev-parse", "HEAD"]);
  await assert.rejects(f.compose(regressed, [{ taskId: "selected", baseCommit: f.base, resultCommit: result }]),
    { code: "RELEASE_SELECTED_CONTENT_MISSING" });
});

test("a real conflict does not hide lost clean lines elsewhere in its file", async t => {
  const f = await fixture(t);
  const original = "old\n" + "context\n".repeat(12) + "shared old\n";
  const selected = "accepted\n" + "context\n".repeat(12) + "shared accepted\n";
  await writeFile(path.join(f.sourceRoot, "selection.txt"), original);
  const taskBase = await commit(f.sourceRoot, "larger main");
  const result = await f.create("accepted separate changes", selected, taskBase);
  const regressed = await f.create("rollback clean line and alter shared area", "old\n" + "context\n".repeat(12) + "shared later\n", result);
  await assert.rejects(f.compose(regressed, [{ taskId: "selected", baseCommit: taskBase, resultCommit: result }]),
    error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("selection.txt"));
});

test("whole conflicted file replacement cannot discard clean merged changes", async t => {
  const f = await fixture(t);
  const middle = "context\n".repeat(12);
  const body = (header, shared, footer) => `${header}\n${middle}${shared}\n${middle}${footer}\n`;
  await writeFile(path.join(f.sourceRoot, "selection.txt"), body("header old", "shared old", "footer old"));
  const base = await commit(f.sourceRoot, "conflict main");
  const a = await f.create("A", body("header A", "shared A", "footer old"), base);
  const b = await f.create("B", body("header old", "shared B", "footer B"), base);
  const tasks = [{ taskId: "A", baseCommit: base, resultCommit: a }, { taskId: "B", baseCommit: base, resultCommit: b }];
  let capture;
  await assert.rejects(f.compose(base, tasks), error => {
    assert.equal(error.code, "RELEASE_NATIVE_MERGE_CONFLICT"); capture = error.conflictRoot; return true;
  });
  await writeFile(path.join(capture, "selection.txt"), body("header old", "shared B", "footer B"));
  await commit(capture, "incorrect whole-file side choice");
  await assert.rejects(f.compose(base, tasks), error => error.code === "RELEASE_SELECTED_CONTENT_MISSING"
    && error.missingPaths.includes("selection.txt"));
  await writeFile(path.join(capture, "selection.txt"), body("header A", "shared A+B", "footer B"));
  await gitAt(capture, ["add", "."]);
  await gitAt(capture, ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "--amend", "--no-edit"]);
  const correct = await f.compose(base, tasks);
  assert.equal(await gitAt(correct.root, ["show", "HEAD:selection.txt"]), body("header A", "shared A+B", "footer B").trim());
});

test("owned compatibility cleanup and completed prefix reopen need no review envelope", async t => {
  const f = await fixture(t);
  const original = "// top\n\n// middle\n\n// end\n";
  await writeFile(path.join(f.sourceRoot, "selection.txt"), original);
  const base = await commit(f.sourceRoot, "compat main");
  const a = await f.create("A", "// top\nfunction check() {}\n// middle\n\n// end\n", base);
  const b = await f.create("B", "// top\n\n// middle\nfunction check() {}\n// end\n", base);
  const tasks = [{ taskId: "A", baseCommit: base, resultCommit: a }, { taskId: "B", baseCommit: base, resultCommit: b }];
  const automatic = await f.compose(base, tasks);
  await writeFile(path.join(automatic.root, "selection.txt"), "// top\nfunction check() {}\n// middle\n\n// end\n");
  await gitAt(automatic.root, ["add", "."]);
  await gitAt(automatic.root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "--amend", "--no-edit"]);
  const target = await gitAt(automatic.root, ["rev-parse", "HEAD"]);
  const value = await f.compose(base, tasks);
  assert.equal(value.head, target);
  assert.equal((await f.compose(base, tasks)).head, target);
  await assertNativePreparedComposition({ git: (args, options) => gitAt(value.root, args, options),
    baseCommit: base, tasks, merges: value.merges, head: target, tree: value.tree });
  // Historical messages remain inert metadata, including an unavailable old
  // receipt. Reopen still verifies the exact Git binding and selected code.
  const stateFile = path.join(f.root, "capture", "merge.json");
  const state = await readJson(stateFile);
  state.merges[1].reviewedResolution = { ...state.merges[1].resolution,
    review: { requestId: "historical-unavailable", text: "not an approval capability" } };
  delete state.merges[1].resolution;
  await writeJson(stateFile, state);
  assert.equal((await f.compose(base, tasks)).head, target);
  const unchanged = await readFile(stateFile);
  await assert.rejects(f.compose(base, tasks, { deliveredHead: target, identity: { foreign: true } }),
    { code: "RELEASE_NATIVE_CHECKOUT_CHANGED" });
  assert.deepEqual(await readFile(stateFile), unchanged);
  const changed = structuredClone(state);
  changed.merges[1].reviewedResolution.binding.tree = base;
  await writeJson(stateFile, changed);
  await assert.rejects(f.compose(base, tasks), { code: "RELEASE_NATIVE_CHECKOUT_CHANGED" });
});

test("an owned amendment cannot discard unique selected code", async t => {
  const f = await fixture(t);
  const result = await f.create("A", "unique selected implementation\n");
  const tasks = [{ taskId: "A", baseCommit: f.base, resultCommit: result }];
  const value = await f.compose(f.base, tasks);
  await writeFile(path.join(value.root, "selection.txt"), "old selected\n");
  await gitAt(value.root, ["add", "."]);
  await gitAt(value.root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "commit", "--amend", "--no-edit"]);
  await assert.rejects(f.compose(f.base, tasks), { code: "RELEASE_SELECTED_CONTENT_MISSING" });
});

test("owned conflict compatibility rejects cross-region removal credit for a selected addition", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.sourceRoot, ".gitattributes"), "*.txt text eol=lf\n");
  const gap = name => Array.from({ length: 12 }, (_, i) => `${name} context ${i}\n`).join("");
  const body = (first, second, tail) => `${first}${gap("first")}${second}${gap("second")}${tail}\n`;
  await writeFile(path.join(f.sourceRoot, "selection.txt"), body("base clean\n", "implementation selected unique\n", "base shared"));
  const base = await commit(f.sourceRoot, "cross-region base");
  const a = await f.create("A", body("unique selected implementation\nbase clean\n", "implementation selected unique\n", "selected A"), base);
  const b = await f.create("B", body("base clean\n", "", "selected B"), base);
  const tasks = [{ taskId: "A", baseCommit: base, resultCommit: a }, { taskId: "B", baseCommit: base, resultCommit: b }];
  let repository;
  await assert.rejects(f.compose(base, tasks), error => {
    assert.equal(error.code, "RELEASE_NATIVE_MERGE_CONFLICT"); repository = error.conflictRoot; return true;
  });
  const automatic = await readFile(path.join(repository, "selection.txt"), "utf8");
  assert.ok(automatic.startsWith("unique selected implementation\nbase clean\n"));
  assert.ok(!automatic.includes("implementation selected unique\n"));
  assert.ok(automatic.indexOf("unique selected implementation") < automatic.indexOf("<<<<<<< HEAD"));
  const lost = body("base clean\n", "", "selected A+B");
  await writeFile(path.join(repository, "selection.txt"), lost);
  const target = await commit(repository, "incorrectly lose A using unrelated B removals");
  const stateFile = path.join(f.root, "capture", "merge.json");
  for (let attempt = 0; attempt < 2; attempt++) {
    const unchanged = await readFile(stateFile);
    await assert.rejects(f.compose(base, tasks), error => error.code === "RELEASE_SELECTED_CONTENT_MISSING"
      && error.missingPaths.includes("selection.txt"));
    assert.deepEqual(await readFile(stateFile), unchanged);
    assert.equal(await gitAt(repository, ["rev-parse", "HEAD"]), target);
    assert.equal(await readFile(path.join(repository, "selection.txt"), "utf8"), lost);
  }
});

for (const residue of [";", "return ;"]) test(`owned conflict compatibility rejects ${residue} residue after selected caller loss`, async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.sourceRoot, ".gitattributes"), "*.txt text eol=lf\n");
  const gap = name => Array.from({ length: 12 }, (_, i) => `${name} context ${i}\n`).join("");
  const body = (first, second, tail) => `${first}${gap("first")}${second}${gap("second")}${tail}\n`;
  const originalHolder = "function baseHolder() { uniqueCall(); return oldValue; }\n";
  const changedHolder = "function baseHolder() { ; return oldValue; }\n";
  const caller = residue === ";" ? "uniqueCall();" : "return uniqueCall();";
  await writeFile(path.join(f.sourceRoot, "selection.txt"), body(`${residue}\nbase clean\n`, originalHolder, "base shared"));
  const base = await commit(f.sourceRoot, "statement loss base");
  const a = await f.create("A", body(`${caller}\nbase clean\n`, originalHolder, "selected A"), base);
  const b = await f.create("B", body(`${residue}\nbase clean\n`, changedHolder, "selected B"), base);
  const tasks = [{ taskId: "A", baseCommit: base, resultCommit: a }, { taskId: "B", baseCommit: base, resultCommit: b }];
  let repository;
  await assert.rejects(f.compose(base, tasks), error => {
    assert.equal(error.code, "RELEASE_NATIVE_MERGE_CONFLICT"); repository = error.conflictRoot; return true;
  });
  const automatic = await readFile(path.join(repository, "selection.txt"), "utf8");
  assert.ok(automatic.startsWith(`${caller}\nbase clean\n`));
  assert.ok(!automatic.includes("baseHolder() { uniqueCall();"));
  assert.ok(automatic.indexOf("uniqueCall();") < automatic.indexOf("<<<<<<< HEAD"));
  const lost = body(`${residue}\nbase clean\n`, changedHolder, "selected A+B");
  assert.ok(!lost.includes("uniqueCall"));
  await writeFile(path.join(repository, "selection.txt"), lost);
  const target = await commit(repository, "incorrectly replace selected caller with punctuation");
  const stateFile = path.join(f.root, "capture", "merge.json");
  for (let attempt = 0; attempt < 2; attempt++) {
    const unchanged = await readFile(stateFile);
    await assert.rejects(f.compose(base, tasks), error => error.code === "RELEASE_SELECTED_CONTENT_MISSING"
      && error.missingPaths.includes("selection.txt"));
    assert.deepEqual(await readFile(stateFile), unchanged);
    assert.equal(await gitAt(repository, ["rev-parse", "HEAD"]), target);
    assert.equal(await readFile(path.join(repository, "selection.txt"), "utf8"), lost);
  }
});

test("owned conflict compatibility edits retain their selected-content evidence on reopen", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.sourceRoot, ".gitattributes"), "*.txt text eol=lf\n");
  const gap = Array.from({ length: 12 }, (_, i) => `stable context ${i}\n`).join("");
  const apiGap = Array.from({ length: 12 }, (_, i) => `API context ${i}\n`).join("");
  const body = (api, clean, shared) => `${api}\n${apiGap}${clean}\n${gap}${shared}\n`;
  await writeFile(path.join(f.sourceRoot, "selection.txt"), body("function provide(legacy) {}", "base clean", "base shared"));
  const base = await commit(f.sourceRoot, "compatibility base");
  const a = await f.create("A", body("function provide(legacy) {}", "uniqueCall(legacy)", "selected A"), base);
  const b = await f.create("B", body("function provide() {}", "base clean", "selected B"), base);
  const tasks = [{ taskId: "A", baseCommit: base, resultCommit: a }, { taskId: "B", baseCommit: base, resultCommit: b }];
  let repository;
  await assert.rejects(f.compose(base, tasks), error => {
    assert.equal(error.code, "RELEASE_NATIVE_MERGE_CONFLICT"); repository = error.conflictRoot; return true;
  });
  const automatic = await readFile(path.join(repository, "selection.txt"), "utf8");
  assert.ok(automatic.startsWith("function provide() {}\n"));
  assert.ok(automatic.indexOf("\nuniqueCall(legacy)\n") > 0);
  assert.ok(automatic.indexOf("uniqueCall(legacy)") < automatic.indexOf("<<<<<<< HEAD\n"));
  await writeFile(path.join(repository, "selection.txt"), body("function provide() {}", "uniqueCall()", "selected A+B"));
  const head = await commit(repository, "combine selected API with its compatibility correction");
  const value = await f.compose(base, tasks);
  assert.equal(value.head, head);
  assert.equal(await gitAt(repository, ["show", "HEAD:selection.txt"]), body("function provide() {}", "uniqueCall()", "selected A+B").trim());
  assert.ok(value.merges[1].resolution.conflictPaths.includes("selection.txt"));
  const stateFile = path.join(f.root, "capture", "merge.json"), saved = await readFile(stateFile);
  assert.equal((await f.compose(base, tasks)).head, head);
  assert.deepEqual(await readFile(stateFile), saved);
  const foreignPath = path.join(repository, "foreign.txt");
  await writeFile(foreignPath, "unowned work must survive\n");
  await assert.rejects(f.compose(base, tasks), { code: "RELEASE_NATIVE_CHECKOUT_CHANGED" });
  assert.equal(await readFile(foreignPath, "utf8"), "unowned work must survive\n");
  await rm(foreignPath);
  const input = { git: (args, options) => gitAt(repository, args, options), baseCommit: base, tasks,
    merges: value.merges, head, tree: value.tree, identity: { policy: NATIVE_RELEASE_POLICY, baseCommit: base, tasks } };
  await assertNativeMergedResults(input);
  const stale = structuredClone(value.merges); stale[1].resolution.binding.diffSha256 = "0".repeat(64);
  await assert.rejects(assertNativeMergedResults({ ...input, merges: stale }), { code: "RELEASE_NATIVE_CHECKOUT_CHANGED" });
  const foreign = structuredClone(value.merges); foreign[1].commit = a;
  await assert.rejects(assertNativeMergedResults({ ...input, merges: foreign }), { code: "RELEASE_NATIVE_CHECKOUT_CHANGED" });
  await assert.rejects(assertNativeMergedResults({ ...input, tasks: [tasks[0], { ...tasks[1], resultCommit: a }] }),
    /Prepared native result evidence changed/u);
  assert.deepEqual(await readFile(stateFile), saved);
});

test("owned CRLF conflict accepts the resolution and still refuses loss of clean context", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.sourceRoot, ".gitattributes"), "selection.txt -text\n");
  const gap = Array.from({ length: 12 }, (_, i) => `stable context ${i}\r\n`).join("");
  const body = (clean, shared) => `${clean}${gap}${shared}\r\n`;
  const retained = "unique selected implementation\r\n";
  await writeFile(path.join(f.sourceRoot, "selection.txt"), body("base clean\r\n", "base shared"));
  const base = await commit(f.sourceRoot, "CRLF base");
  const before = await f.create("left", body("base clean\r\n", "selected left"), base);
  const result = await f.create("right", body(retained, "selected right"), base);
  const tasks = [{ taskId: "selected", baseCommit: base, resultCommit: result }];
  let repository;
  await assert.rejects(f.compose(before, tasks), error => {
    assert.equal(error.code, "RELEASE_NATIVE_MERGE_CONFLICT");
    repository = error.conflictRoot;
    return true;
  });
  const mergeTree = await gitAt(repository, ["merge-tree", "--write-tree", "--name-only", "-z", before, result],
    { acceptableExitCodes: [1], rawOutput: true });
  const automaticTree = mergeTree.toString("utf8").split("\0")[0];
  const automatic = await gitAt(repository, ["show", `${automaticTree}:selection.txt`], { rawOutput: true });
  assert.ok(automatic.includes(Buffer.from(`<<<<<<< ${before}\r\n`)));
  assert.ok(automatic.includes(Buffer.from(`\r\n=======\r\n`)));
  assert.ok(automatic.includes(Buffer.from(`>>>>>>> ${result}\r\n`)));

  const selectedFile = path.join(repository, "selection.txt");
  await writeFile(selectedFile, body("", "selected left and right"));
  await commit(repository, "invalid resolution deletes clean context");
  await assert.rejects(f.compose(before, tasks), error =>
    error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("selection.txt"));

  const expected = Buffer.from(body(retained, "selected left and right"));
  await writeFile(selectedFile, expected);
  await gitAt(repository, ["add", "--", "selection.txt"]);
  await gitAt(repository, ["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid",
    "commit", "--amend", "-m", "preserve CRLF clean context"]);
  const head = await gitAt(repository, ["rev-parse", "HEAD"]);
  const value = await f.compose(before, tasks);
  assert.equal(value.head, head);
  assert.deepEqual(value.merges[0].resolution.conflictPaths, ["selection.txt"]);
  assert.deepEqual(await gitAt(repository, ["show", "HEAD:selection.txt"], { rawOutput: true }), expected);
  assert.equal((await f.compose(before, tasks)).head, head);
});

for (const loss of ["delete", "restore-parent", "replace-novel", "shared-delete"]) test(`owned conflict compatibility cannot ${loss} unique clean selected code`, async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.sourceRoot, ".gitattributes"), "*.txt text eol=lf\n");
  const gap = Array.from({ length: 12 }, (_, i) => `stable context ${i}\n`).join("");
  const body = (clean, shared) => `${clean}${gap}${shared}\n`;
  await writeFile(path.join(f.sourceRoot, "selection.txt"), body("base clean\n", "base shared"));
  const base = await commit(f.sourceRoot, "loss base");
  const a = await f.create("A", body("unique selected implementation\n", "selected A"), base);
  const b = await f.create("B", body(loss === "shared-delete" ? "unique selected implementation\n" : "base clean\n", "selected B"), base);
  const tasks = [{ taskId: "A", baseCommit: base, resultCommit: a }, { taskId: "B", baseCommit: base, resultCommit: b }];
  let repository;
  await assert.rejects(f.compose(base, tasks), error => {
    assert.equal(error.code, "RELEASE_NATIVE_MERGE_CONFLICT"); repository = error.conflictRoot; return true;
  });
  assert.match(await readFile(path.join(repository, "selection.txt"), "utf8"), /^unique selected implementation\n/u);
  const badClean = ["delete", "shared-delete"].includes(loss) ? "" : loss === "restore-parent" ? "base clean\n" : "novel unrelated compatibility code\n";
  await writeFile(path.join(repository, "selection.txt"), body(badClean, "selected A+B"));
  await commit(repository, "incorrect clean-context loss beside a real conflict resolution");
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(f.compose(base, tasks),
    error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("selection.txt"));
});

test("accepted conflict context proves only the duplicate removal at its retained location", async t => {
  const f = await fixture(t);
  const git = (args, options) => gitAt(f.sourceRoot, args, options);
  const gap = Array.from({ length: 12 }, (_, i) => "stable context " + i + "\n").join("");
  const duplicate = "bindTrace();\n";
  const body = ({ first = "", second = "", unique = "old line\n", conflict = "base conflict" } = {}) =>
    "begin setup\n" + first + "bind storage\nbind events\n" + second + "end setup\n"
    + unique + gap + conflict + "\n";
  const base = await f.create("common content", body());
  const oldLeft = await f.create("previous left", body({ second: duplicate, conflict: "left conflict" }), base);
  const before = await f.create("rebuild left", body({ second: duplicate, unique: "unique accepted line\n", conflict: "left conflict" }), oldLeft);
  const result = await f.create("selected right", body({ first: duplicate, conflict: "right conflict" }), base);
  const targetMerge = async (label, left, text) => {
    const snapshot = await f.create(label, text, base);
    const tree = await git(["rev-parse", snapshot + "^{tree}"]);
    const commit = await git(["-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid",
      "commit-tree", tree, "-p", left, "-p", result, "-m", label]);
    return { commit, tree };
  };
  const acceptedText = { first: duplicate, conflict: "combined conflict" };
  const historical = await targetMerge("previous accepted resolution", oldLeft, body(acceptedText));
  const currentText = { ...acceptedText, unique: "unique accepted line\n" };
  const valid = await targetMerge("resolved with one copy", before, body(currentText));
  const wrongPosition = await targetMerge("resolved with the other copy", before,
    body({ ...currentText, first: "", second: duplicate }));
  const missingUnique = await targetMerge("resolved without the unique line", before, body({ ...currentText, unique: "" }));
  const taskId = "selected";
  const proof = { taskId, resultCommit: result, manifestHash: "a".repeat(64), ...historical, parents: [oldLeft, result] };
  const readAcceptedResolution = async query => {
    assert.deepEqual(query, { taskId, resultCommit: result });
    return proof;
  };
  const acceptedResolutionGit = async (args, options) => {
    assert.ok(args[0] === "show" && args.at(-1) === proof.commit
      || args[0] === "--literal-pathspecs" && args.includes(proof.tree)
      || args[0] === "cat-file" && args[1] === "blob");
    return git(args, options);
  };
  const verify = (target, options) => verifyMergeStep(git, before, result, target.commit,
    { baseCommit: base, ownedResolution: true, taskId, ...options });
  const withReader = { readAcceptedResolution, acceptedResolutionGit };
  await assert.rejects(verify(valid), { code: "RELEASE_SELECTED_CONTENT_MISSING" });
  const selected = await verify(valid, withReader);
  assert.deepEqual(selected.binding.acceptedResolution, proof);
  const storedBinding = selected.binding;
  assert.deepEqual(await verify(valid, { ...withReader, ownedResolution: false, storedBinding }), selected);
  await assert.rejects(verify(valid, { ownedResolution: false, storedBinding }), { code: "RELEASE_SELECTED_CONTENT_MISSING" });
  await assert.rejects(verify(valid, { ownedResolution: false, storedBinding,
    readAcceptedResolution: async () => ({ ...proof, manifestHash: "b".repeat(64) }) }),
  { code: "RELEASE_NATIVE_CHECKOUT_CHANGED" });
  for (const target of [wrongPosition, missingUnique]) {
    await assert.rejects(verify(target, withReader),
      error => error.code === "RELEASE_SELECTED_CONTENT_MISSING" && error.missingPaths.includes("selection.txt"));
  }
});

test("an ordinary owned resolution may add a compatibility helper without a path approval", async t => {
  const f = await fixture(t);
  const a = await f.create("A", "selected A\n");
  const b = await f.create("B", "selected B\n");
  const tasks = [{ taskId: "A", baseCommit: f.base, resultCommit: a }, { taskId: "B", baseCommit: f.base, resultCommit: b }];
  let repository;
  await assert.rejects(f.compose(f.base, tasks), error => {
    assert.equal(error.code, "RELEASE_NATIVE_MERGE_CONFLICT"); repository = error.conflictRoot; return true;
  });
  await writeFile(path.join(repository, "selection.txt"), "selected A+B\n");
  await writeFile(path.join(repository, "compatibility.mjs"), "export const combined = true;\n");
  const head = await commit(repository, "ordinary owned compatibility resolution");
  const value = await f.compose(f.base, tasks);
  assert.equal(value.head, head);
  assert.equal((await f.compose(f.base, tasks)).head, head);
  assert.equal(await gitAt(repository, ["show", "HEAD:compatibility.mjs"]), "export const combined = true;");
  await assertNativePreparedComposition({ git: (args, options) => gitAt(repository, args, options),
    baseCommit: f.base, tasks, merges: value.merges, head, tree: value.tree });
});

test("actual automatic context needs no signed replay-obligation waiver", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.sourceRoot, "registry.txt"), "base\n");
  const taskBase = await commit(f.sourceRoot, "Task base");
  const dependency = await f.create("dependency", "dependency context\n", taskBase);
  await f.create("dev context", "old selected\n", dependency);
  await writeFile(path.join(f.sourceRoot, "registry.txt"), "dev\n");
  const dev = await commit(f.sourceRoot, "dev context restoration");
  await gitAt(f.sourceRoot, ["checkout", "--detach", dependency]);
  await writeFile(path.join(f.sourceRoot, "feature.txt"), "own feature\n");
  await writeFile(path.join(f.sourceRoot, "registry.txt"), "selected\n");
  const result = await commit(f.sourceRoot, "selected feature");
  const tasks = [{ taskId: "selected", baseCommit: taskBase, resultCommit: result }];
  let repository;
  await assert.rejects(f.compose(dev, tasks), error => {
    assert.equal(error.code, "RELEASE_NATIVE_MERGE_CONFLICT"); repository = error.conflictRoot; return true;
  });
  await writeFile(path.join(repository, "registry.txt"), "dev+selected\n");
  const head = await commit(repository, "ordinary registry union");
  const value = await f.compose(dev, tasks);
  assert.equal(value.head, head);
  assert.equal(await gitAt(repository, ["show", "HEAD:selection.txt"]), "old selected");
  assert.equal(await gitAt(repository, ["show", "HEAD:feature.txt"]), "own feature");
  await assertNativePreparedComposition({ git: (args, options) => gitAt(repository, args, options),
    baseCommit: dev, tasks, merges: value.merges, head, tree: value.tree });
  assert.equal((await f.compose(dev, tasks)).head, head);
});
