import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { assertNativeTaskHistories, nativeIntegrationRecordFile, readReviewedIntegrateMain } from "../../../src/infrastructure/filesystem/native-release-merge.mjs";
import { interstreamAuditContentHash } from "../../../src/domain/interstream-message.mjs";
import { readNativeUpstreamAdoptions } from "../../../src/infrastructure/filesystem/native-upstream-adoption.mjs";
import { taskRepositoryKey } from "../../../src/domain/task-git-reference.mjs";
import { assertInstalledLocalSourceBaseline } from "../../../src/infrastructure/filesystem/local-source-baseline.mjs";
import { LOCAL_SOURCE_BASELINE_PROVENANCE, localSourceSelectionHash } from "../../../src/domain/release-base-provenance.mjs";
import { TaskIntegrationGitService } from "../../../src/infrastructure/filesystem/task-integration-git.mjs";
import { TaskBoardStore } from "../../../src/infrastructure/persistence/task-board-store.mjs";
import { projectTaskSource } from "../../../src/infrastructure/filesystem/task-source-projection.mjs";

const exec = promisify(execFile);
async function fixture(t, directory = null) {
  const root = await mkdtemp(path.join(os.tmpdir(), "nq-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const git = async (args, options = {}) => {
    calls.push(args);
    const pending = exec("git", args, { cwd: root, encoding: "buffer", windowsHide: true });
    pending.child.stdin.end(options.input ?? "");
    const { stdout } = await pending;
    return options.rawOutput ? stdout : stdout.toString("utf8").trim();
  };
  await git(["init", "--initial-branch=main"]);
  const save = async (file, body) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), body);
  };
  const commit = async () => {
    await git(["add", "-A"]);
    await git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "query fixture"]);
    return git(["rev-parse", "HEAD"]);
  };
  await save(directory ? `${directory}/entry.json` : "CHANGELOG.md",
    directory === "CHANGELOG.md" ? "agreed notes\n" : JSON.stringify({ version: "2.0.0" }));
  await save("nested/package.json", JSON.stringify({ version: "2.0.0", name: "fixture" }));
  const base = await commit();
  await save("code.txt", "selected result\n");
  const result = await commit();
  return { root, calls, git, save, commit, base, result };
}

test("adoption namespace is read once per boundary and selected malformed refs never become cached absence", async t => {
  const f = await fixture(t), key = taskRepositoryKey(f.root);
  const tasks = Array.from({ length: 13 }, (_, i) => ({ taskId: `selected-${i}`, baseCommit: f.base, resultCommit: f.result }));
  const read = () => readNativeUpstreamAdoptions({ git: f.git, tasks, repositoryRoot: f.root, localMainCommit: f.base });
  const blob = await f.git(["hash-object", "-w", "--stdin"], { input: "{}\n" });
  await f.git(["update-ref", `refs/agent-hub/upstream-adoptions/unselected/${key}/${f.result}/${f.base}`, blob]);
  f.calls.length = 0;
  assert.deepEqual(await read(), []);
  assert.equal(f.calls.filter(args => args[0] === "for-each-ref").length, 1);
  const ref = `refs/agent-hub/upstream-adoptions/${tasks[0].taskId}/${key}/${f.result}/${f.base}/nested-invalid`;
  await f.git(["update-ref", ref, blob]);
  await assert.rejects(read(), /identity changed/u);
  await f.git(["update-ref", "-d", ref]);
  assert.deepEqual(await read(), []);
  tasks[0] = { ...tasks[0], resultCommit: f.base };
  const current = `refs/agent-hub/upstream-adoptions/${tasks[0].taskId}/${key}/${f.base}/${f.result}`;
  await f.git(["update-ref", current, blob]);
  await assert.rejects(read(), /identity changed/u);
});

test("history uses one metadata diff and retains equal-base object validation and fresh plan checks", async t => {
  const f = await fixture(t);
  const tasks = [{ taskId: "selected", baseCommit: f.base, resultCommit: f.result }];
  const check = () => assertNativeTaskHistories({ git: f.git, baseCommit: f.base, tasks });
  f.calls.length = 0;
  await check();
  assert.equal(f.calls.filter(args => args[0] === "diff").length, 1);
  assert.deepEqual(f.calls.filter(args => args[0] === "merge-base"), [["merge-base", "--is-ancestor", f.base, f.result]]);
  await f.save("nested/package.json", JSON.stringify({ version: "9.9.9" }));
  tasks[0] = { ...tasks[0], resultCommit: await f.commit() };
  await assert.rejects(check(), /package-version metadata/u);
  tasks[0] = { ...tasks[0], resultCommit: f.base };
  await check(); // Empty result still checks its commit object, never literal true.
  const missing = "a".repeat(40);
  await assert.rejects(assertNativeTaskHistories({ git: f.git, baseCommit: missing,
    tasks: [{ taskId: "missing", baseCommit: missing, resultCommit: missing }] }), /main-based result/u);
});

