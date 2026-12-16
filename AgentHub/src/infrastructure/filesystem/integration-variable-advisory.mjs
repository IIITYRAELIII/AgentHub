import { execFile } from "node:child_process";
import { Worker } from "node:worker_threads";

const OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
const MAX_FILES = 4096, MAX_BYTES = 32 * 1024 * 1024, MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WARNINGS = 32, MAX_ISSUES = 16;
const GIT_COMMAND_MS = 5_000, PARSER_MS = 30_000;
// Five bounded Git reads and a separately bounded hunk phase precede parsing.
const COMPOSITION_MS = 65_000;
const HUNK_BATCH_PATH_UNITS = 6_000, HUNK_BATCH_BYTES = 4 * 1024 * 1024;
const PATCH_OPTIONS = ["--patch", "--full-index", "--text", "--no-ext-diff", "--no-textconv", "--no-color",
  "--no-indent-heuristic", "--diff-algorithm=myers", "--unified=0", "--inter-hunk-context=0", "--no-renames"];
const FAILURE_CODES = new Set(["JS_GIT_UNAVAILABLE", "JS_ANALYSIS_LIMIT", "JS_ANALYSIS_INTERRUPTED",
  "JS_ANALYSIS_UNAVAILABLE", "JS_COMPOSITION_IDENTITY_UNAVAILABLE"]);

async function git(root, args, { input = null, signal } = {}) {
  // These plumbing commands neither check out nor execute repository content.
  // Batch mode is raw: no textconv, filters, hooks, config plugins or lazy fetch.
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["--no-optional-locks", "--no-replace-objects", ...args], {
      cwd: root, encoding: "buffer", windowsHide: true, timeout: GIT_COMMAND_MS,
      maxBuffer: MAX_BYTES + 2 * 1024 * 1024, signal,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    }, (error, stdout) => error ? reject(new Error("JS_GIT_UNAVAILABLE")) : resolve(stdout));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function parseInWorker(files, limits, signal) {
  const worker = new Worker(new URL("../process/integration-variable-worker.mjs", import.meta.url), {
    workerData: { files, limits }, execArgv: [], stdout: true, stderr: true,
    resourceLimits: { maxOldGenerationSizeMb: 256, stackSizeMb: 4 },
  });
  worker.stdout.resume(); worker.stderr.resume();
  let timer, abort, progress = null;
  try {
    return await new Promise((resolve, reject) => {
      const interrupted = code => progress ? resolve({ ...progress, interrupted: code }) : reject(new Error(code));
      timer = setTimeout(() => interrupted("JS_ANALYSIS_LIMIT"), PARSER_MS);
      abort = () => interrupted("JS_ANALYSIS_INTERRUPTED");
      signal?.addEventListener("abort", abort, { once: true });
      worker.on("message", message => {
        if (message.type === "complete") resolve(message.result);
        else if (message.type === "progress") progress = message.result;
      });
      worker.once("error", () => interrupted("JS_ANALYSIS_UNAVAILABLE"));
      worker.once("exit", () => interrupted("JS_ANALYSIS_UNAVAILABLE"));
      if (signal?.aborted) abort();
    });
  } finally {
    clearTimeout(timer); signal?.removeEventListener("abort", abort);
    // Parsing owns no child processes or filesystem handles. Drain termination
    // even on timeout/lease loss; no detached diagnostic survives integration.
    await worker.terminate();
  }
}

function regularJavaScript(mode, file) {
  return /^100(?:644|755)$/u.test(mode) && /\.(?:mjs|cjs|js)$/u.test(file);
}

async function changedSources(root, baselineTree, tree, signal) {
  // Filter destinations after rename detection, which needs paths of any type.
  const output = await git(root, ["diff", "--raw", "--no-abbrev", "--no-ext-diff", "--no-textconv",
    "--find-renames=50%", "-l4096", "--diff-filter=AMRT", "-z", baselineTree, tree, "--"], { signal });
  const fields = new TextDecoder("utf-8", { fatal: true }).decode(output).split("\0");
  if (fields.pop() !== "") throw new Error("JS_GIT_UNAVAILABLE");
  const changed = [];
  for (let index = 0; index < fields.length;) {
    const record = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([AMT]|R\d+)$/u.exec(fields[index++]);
    if (!record) throw new Error("JS_GIT_UNAVAILABLE");
    const [, oldMode, mode, oldBlob, blob, status] = record;
    const oldFile = fields[index++];
    const file = status.startsWith("R") ? fields[index++] : oldFile;
    if (!oldFile || !file || !OID.test(oldBlob) || !OID.test(blob)) throw new Error("JS_GIT_UNAVAILABLE");
    if (!regularJavaScript(mode, file) || blob === oldBlob) continue;
    changed.push({ file, blob,
      before: regularJavaScript(oldMode, oldFile) ? { file: oldFile, blob: oldBlob } : null });
  }
  return changed;
}

function blobIds(items) {
  return [...new Set(items.flatMap(({ blob, before }) => before ? [before.blob, blob] : [blob]))];
}

function blobPair({ before, blob }) {
  return before.blob + ".." + blob;
}

