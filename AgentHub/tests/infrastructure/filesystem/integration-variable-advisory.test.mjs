import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { mkdtemp, writeFile, rm, access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeVariableSources } from "../../../src/infrastructure/process/integration-variable-analysis.mjs";
import { integrationVariableAdvisory } from "../../../src/infrastructure/filesystem/integration-variable-advisory.mjs";

const exec = promisify(execFile);
const git = async (cwd, ...args) => String((await exec("git", args, { cwd, windowsHide: true })).stdout).trim();
async function commit(root) {
  await git(root, "add", ".");
  await git(root, "-c", "user.name=Fixture", "-c", "user.email=test@local.invalid", "commit", "-m", "fixture");
  return git(root, "rev-parse", "HEAD");
}

test("scope analysis handles imports, destructuring, block/catch/class scopes and standard globals", () => {
  const result = analyzeVariableSources([{ file: "app.mjs", source: `
    import imported, {value as alias} from 'not-loaded';
    const object = {property: 1};
    function f({a: local}, ...rest) {
      let x = local;
      { const block = alias; x += block; }
      try { throw x; } catch (caught) { x = caught; }
      return () => imported(x, rest, object.property);
    }
    class C { #value = f; method(p) { return this.#value(p); } }
    console.log(C, process.pid, window, self, structuredClone(object));
    typeof optionalFeature;
    // misleadingUnknown in a comment
    const text = 'anotherUnknown';
    export {text};
  ` }, { file: "legacy.cjs", source: "const x = require('not-loaded'); module.exports = () => x;" }]);
  assert.equal(result.checkedFiles, 2);
  assert.equal(result.issueCount, 0);
  assert.deepEqual(result.warnings, []);
});

test("analyzer reports unresolved references with locations, not property names or source values", () => {
  const result = analyzeVariableSources([{ file: "app.mjs", source:
    "{ const local = 1; }\nconst object = {notAReference: 'private-value'};\nobject.property; local; missing;\n" }]);
  assert.deepEqual(result.warnings.map(({ name, line }) => [name, line]), [["local", 3], ["missing", 3]]);
  assert.equal(JSON.stringify(result).includes("private-value"), false);
  const invalid = analyzeVariableSources([{ file: "bad.mjs", source: "const private_token = 'secret'; @secret" }]);
  assert.equal(invalid.issueCount, 1);
  assert.equal(invalid.issues[0].code, "JS_PARSE_UNAVAILABLE");
  assert.equal(JSON.stringify(invalid).includes("secret"), false);
});

test("warnings are bounded with truthful totals and correct renames stay clear", () => {
  const result = analyzeVariableSources([{ file: "many.mjs", source: Array.from({ length: 100 }, (_, i) => `lost${i};`).join("\n") }]);
  assert.equal(result.warningCount, 100); assert.equal(result.warnings.length, 32);
  assert.equal(analyzeVariableSources([{ file: "renamed.mjs", source:
    "const renamed = performance.now(); export const elapsed = () => performance.now() - renamed;" }]).warningCount, 0);
});

test("exact native merge blobs reveal a declaration lost outside the changed use; dirty checkout and config are never executed", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-variable-merge-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, "init", "--initial-branch=main");
  const original = "const preparationLockStarted = performance.now();\n"
    + "// unchanged separation\n".repeat(20) + "export const elapsed = () => 0;\n";
  await writeFile(path.join(root, "app.mjs"), original);
  // Valid but dangerous if imported/config-loaded: the diagnostic only parses.
  await writeFile(path.join(root, "eslint.config.mjs"),
    "import {writeFileSync} from 'node:fs'; writeFileSync(new URL('./must-not-exist', import.meta.url), 'private-secret'); throw Error('must not run');");
  await commit(root);
  await git(root, "checkout", "-b", "delete-declaration");
  await writeFile(path.join(root, "app.mjs"), original.replace("const preparationLockStarted = performance.now();", "// removed"));
  const deletion = await commit(root);
  await git(root, "checkout", "main"); await git(root, "checkout", "-b", "new-use");
  await writeFile(path.join(root, "app.mjs"), original.replace("() => 0", "() => performance.now() - preparationLockStarted"));
  await commit(root);
  await git(root, "-c", "user.name=Fixture", "-c", "user.email=test@local.invalid", "merge", "--no-edit", deletion);
  const head = await git(root, "rev-parse", "HEAD"), tree = await git(root, "rev-parse", "HEAD^{tree}");
  const refsBefore = await git(root, "show-ref");
  // Filesystem source is now correct; immutable final merge is still broken.
  await writeFile(path.join(root, "app.mjs"), "export const elapsed = () => 0;\n");
  const [result] = (await integrationVariableAdvisory({ compositions: [{ repositoryRoot: root, commit: head, expectedTree: tree }] })).compositions;
  assert.equal(result.status, "warnings"); assert.equal(result.commit, head); assert.equal(result.tree, tree);
  assert.deepEqual(result.warnings.map(({ name, file, line }) => ({ name, file, line })),
    [{ name: "preparationLockStarted", file: "app.mjs", line: 22 }]);
  assert.equal(result.totalFiles, 2); assert.equal(result.checkedFiles, 2);
  assert.equal(await access(path.join(root, "must-not-exist")).then(() => true, () => false), false);
  assert.equal(await git(root, "show-ref"), refsBefore);
  const mismatch = await integrationVariableAdvisory({ compositions: [{ repositoryRoot: root, commit: head, expectedTree: "a".repeat(40) }] });
  assert.equal(mismatch.compositions[0].status, "unavailable");
  assert.equal(JSON.stringify(mismatch).includes(root), false);
});