test("native preparation accepts merged Task commits without reading former handoff receipts", async t => {
  const f = await fixture(t);
  const tree = await f.git(["rev-parse", `${f.result}^{tree}`]);
  const commit = (name, ...parents) => f.git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit-tree", tree, ...parents.flatMap(parent => ["-p", parent]), "-m", name]);
  const published = await commit("published base", f.base);
  const devOnly = await commit("dev only", published);
  const foreign = await commit("unselected side", f.base);
  const survivor = await commit("survivor", published);
  const forward = await commit("returned source with published parent", f.result, published);
  const devMerge = await commit("returned source with dev parent", f.result, devOnly);
  const foreignMerge = await commit("returned source with foreign parent", f.result, foreign);
  const octopus = await commit("returned source with extra parent", f.result, published, foreign);
  const testDevCommit = await commit("retained source Test", devOnly, forward);
  const dataDir = path.join(f.root, ".git", "fixture-data");
  const databaseFile = path.join(dataDir, "journal.sqlite");
  new TaskBoardStore({ databaseFile }).close();
  const journal = new DatabaseSync(databaseFile);
  const tested = JSON.stringify({ task: { workflowStatus: "testing" },
    evidence: { resultCommit: forward, devHeadCommit: testDevCommit } });
  const returned = JSON.stringify({ evidence: { outcome: "returned_for_correction",
    acceptedResult: { resultCommit: forward } } });
  const put = journal.prepare(`INSERT INTO hub_task_lifecycle_outcomes
    (operation_id, task_id, kind, result_json, completed_at_ms) VALUES (?, 'source', 'workflow', ?, ?)`);
  put.run("test", tested, 1);
  put.run("return", returned, 2);
  journal.close();
  const hash = value => createHash("sha256").update(value).digest("hex");
  const retained = nativeIntegrationRecordFile(dataDir, "source", f.root, "test");
  await mkdir(path.dirname(retained), { recursive: true });
  const record = { version: 1, kind: "native-task-integration-v1", phase: "prepared", operationId: "test",
    target: testDevCommit, snapshot: { taskId: "source", headCommit: forward, repositoryRoot: f.root },
    nativeHistoryAuthority: { publishedMetadata: {
      commit: published, tree, repositoryRoot: f.root, generation: "original", recordHash: "d".repeat(64),
    } } };
  await writeFile(retained, JSON.stringify(record));
  const historyAuthority = { bases: [devOnly, foreign], metadataBases: [published],
    publishedHistoryBase: published, dataDir };
  const requestId = "returned-source-handoff";
  const origin = { workspaceId: "workspace", streamId: "stream", provider: "codex", sourceThreadId: "thread", requestId };
  const selection = async (resultCommit, priorCommit, { preserve = false, testOutcomeHash = hash(tested) } = {}) => {
    const sourceCommit = await commit("saved source", resultCommit);
    const absorptionCommit = await commit("survivor absorbs source", survivor, sourceCommit);
    const text = JSON.stringify({ version: 1, kind: "task-absorption-handoff-v1", workspaceId: origin.workspaceId,
      sourceTaskId: "source", sourceTaskRevision: 3, survivorTaskId: "survivor", baseCommit: f.base,
      ...(preserve ? { preservedSourceHead: await commit("later source", sourceCommit) } : {}),
      sourceCommit, sourceTree: tree, survivorParentCommit: survivor, absorptionCommit, saved: true, stopped: true });
    const priorResults = priorCommit ? [{ taskId: "source", projectRoot: f.root, resultCommit: priorCommit,
      testOperationId: "test", returnOperationId: "return", testRevision: 2, returnRevision: 3,
      testOutcomeHash, returnOutcomeHash: hash(returned) }] : undefined;
    const nativeAbsorptionInput = { requestId, text, origin, contentHash: interstreamAuditContentHash(text, { origin }),
      createdAtMs: 1, sourceTaskNumber: "HUB-source", sourceDescriptionSha256: "a".repeat(64), priorResults };
    return { taskId: "survivor", baseCommit: f.base, resultCommit: absorptionCommit, nativeAbsorptionInput };
  };
  const check = async (resultCommit, priorCommit = resultCommit, authority = historyAuthority,
    baseCommit = published, options) => assertNativeTaskHistories({ git: f.git, baseCommit,
    historyAuthority: authority, tasks: [await selection(resultCommit, priorCommit, options)] });
  await check(forward);
  await check(forward, forward, historyAuthority, f.base);
  const advanced = await commit("new publication", devOnly);
  const advancedAuthority = { ...historyAuthority, bases: [advanced], metadataBases: [advanced], publishedHistoryBase: advanced };
  await check(forward, forward, advancedAuthority, f.base);
  await check(forward, forward, historyAuthority, f.base, { preserve: true });
  await check(forward, forward, advancedAuthority, f.base, { preserve: true });
  await check(forward, forward, advancedAuthority, f.base, { testOutcomeHash: "0".repeat(64) });
  await writeFile(retained, JSON.stringify({ ...record, target: devOnly }));
  await check(forward, null);
  await writeFile(retained, JSON.stringify(record));
  for (const merged of [devMerge, foreignMerge, octopus]) {
    await check(merged);
  }

  const localAppData = path.join(f.root, ".git", "fixture-local");
  const remote = path.join(f.root, ".git", "fixture-origin.git");
  await f.git(["init", "--bare", "--initial-branch=main", remote]);
  await f.git(["remote", "add", "origin", remote]);
  await f.git(["checkout", "-B", "main", advanced]);
  await f.git(["push", "origin", "main"]);
  await f.save(".git/fixture-local/AgentHub/publication-state.json", JSON.stringify({
    generation: "advanced-publication", repositories: [{ root: f.root, revision: advanced }],
  }));
  const { nativeAbsorptionInput: absorptionInput, ...task } = await selection(forward, forward, { preserve: true });
  const descriptor = { kind: "native-task-integration-v1", taskId: task.taskId, operationId: "survivor-Test",
    expectedTaskRevision: 3, repositoryRoot: f.root, taskBaseCommit: f.base, taskCommit: task.resultCommit,
    devCommit: task.resultCommit, proofCommit: task.resultCommit, proofTree: tree, mainCommit: advanced,
    absorptionInput };
  const seal = proof => ({ ...proof, descriptorHash: hash(JSON.stringify(proof)) });
  const first = seal(descriptor);
  const secondSource = await commit("other saved source", advanced);
  const both = await commit("survivor absorbs other source", task.resultCommit, secondSource);
  const secondRequestId = "other-source-handoff";
  const secondOrigin = { ...origin, requestId: secondRequestId, streamId: "other-stream" };
  const secondText = JSON.stringify({ ...JSON.parse(absorptionInput.text), sourceTaskId: "other-source",
    sourceCommit: secondSource, preservedSourceHead: undefined,
    survivorParentCommit: task.resultCommit, absorptionCommit: both });
  const secondInput = { requestId: secondRequestId, text: secondText, origin: secondOrigin,
    contentHash: interstreamAuditContentHash(secondText, { origin: secondOrigin }),
    createdAtMs: 2, sourceTaskNumber: "HUB-other", sourceDescriptionSha256: "b".repeat(64) };
  const second = { ...descriptor, expectedTaskRevision: 5, operationId: "survivor-second-Test",
    taskCommit: both, devCommit: both, proofCommit: both, absorptionInput: secondInput };
  const service = new TaskIntegrationGitService({ dataDir, environment: { ...process.env, LOCALAPPDATA: localAppData } });
  const request = { planRevision: "fresh-absorption-closure", projectRoot: f.root, workspaceId: "workspace",
    approvedBaseCommit: advanced, frozenTasks: [{ ...task, taskRevision: 4, selectedCompositionRequired: true,
      selectedComposition: first }] };
  const combinedRequest = proof => ({ ...request, planRevision: "both-absorbed-sources",
    frozenTasks: [{ ...task, resultCommit: both, taskRevision: 6, selectedCompositionRequired: true,
      selectedComposition: seal(proof) }] });
  const journalBefore = await readFile(databaseFile);
  const captureBefore = await readFile(retained);
  const refsBefore = await f.git(["show-ref"]);
  const proof = await service.validateCandidate(request);
  assert.equal(proof.status, "validated");
  assert.equal(proof.baseCommit, advanced);
  assert.deepEqual(proof.mergedTaskIds, [task.taskId]);
  const ordinary = await service.validateCandidate({ ...request, planRevision: "task-with-two-merges",
    frozenTasks: [{ ...task, resultCommit: both, taskRevision: 6 }] });
  assert.equal(ordinary.status, "validated");
  assert.deepEqual(ordinary.mergedTaskIds, [task.taskId]);
  const combinedProof = await service.validateCandidate(combinedRequest({ ...second, absorptionHistory: first }));
  assert.equal(combinedProof.status, "validated");
  assert.deepEqual(combinedProof.mergedTaskIds, [task.taskId]);
  await assert.rejects(readFile(service.releaseRepositoriesRoot), { code: "ENOENT" });
  assert.deepEqual(await readFile(databaseFile), journalBefore);
  assert.deepEqual(await readFile(retained), captureBefore);
  assert.equal(await f.git(["show-ref"]), refsBefore);
  assert.equal(await f.git(["status", "--porcelain"]), "");
});