function hunkJobs(baselineTree, tree, selected, sizes) {
  const jobs = [], moves = new Map();
  let batch = [], pathUnits = 0, bytes = 0;
  const flush = () => {
    if (!batch.length) return;
    jobs.push({
      pairs: new Set(batch.map(blobPair)),
      args: ["--literal-pathspecs", "diff", ...PATCH_OPTIONS, baselineTree, tree, "--", ...batch.map(item => item.file)],
    });
    batch = []; pathUnits = 0; bytes = 0;
  };
  for (const item of selected) {
    if (!item.before) continue;
    if (item.before.file !== item.file) {
      moves.set(blobPair(item), item);
      continue;
    }
    const itemBytes = sizes.get(item.before.blob) + sizes.get(item.blob);
    // Leave room for Windows argument quoting and patch framing.
    const itemPathUnits = item.file.length + 3;
    if (pathUnits + itemPathUnits > HUNK_BATCH_PATH_UNITS || bytes + itemBytes > HUNK_BATCH_BYTES) flush();
    batch.push(item); pathUnits += itemPathUnits; bytes += itemBytes;
  }
  flush();
  for (const [pair, item] of moves) {
    jobs.push({ pairs: new Set([pair]), args: ["diff", ...PATCH_OPTIONS, item.before.blob, item.blob, "--"] });
  }
  return jobs;
}

function readHunks(output, pairs) {
  const hunks = new Map();
  // Full blob IDs identify the pair without parsing possibly quoted pathnames.
  let current = null;
  for (const line of output.toString("utf8").split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = null;
    } else if (line.startsWith("index ")) {
      const pair = line.split(" ")[1];
      if (pairs.has(pair) && !hunks.has(pair)) hunks.set(pair, current = []);
    } else if (current && line.startsWith("@@ ")) {
      const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
      if (!range) throw new Error("JS_GIT_UNAVAILABLE");
      const oldCount = Number(range[2] ?? 1), newCount = Number(range[4] ?? 1);
      const oldStart = Number(range[1]) + Number(oldCount === 0);
      const newStart = Number(range[3]) + Number(newCount === 0);
      current.push({ newStart, newEnd: newStart + newCount, offset: oldStart + oldCount - newStart - newCount });
    }
  }
  return hunks;
}

async function comparisonHunks(root, baselineTree, tree, selected, sizes, signal) {
  const jobs = hunkJobs(baselineTree, tree, selected, sizes);
  const hunks = new Map();
  const hunkSignal = AbortSignal.any([signal, AbortSignal.timeout(GIT_COMMAND_MS)]);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
    while (next < jobs.length && !hunkSignal.aborted) {
      const { args, pairs } = jobs[next++];
      try {
        const patch = await git(root, args, { signal: hunkSignal });
        for (const [pair, ranges] of readHunks(patch, pairs)) hunks.set(pair, ranges);
      } catch {
        // The caller records each missing pair as partial and keeps other batches.
      }
    }
  }));
  return hunks;
}

async function readBlobSizes(root, ids, signal) {
  if (!ids.length) return new Map();
  const output = await git(root, ["cat-file", "--batch-check"], { input: ids.join("\n") + "\n", signal });
  const lines = output.toString("ascii").trimEnd().split("\n");
  if (lines.length !== ids.length) throw new Error("JS_GIT_UNAVAILABLE");
  return new Map(lines.map((line, i) => {
    const match = /^([a-f0-9]+) blob ([0-9]+)$/u.exec(line);
    if (!match || match[1] !== ids[i] || !Number.isSafeInteger(Number(match[2]))) throw new Error("JS_GIT_UNAVAILABLE");
    return [match[1], Number(match[2])];
  }));
}

async function readBlobSources(root, ids, sizes, signal) {
  const sources = new Map();
  if (!ids.length) return sources;
  const batch = await git(root, ["cat-file", "--batch"], { input: ids.join("\n") + "\n", signal });
  let offset = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const id of ids) {
    const size = sizes.get(id), end = batch.indexOf(10, offset);
    if (end < 0 || batch.subarray(offset, end).toString("ascii") !== id + " blob " + size
        || batch[end + size + 1] !== 10) throw new Error("JS_GIT_UNAVAILABLE");
    try {
      sources.set(id, decoder.decode(batch.subarray(end + 1, end + 1 + size)));
    } catch {
      sources.set(id, null);
    }
    offset = end + size + 2;
  }
  if (offset !== batch.length) throw new Error("JS_GIT_UNAVAILABLE");
  return sources;
}