test("exact tree reports unresolved references in both CommonJS .js and .cjs blobs", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-variable-commonjs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, "init", "--initial-branch=main");
  await writeFile(path.join(root, "package.json"), '{"type":"commonjs"}\n');
  const commonjs = 'const value = require("not-loaded");\nreturn value + missingAfterRename;\n';
  await writeFile(path.join(root, "consumer.js"), commonjs);
  await writeFile(path.join(root, "reference.cjs"), commonjs);
  await writeFile(path.join(root, "module.mjs"), "export const value = 1;\n");
  const head = await commit(root);
  const tree = await git(root, "rev-parse", "HEAD^{tree}");

  const [result] = (await integrationVariableAdvisory({
    compositions: [{ repositoryRoot: root, commit: head, expectedTree: tree }],
  })).compositions;
  assert.equal(result.commit, head);
  assert.equal(result.tree, tree);
  assert.deepEqual(result.warnings.map(({ file, name, line }) => [file, name, line]), [
    ["consumer.js", "missingAfterRename", 2],
    ["reference.cjs", "missingAfterRename", 2],
  ]);
  assert.equal(result.status, "warnings");
  assert.equal(result.checkedFiles, 3);
  assert.deepEqual(result.issues, []);
});

test("oversize files and interrupted diagnostics remain explicitly incomplete", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-variable-limits-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, "init", "--initial-branch=main");
  await writeFile(path.join(root, "large.js"), "//" + " ".repeat(2 * 1024 * 1024));
  const head = await commit(root);
  const [result] = (await integrationVariableAdvisory({ compositions: [{ repositoryRoot: root, commit: head }] })).compositions;
  assert.equal(result.status, "partial"); assert.equal(result.omittedFiles, 1); assert.equal(result.checkedFiles, 0);
  const controller = new AbortController(); controller.abort();
  const interrupted = await integrationVariableAdvisory({ compositions: [{ repositoryRoot: root, commit: head }], signal: controller.signal });
  assert.equal(interrupted.compositions[0].status, "unavailable");
});

test("integration-changed files get the bounded warning budget before unrelated baseline warnings", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-variable-priority-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, "init", "--initial-branch=main");
  await writeFile(path.join(root, "a.mjs"), Array.from({ length: 64 }, (_, i) => `old${i};`).join("\n"));
  await writeFile(path.join(root, "z.mjs"), "export const value = 1;\n");
  const baselineCommit = await commit(root);
  await writeFile(path.join(root, "z.mjs"), "export const value = lostFresh;\n");
  const head = await commit(root);
  const [result] = (await integrationVariableAdvisory({ compositions: [{ repositoryRoot: root, commit: head, baselineCommit }] })).compositions;
  assert.equal(result.warnings[0].name, "lostFresh");
  assert.equal(result.warningCount, 65); assert.equal(result.warnings.length, 32);
  assert.equal(result.truncatedWarnings, 33); assert.equal(result.checkedFiles, 2);
});

test("real parser worker publishes bounded completed-file checkpoints before its terminal response", async () => {
  const worker = new Worker(new URL("../../../src/infrastructure/process/integration-variable-worker.mjs", import.meta.url), {
    workerData: { files: Array.from({ length: 33 }, (_, i) => ({ file: `${i}.mjs`, source: `missing${i};` })), limits: { warningLimit: 4, issueLimit: 2 } },
    execArgv: [],
  });
  try {
    const [first] = await once(worker, "message");
    assert.equal(first.type, "progress"); assert.equal(first.result.processedFiles, 16);
    assert.equal(first.result.checkedFiles, 16); assert.equal(first.result.warningCount, 16);
    assert.equal(first.result.warnings.length, 4);
  } finally {
    await worker.terminate();
  }
});