test("three selected results share only immutable metadata reads inside each fresh proof", async t => {
  const f = await fixture(t);
  await f.save("CHANGELOG.md", "published notes\n");
  await f.save("nested/package.json", JSON.stringify({ version: "3.0.0" }));
  const published = await f.commit();
  const tasks = [];
  for (let i = 0; i < 3; i++) {
    await f.git(["checkout", "--detach", published]);
    await f.save(`result-${i}.txt`, "selected\n");
    tasks.push({ taskId: `selected-${i}`, baseCommit: f.base, resultCommit: await f.commit() });
  }
  const authority = { bases: [published], metadataBases: [published], adoptions: [] };
  const check = () => assertNativeTaskHistories({ git: f.git, baseCommit: published, tasks, historyAuthority: authority });
  f.calls.length = 0;
  await check();
  assert.equal(f.calls.filter(args => args[0] === "cat-file" && args.includes("--batch")).length, 1);
  assert.equal(f.calls.filter(args => args.includes("ls-tree") && args.includes(published)).length, 1);
  assert.equal(f.calls.filter(args => args[0] === "merge-base" && args[2] === f.base && args[3] === published).length, 1);
  await f.save("nested/package.json", JSON.stringify({ version: "9.0.0" }));
  tasks[2] = { ...tasks[2], resultCommit: await f.commit() };
  f.calls.length = 0;
  await assert.rejects(check(), /selected-2 changes release-owned package-version metadata/u);
  assert.equal(f.calls.filter(args => args.includes("ls-tree") && args.includes(published)).length, 1);
});