async function scanComposition({ repositoryRoot, commit, expectedTree, baselineCommit }, limits, signal) {
  if (!OID.test(commit ?? "") || !OID.test(baselineCommit ?? "") || (expectedTree != null && !OID.test(expectedTree))) {
    throw new Error("JS_COMPOSITION_IDENTITY_UNAVAILABLE");
  }
  const resolveTree = async oid => String(await git(repositoryRoot, ["rev-parse", "--verify", oid + "^{tree}"], { signal })).trim();
  const tree = await resolveTree(commit);
  const baselineTree = await resolveTree(baselineCommit);
  if (!OID.test(tree) || !OID.test(baselineTree) || (expectedTree != null && tree !== expectedTree)) {
    throw new Error("JS_COMPOSITION_IDENTITY_UNAVAILABLE");
  }

  const changed = await changedSources(repositoryRoot, baselineTree, tree, signal);
  const totalFiles = changed.length, candidates = [], omissions = [];
  let omittedFiles = 0, bytes = 0;
  const omit = (file, code = "JS_FILE_NOT_ANALYZED", side) => {
    omittedFiles += 1;
    if (omissions.length < limits.issueLimit) omissions.push({
      code, ...(file.length <= 240 ? { file } : {}), line: null, ...(side ? { side } : {}),
    });
  };
  for (const item of changed) {
    if (item.file.length > 240 || item.before?.file.length > 240 || candidates.length >= MAX_FILES) omit(item.file);
    else candidates.push(item);
  }
  const sizes = await readBlobSizes(repositoryRoot, blobIds(candidates), signal);
  const selected = candidates.filter(({ file, blob, before }) => {
    const afterSize = sizes.get(blob), beforeSize = before ? sizes.get(before.blob) : 0;
    if (afterSize > MAX_FILE_BYTES || beforeSize > MAX_FILE_BYTES || bytes + afterSize + beforeSize > MAX_BYTES) {
      omit(file);
      return false;
    }
    bytes += afterSize + beforeSize;
    return true;
  });
  const sources = await readBlobSources(repositoryRoot, blobIds(selected), sizes, signal);
  const readable = selected.filter(({ file, blob, before }) => {
    if (before && sources.get(before.blob) === null) {
      omit(before.file, "JS_UTF8_UNAVAILABLE", "before");
      return false;
    }
    if (sources.get(blob) === null) {
      omit(file, "JS_UTF8_UNAVAILABLE", "after");
      return false;
    }
    return true;
  });
  const hunks = await comparisonHunks(repositoryRoot, baselineTree, tree, readable, sizes, signal);
  const files = readable.flatMap(item => {
    const { file, blob, before } = item;
    const source = sources.get(blob);
    const lineChanges = before ? hunks.get(blobPair(item)) : null;
    if (before && !lineChanges?.length) {
      omit(file, "JS_LINE_COMPARISON_UNAVAILABLE");
      return [];
    }
    return [{ file, source, ...(before ? { before: { file: before.file, source: sources.get(before.blob), lineChanges } } : {}) }];
  });
  const result = files.length ? await parseInWorker(files, {
    ...limits, issueLimit: Math.max(0, limits.issueLimit - omissions.length),
  }, signal) : { checkedFiles: 0, processedFiles: 0, warningCount: 0, warnings: [], issueCount: 0, issues: [] };
  const unprocessedFiles = files.length - result.processedFiles;
  if (result.interrupted && omissions.length + result.issues.length < limits.issueLimit) {
    omissions.push({ code: result.interrupted, line: null });
  }
  return {
    commit, tree, baselineCommit, baselineTree, scope: "changed-regular-js-mjs-cjs-blobs", totalFiles,
    omittedFiles: omittedFiles + unprocessedFiles,
    ...result, issueCount: result.issueCount + omittedFiles + Number(Boolean(result.interrupted)), issues: [...omissions, ...result.issues],
    warningCountScope: "compared-files", truncatedWarnings: result.warningCount - result.warnings.length,
    status: omittedFiles || unprocessedFiles || result.issueCount || result.interrupted ? "partial" : result.warningCount ? "warnings" : "clear",
  };
}

export async function integrationVariableAdvisory({ compositions, signal } = {}) {
  if (!Array.isArray(compositions) || !compositions.length || compositions.length > 8) {
    throw new Error("JS_COMPOSITION_IDENTITY_UNAVAILABLE");
  }
  const results = [];
  let warningLimit = MAX_WARNINGS, issueLimit = MAX_ISSUES;
  for (const composition of compositions) {
    try {
      const deadline = AbortSignal.timeout(COMPOSITION_MS);
      const result = await scanComposition(composition, { warningLimit, issueLimit },
        signal ? AbortSignal.any([signal, deadline]) : deadline);
      warningLimit -= result.warnings.length; issueLimit -= result.issues.length;
      results.push(result);
    } catch (error) {
      // No raw Git/parser/worker error (which may contain private paths/source)
      // is part of the canonical result. This never claims diagnostic success.
      results.push({ commit: OID.test(composition.commit ?? "") ? composition.commit : null,
        status: "unavailable", code: FAILURE_CODES.has(error?.message) ? error.message : "JS_DIAGNOSTIC_UNAVAILABLE" });
    }
  }
  return { compositions: results, limits: { files: MAX_FILES, bytes: MAX_BYTES, fileBytes: MAX_FILE_BYTES,
    warnings: MAX_WARNINGS, issues: MAX_ISSUES, gitCommandMs: GIT_COMMAND_MS,
    parserMs: PARSER_MS, totalMs: COMPOSITION_MS * compositions.length } };
}