test("source-only histories reuse Git objects within one proof and verify changed input afresh", async t => {
  const f = await fixture(t);
  const manifest = JSON.stringify({ name: "agent-hub", version: "2.0.0" });
  const lock = JSON.stringify({ name: "agent-hub", version: "2.0.0", packages: {
    "": { name: "agent-hub", version: "2.0.0" },
  } });
  await f.save("AgentHub/package.json", manifest);
  await f.save("AgentHub/package-lock.json", lock);
  const agreed = await f.commit();
  const projected = await projectTaskSource(f.git, agreed);
  const tasks = [];
  for (const id of ["one", "two", "three"]) {
    await f.git(["checkout", "--detach", projected]);
    await f.save(id + ".txt", id);
    tasks.push({ taskId: id, baseCommit: agreed, resultCommit: await f.commit() });
  }
  const verify = git => assertNativeTaskHistories({ git, baseCommit: agreed, tasks });
  const projectionWrites = () => f.calls.filter(args => args[0] === "mktree" || args[0] === "hash-object");
  for (let run = 0; run < 2; run++) {
    f.calls.length = 0;
    await verify(f.git);
    assert.equal(projectionWrites().length, 5);
    const blobReads = f.calls.filter(args => args[0] === "cat-file" && args[1] === "blob").map(args => args[2]);
    assert.equal(blobReads.length, 4);
    assert.equal(new Set(blobReads).size, blobReads.length);
  }
  await assert.rejects(verify((args, options) => args[0] === "mktree"
    ? Promise.reject(new Error("projection store unavailable")) : f.git(args, options)), /projection store unavailable/u);
  await verify(f.git);

  await f.save("AgentHub/package.json", manifest);
  tasks[2] = { ...tasks[2], resultCommit: await f.commit() };
  await assert.rejects(verify(f.git), /Source-only Task result restores release metadata/u);
});

for (const directory of ["CHANGELOG.md", "package.json", "package-lock.json"]) {
  test(`combined diff retains literal root-directory ownership for ${directory}`, async t => {
    const f = await fixture(t, directory);
    await f.save(`${directory}/entry.json`, directory === "CHANGELOG.md" ? "invented Task notes\n" : JSON.stringify({ version: "9.9.9" }));
    const result = await f.commit();
    await assert.rejects(assertNativeTaskHistories({ git: f.git, baseCommit: f.base,
      tasks: [{ taskId: "directory", baseCommit: f.base, resultCommit: result }] }), /release-owned/u);
  });
}

test("installed source uses one binary-safe object batch and still refuses changed bytes, framing and current authority", async t => {
  const f = await fixture(t), digest = b => createHash("sha256").update(b).digest("hex");
  const origin = path.join(f.root, ".git", "fixture-origin");
  await f.git(["init", "--bare", "--initial-branch=main", origin]);
  await f.git(["remote", "add", "origin", origin]);
  await f.git(["push", "origin", "main"]);
  await f.git(["switch", "-c", "installed-source"]);
  const runtimeRoot = path.join(f.root, ".git", "fixture-runtime"), release = path.join(runtimeRoot, "releases", "repair");
  const files = [];
  for (let i = 0; i < 64; i++) {
    const relative = `files/${i}.bin`, bytes = Buffer.from(`binary-${i}\0\n0123456789 blob 999\n\u0416`);
    await f.save(`AgentHub/${relative}`, bytes);
    await mkdir(path.dirname(path.join(release, relative)), { recursive: true });
    await writeFile(path.join(release, relative), bytes);
    files.push({ path: relative, bytes: bytes.length, sha256: digest(bytes) });
  }
  const source = await f.commit(), tree = await f.git(["rev-parse", `${source}^{tree}`]);
  const manifest = Buffer.from(JSON.stringify({ releaseId: "repair", files }));
  await writeFile(path.join(release, "runtime-manifest.json"), manifest);
  const pointer = path.join(runtimeRoot, "current.json"), pointerBytes = Buffer.from(JSON.stringify({ current: "repair" }));
  await writeFile(pointer, pointerBytes);
  const provenance = { schemaVersion: 1, kind: LOCAL_SOURCE_BASELINE_PROVENANCE,
    publishedBaseCommit: f.result, agreedMainCommit: f.result, sourceBaseCommit: source, sourceBaseTree: tree,
    sourcePatchSha256: digest(await f.git(["diff", "--binary", "--full-index", "--no-renames", f.result, source], { rawOutput: true })),
    installedReleaseId: "repair", installedManifestSha256: digest(manifest), planRevision: "batch", selectionHash: localSourceSelectionHash([]) };
  const request = { provenance, git: f.git, primaryMainCommit: f.result, publishedRevision: f.result,
    planRevision: "batch", tasks: [], runtimeRoot };
  const started = performance.now();f.calls.length = 0;
  const result = await assertInstalledLocalSourceBaseline(request);
  const firstCalls = structuredClone(f.calls);
  console.log(JSON.stringify({ proof: "installed-source-64", elapsedMs: performance.now() - started,
    commands: firstCalls.length, show: firstCalls.filter(a => a[0] === "show").length,
    batches: firstCalls.filter(a => a[0] === "cat-file" && a.includes("--batch")).length }));
  assert.equal(result.runtimeFiles, 64);
  assert.equal(firstCalls.filter(a => a[0] === "show").length, 0);
  assert.equal(firstCalls.filter(a => a[0] === "cat-file" && a.includes("--batch")).length, 1);
  for (const corrupt of [b => b.subarray(0, b.length - 1), b => Buffer.concat([b, Buffer.from("foreign")]),
    b => { const out = Buffer.from(b); out[0] = out[0] === 97 ? 98 : 97; return out; },
    b => { const out = Buffer.from(b); out[out.indexOf(10) + 1] ^= 1; return out; }]) {
    await assert.rejects(assertInstalledLocalSourceBaseline({ ...request, git: async (args, options) => {
      const value = await f.git(args, options);
      return args[0] === "cat-file" && args.includes("--batch") ? corrupt(value) : value;
    } }), /Git source batch/u);
  }
  const target = path.join(release, files[0].path), saved = await readFile(target);
  await writeFile(target, Buffer.from("tampered"));
  await assert.rejects(assertInstalledLocalSourceBaseline(request), /installed bytes changed/u);
  await writeFile(target, saved);
  await writeFile(pointer, JSON.stringify({ current: "foreign" }));
  f.calls.length = 0;
  await assert.rejects(assertInstalledLocalSourceBaseline(request), /installed release changed/u);
  assert.equal(f.calls.filter(a => a[0] === "cat-file" && a.includes("--batch")).length, 0);
  await writeFile(pointer, pointerBytes);
  assert.equal((await assertInstalledLocalSourceBaseline(request)).runtimeFiles, 64);
  assert.deepEqual(await readFile(path.join(release, "runtime-manifest.json")), manifest);
  assert.deepEqual(await readFile(pointer), pointerBytes);
});

test("historical Test preserves its verified published package version across a later publication", async t => {
  const f = await fixture(t);
  const name = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
  await f.git(["checkout", "--detach", f.base]);
  await f.save("nested/package.json", JSON.stringify({version:"2.1.0",name:"fixture"}));
  const priorPublished = await f.commit();
  await f.save("nested/package.json", JSON.stringify({version:"2.2.0",name:"fixture"}));
  const published = await f.commit();
  await f.git(["checkout", "--detach", f.result]);
  await f.git([...name, "merge", "--no-ff", priorPublished, "-m", "return source on former release"]);
  const priorResult = await f.git(["rev-parse", "HEAD"]);
  const priorTree = await f.git(["rev-parse", priorPublished+"^{tree}"]);
  await f.git(["checkout", "--detach", f.base]);
  await f.save("survivor.txt","surviving Task\n");
  const survivor = await f.commit();
  await f.git([...name, "merge", "--no-ff", priorResult, "-m", "absorb exact returned source"]);
  const resultCommit = await f.git(["rev-parse", "HEAD"]);
  const resultTree = await f.git(["rev-parse", resultCommit+"^{tree}"]);
  const dataDir = path.join(f.root, ".git", "fixture-data");
  const databaseFile = path.join(dataDir, "journal.sqlite");
  new TaskBoardStore({ databaseFile }).close();
  const journal = new DatabaseSync(databaseFile);
  const tested = JSON.stringify({ task: { workflowStatus: "testing" },
    evidence: { resultCommit: priorResult, devHeadCommit: resultCommit } });
  const returned = JSON.stringify({ evidence: { outcome: "returned_for_correction",
    acceptedResult: { resultCommit: priorResult } } });
  const put = journal.prepare(`INSERT INTO hub_task_lifecycle_outcomes
    (operation_id, task_id, kind, result_json, completed_at_ms) VALUES (?, 'source', 'workflow', ?, ?)`);
  put.run("test", tested, 1);
  put.run("return", returned, 2);
  journal.close();
  const hash = value => createHash("sha256").update(value).digest("hex");
  const retained = nativeIntegrationRecordFile(dataDir, "source", f.root, "test");
  await mkdir(path.dirname(retained), { recursive: true });
  await writeFile(retained, JSON.stringify({version:1, kind:"native-task-integration-v1", phase:"prepared",
    operationId:"test", target:resultCommit,
    snapshot:{taskId:"source",headCommit:priorResult,repositoryRoot:f.root},
    nativeHistoryAuthority:{publishedMetadata:{commit:priorPublished,tree:priorTree,
      repositoryRoot:f.root,generation:"prior-release",recordHash:"d".repeat(64)}}}));
  const requestId = "review-historical-absorption";
  const origin = {workspaceId:"workspace",streamId:"source-stream",provider:"codex",sourceThreadId:"thread",requestId};
  const text = JSON.stringify({version:1,kind:"task-absorption-handoff-v1",workspaceId:origin.workspaceId,
    sourceTaskId:"source",sourceTaskRevision:3,survivorTaskId:"survivor",baseCommit:f.base,
    sourceCommit:priorResult,sourceTree:await f.git(["rev-parse",priorResult+"^{tree}"]),
    survivorParentCommit:survivor,absorptionCommit:resultCommit,saved:true,stopped:true});
  const absorptionInput={requestId,text,origin,contentHash:interstreamAuditContentHash(text,{origin}),createdAtMs:1,
    sourceTaskNumber:"HUB-source",sourceDescriptionSha256:"a".repeat(64),
    priorResults:[{taskId:"source",projectRoot:f.root,resultCommit:priorResult,testOperationId:"test",
      returnOperationId:"return",testRevision:2,returnRevision:3,testOutcomeHash:hash(tested),returnOutcomeHash:hash(returned)}]};
  const descriptor={kind:"native-task-integration-v1",taskId:"survivor",operationId:"survivor-Test",
    expectedTaskRevision:3,repositoryRoot:f.root,taskBaseCommit:f.base,taskCommit:resultCommit,
    devCommit:survivor,proofCommit:resultCommit,proofTree:resultTree,mainCommit:priorPublished,absorptionInput};
  const task={taskId:"survivor",baseCommit:f.base,resultCommit,taskRevision:4,selectedCompositionRequired:true,
    selectedComposition:{...descriptor,descriptorHash:hash(JSON.stringify(descriptor))}};
  const historyAuthority={bases:[published],metadataBases:[published],publishedHistoryBase:published,dataDir};
  await assert.rejects(assertNativeTaskHistories({ git:f.git,baseCommit:published,
    tasks:[{taskId:task.taskId,baseCommit:f.base,resultCommit}],historyAuthority }), /release-owned package-version/);
  const localAppData=path.join(f.root,".git","fixture-local");
  const remote=path.join(f.root,".git","fixture-origin.git");
  await f.git(["init","--bare","--initial-branch=main",remote]);
  await f.git(["remote","add","origin",remote]);
  await f.git(["checkout","-B","main",published]);
  await f.git(["push","origin","main"]);
  await f.save(".git/fixture-local/AgentHub/publication-state.json",JSON.stringify({
    generation:"current-publication",repositories:[{root:f.root,revision:published}],
  }));
  const service=new TaskIntegrationGitService({dataDir,environment:{...process.env,LOCALAPPDATA:localAppData}});
  const checks = await Promise.allSettled([
    assertNativeTaskHistories({git:f.git,baseCommit:published,tasks:[task],historyAuthority}),
    service.validateCandidate({planRevision:"review-historical-package",projectRoot:f.root,
      workspaceId:"workspace",approvedBaseCommit:published,frozenTasks:[task]}),
  ]);
  t.diagnostic(JSON.stringify(checks.map(r=>r.status==="fulfilled"?[r.status,r.value?.status]:
    [r.status,r.reason.message])));
  assert.equal(checks[0].status,"fulfilled", checks[0].reason?.message);
  assert.equal(checks[1].status,"fulfilled", checks[1].reason?.message);
  assert.equal(checks[1].value.status,"validated");
});

test("ordinary Await accepts the package version inherited by its exact committed Test", async t => {
  const f = await fixture(t);
  const lock = "nested/package-lock.json";
  const writeVersion = version => f.save(lock, JSON.stringify({ version, packages: { "": { version } } }));
  await f.git(["checkout", "--detach", f.base]);
  await writeVersion("2.0.0");
  const base = await f.commit();
  await writeVersion("2.1.0");
  const priorPublished = await f.commit();
  const priorTree = await f.git(["rev-parse", priorPublished + "^{tree}"]);
  await f.save("code.txt", "exact tested change\n");
  const resultCommit = await f.commit();
  await writeVersion("9.0.0");
  const changedVersion = await f.commit();
  await f.git(["checkout", "--detach", priorPublished]);
  await writeVersion("2.2.0");
  const published = await f.commit();
  await f.git(["checkout", "-B", "main", published]);

  const localAppData = path.join(f.root, ".git", "fixture-local");
  const remote = path.join(f.root, ".git", "fixture-origin.git");
  await f.git(["init", "--bare", "--initial-branch=main", remote]);
  await f.git(["remote", "add", "origin", remote]);
  await f.git(["push", "origin", "main"]);
  await f.save(".git/fixture-local/AgentHub/publication-state.json", JSON.stringify({
    generation: "current-publication", repositories: [{ root: f.root, revision: published }],
  }));
  const dataDir = path.join(f.root, ".git", "fixture-data");
  const databaseFile = path.join(dataDir, "journal.sqlite");
  new TaskBoardStore({ databaseFile }).close();
  const taskId = "ordinary";
  const testTarget = f.result;
  const record = {
    version: 1, kind: "native-task-integration-v1", phase: "prepared",
    operationId: "ordinary-test", target: testTarget,
    snapshot: { taskId, baseCommit: base, headCommit: resultCommit, repositoryRoot: f.root },
    nativeHistoryAuthority: { publishedMetadata: {
      commit: priorPublished, tree: priorTree, repositoryRoot: f.root,
      generation: "earlier-publication", recordHash: "d".repeat(64),
    } },
  };
  const recordFile = nativeIntegrationRecordFile(dataDir, taskId, f.root, record.operationId);
  await mkdir(path.dirname(recordFile), { recursive: true });
  await writeFile(recordFile, JSON.stringify(record));
  const writeOutcome = (commit, { operationId = record.operationId, alreadyIntegrated = false,
    completedAt = 1, recovered = false } = {}) => {
    const journal = new DatabaseSync(databaseFile);
    try {
      journal.prepare(`INSERT OR REPLACE INTO hub_task_lifecycle_outcomes
        (operation_id, task_id, kind, result_json, completed_at_ms) VALUES (?, ?, 'workflow', ?, ?)`)
        .run(operationId, taskId, JSON.stringify({
          task: { id: taskId, workflowStatus: "testing", gitReferences: [{ projectRoot: f.root, resultCommit: commit }] },
          evidence: { outcome: "integrated", resultCommit: commit, devHeadCommit: testTarget,
            ...(recovered ? { nativeTerminalRecovery: {
              kind: "native-test-metadata-terminal-v1", sourceCommit: commit, devCommit: testTarget,
            } } : {}),
            response: { gitIntegration: { alreadyIntegrated } } },
        }), completedAt);
    } finally { journal.close(); }
  };
  writeOutcome(resultCommit);
  writeOutcome(resultCommit, { operationId: "reused-test", alreadyIntegrated: true, completedAt: 2 });
  const task = { taskId, taskRevision: 2, baseCommit: base, resultCommit };
  const historyAuthority = { dataDir, publishedHistoryBase: published, metadataBases: [published] };
  const history = { git: f.git, baseCommit: published, tasks: [task], historyAuthority, testRepositoryRoot: f.root };
  let recheck;
  await assertNativeTaskHistories({ ...history, onVerified: verify => { recheck = verify; } });
  await recheck();
  writeOutcome(resultCommit, { alreadyIntegrated: true, recovered: true });
  await assertNativeTaskHistories(history);

  const service = new TaskIntegrationGitService({ dataDir, environment: { ...process.env, LOCALAPPDATA: localAppData } });
  const started = performance.now();
  const candidate = await service.prepareCandidate({ planRevision: "ordinary-historical-test", projectRoot: f.root,
    workspaceId: "workspace", approvedBaseCommit: published, frozenTasks: [task] });
  t.diagnostic(`Candidate preparation with historical Test took ${Math.round(performance.now() - started)} ms`);
  assert.equal(candidate.manifest.tasks[0].resultCommit, resultCommit);
  assert.equal(JSON.parse(await readFile(path.join(candidate.releaseRoot, lock), "utf8")).version, "2.2.0");
  assert.equal(await readFile(path.join(candidate.releaseRoot, "code.txt"), "utf8"), "exact tested change\n");

  await rm(recordFile);
  await assert.rejects(recheck(), { code: "ENOENT" });
  await assert.rejects(assertNativeTaskHistories(history), /release-owned package-version/);
  await writeFile(recordFile, JSON.stringify({ ...record, snapshot: { ...record.snapshot, headCommit: changedVersion } }));
  await assert.rejects(assertNativeTaskHistories(history), /release-owned package-version/);
  writeOutcome(changedVersion);
  await assert.rejects(assertNativeTaskHistories({ ...history, tasks: [{ ...task, resultCommit: changedVersion }] }),
    /release-owned package-version/);
});

test("Accept checks inherited metadata against the reviewed main of the exact committed Integrate", async t => {
  const f = await fixture(t);
  const lock = "nested/package-lock.json";
  const writeVersion = version => f.save(lock, JSON.stringify({ version, packages: { "": { version } } }));
  await writeVersion("2.0.0");
  const claimBase = await f.commit();
  await writeVersion("2.1.0");
  const compositionBase = await f.commit();
  await writeVersion("2.2.0");
  const reviewedMain = await f.commit();
  await f.save("selected.txt", "tested change\n");
  const resultCommit = await f.commit();
  const tree = await f.git(["rev-parse", resultCommit + "^{tree}"]);
  const dev = await f.git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit-tree", tree, "-p", reviewedMain, "-p", resultCommit, "-m", "Exact Integrate"]);
  const dataDir = path.join(f.root, ".git", "receipt-data");
  const databaseFile = path.join(dataDir, "journal.sqlite");
  new TaskBoardStore({ databaseFile }).close();
  const taskId = "reviewed-history", workspaceId = "workspace", branch = "selected";
  const record = {
    version: 1, kind: "native-task-integration-v1", phase: "prepared", operationId: "exact-integrate",
    before: reviewedMain, target: dev, targetTree: tree, mainCommit: reviewedMain,
    snapshot: { taskId, repositoryRoot: f.root, branch, baseCommit: claimBase, headCommit: resultCommit },
    nativeHistoryAuthority: { claimBase, agreedMainBase: reviewedMain, baseline: null, adoptions: [] },
  };
  const writeReceipt = (extra = {}) => {
    const db = new DatabaseSync(databaseFile);
    try {
      db.prepare(`INSERT OR REPLACE INTO hub_task_lifecycle_outcomes
        (operation_id, task_id, kind, result_json, completed_at_ms) VALUES (?, ?, 'workflow', ?, ?)`)
        .run(record.operationId, taskId, JSON.stringify({
          task: { id: taskId, workspaceId, workflowStatus: "testing",
            gitReferences: [{ projectRoot: f.root, branch, resultCommit }] },
          evidence: { outcome: "integrated", resultCommit, devHeadCommit: dev,
            response: { gitWorkspace: { branch, headCommit: resultCommit, baseCommit: claimBase },
              gitIntegration: { integrated: true, devHeadCommit: dev } }, ...extra },
        }), 1);
    } finally { db.close(); }
  };
  const file = nativeIntegrationRecordFile(dataDir, taskId, f.root, record.operationId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(record));
  writeReceipt();
  const task = { taskId, baseCommit: claimBase, resultCommit, integrations: [{ commit: dev, parent: reviewedMain }] };
  const input = { git: f.git, task, dataDir, projectRoot: f.root, workspaceId,
    reviewedMain, compositionBase, prefixHead: reviewedMain };
  const proof = await readReviewedIntegrateMain(input);
  assert.equal(proof?.binding.operationId, record.operationId);
  await proof.verify();
  assert.deepEqual((await readReviewedIntegrateMain({ ...input, expected: proof.binding })).binding, proof.binding);
  const history = { git: f.git, tasks: [task], historyAuthority: { agreedMainMetadataBase: reviewedMain, adoptions: [] } };
  await assert.rejects(assertNativeTaskHistories({ ...history, baseCommit: compositionBase }), /outside the Task metadata history/u);
  await assertNativeTaskHistories({ ...history, baseCommit: reviewedMain });

  await writeVersion("2.0.0");
  const revertedVersion = await f.commit();
  await assert.rejects(assertNativeTaskHistories({ ...history, baseCommit: reviewedMain,
    tasks: [{ ...task, resultCommit: revertedVersion }] }), /release-owned package-version/u);
  assert.equal(await readReviewedIntegrateMain({ ...input, task: { ...task, integrations: [] } }), null);

  await writeFile(file, JSON.stringify({ ...record, nativeHistoryAuthority: {
    ...record.nativeHistoryAuthority, agreedMainBase: claimBase,
  } }));
  await assert.rejects(proof.verify(), /agreed main evidence changed/u);
  assert.equal(await readReviewedIntegrateMain(input), null);
  await writeFile(file, JSON.stringify(record));
  writeReceipt({ arbitraryReceiptField: "changed bytes" });
  await assert.rejects(proof.verify(), /agreed main evidence changed/u);
  assert.equal(await readReviewedIntegrateMain({ ...input, expected: proof.binding }), null);
});
