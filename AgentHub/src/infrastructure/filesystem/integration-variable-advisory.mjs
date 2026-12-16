import { execFile } from "node:child_process";
import { Worker } from "node:worker_threads";

const OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
const MAX_FILES = 4096, MAX_BYTES = 32 * 1024 * 1024, MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WARNINGS = 32, MAX_ISSUES = 16;
const FAILURE_CODES = new Set(["JS_GIT_UNAVAILABLE", "JS_ANALYSIS_LIMIT", "JS_ANALYSIS_INTERRUPTED",
  "JS_ANALYSIS_UNAVAILABLE", "JS_COMPOSITION_IDENTITY_UNAVAILABLE"]);

async function git(root, args, { input = null, signal } = {}) {
  // These plumbing commands neither check out nor execute repository content.
  // Batch mode is raw: no textconv, filters, hooks, config plugins or lazy fetch.
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["--no-optional-locks", "--no-replace-objects", ...args], {
      cwd: root, encoding: "buffer", windowsHide: true, timeout: 5000,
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
      timer = setTimeout(() => interrupted("JS_ANALYSIS_LIMIT"), 5000);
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

async function scanComposition({ repositoryRoot, commit, expectedTree, baselineCommit }, limits, signal) {
  if (!OID.test(commit ?? "") || (expectedTree != null && !OID.test(expectedTree))
      || (baselineCommit != null && !OID.test(baselineCommit))) {
    throw new Error("JS_COMPOSITION_IDENTITY_UNAVAILABLE");
  }
  const tree = String(await git(repositoryRoot, ["rev-parse", `${commit}^{tree}`], { signal })).trim();
  if (!OID.test(tree) || (expectedTree != null && tree !== expectedTree)) {
    throw new Error("JS_COMPOSITION_IDENTITY_UNAVAILABLE");
  }
  const inventory = await git(repositoryRoot, ["ls-tree", "-r", "-l", "-z", tree], { signal });
  const changed = baselineCommit == null ? new Set() : new Set(String(await git(repositoryRoot,
    ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", baselineCommit, commit, "--"], { signal })).split("\0"));
  const selected = [], omissions = [];
  let bytes = 0, totalFiles = 0, omittedFiles = 0;
  const records = inventory.toString("utf8").split("\0").filter(Boolean);
  // Full final-tree scope remains, but integration-changed files get the finite
  // output/time budget first, ahead of unrelated pre-existing findings.
  records.sort((a, b) => Number(changed.has(b.slice(b.indexOf("\t") + 1)))
    - Number(changed.has(a.slice(a.indexOf("\t") + 1))));
  for (const record of records) {
    if (!record) continue;
    const match = /^(\d+) blob ([a-f0-9]+) +([0-9]+)\t([\s\S]+)$/u.exec(record);
    if (!match || !/\.(?:mjs|cjs|js)$/u.test(match[4])) continue;
    totalFiles += 1;
    const [, mode, blob, length, file] = match, size = Number(length);
    if (!/^100(?:644|755)$/u.test(mode) || file.length > 240 || size > MAX_FILE_BYTES
        || selected.length >= MAX_FILES || bytes + size > MAX_BYTES) {
      omittedFiles += 1;
      if (omissions.length < limits.issueLimit) omissions.push({
        code: "JS_FILE_NOT_ANALYZED", ...(file.length <= 240 ? { file } : {}), line: null,
      });
      continue;
    }
    selected.push({ file, blob, size }); bytes += size;
  }
  const files = [];
  if (selected.length) {
    const batch = await git(repositoryRoot, ["cat-file", "--batch"], {
      input: selected.map(item => item.blob + "\n").join(""), signal,
    });
    let offset = 0;
    for (const item of selected) {
      const end = batch.indexOf(10, offset);
      if (end < 0 || batch.subarray(offset, end).toString("ascii") !== `${item.blob} blob ${item.size}`
          || batch[end + item.size + 1] !== 10) throw new Error("JS_GIT_UNAVAILABLE");
      try {
        files.push({ file: item.file, source: new TextDecoder("utf-8", { fatal: true })
          .decode(batch.subarray(end + 1, end + 1 + item.size)) });
      } catch {
        omittedFiles += 1;
        if (omissions.length < limits.issueLimit) omissions.push({ file: item.file, code: "JS_UTF8_UNAVAILABLE", line: null });
      }
      offset = end + item.size + 2;
    }
    if (offset !== batch.length) throw new Error("JS_GIT_UNAVAILABLE");
  }
  const result = files.length ? await parseInWorker(files, {
    ...limits, issueLimit: Math.max(0, limits.issueLimit - omissions.length),
  }, signal) : { checkedFiles: 0, processedFiles: 0, warningCount: 0, warnings: [], issueCount: 0, issues: [] };
  const unprocessedFiles = files.length - result.processedFiles;
  if (result.interrupted && omissions.length + result.issues.length < limits.issueLimit) {
    omissions.push({ code: result.interrupted, line: null });
  }
  return {
    commit, tree, baselineCommit: baselineCommit ?? null, scope: "all-regular-js-mjs-cjs-blobs", totalFiles,
    omittedFiles: omittedFiles + unprocessedFiles,
    ...result, issueCount: result.issueCount + omittedFiles + Number(Boolean(result.interrupted)), issues: [...omissions, ...result.issues],
    warningCountScope: "processed-files", truncatedWarnings: result.warningCount - result.warnings.length,
    status: omittedFiles || unprocessedFiles || result.issueCount || result.interrupted ? "partial" : result.warningCount ? "warnings" : "clear",
  };
}

export async function integrationVariableAdvisory({ compositions, signal } = {}) {
  if (!Array.isArray(compositions) || !compositions.length || compositions.length > 8) {
    throw new Error("JS_COMPOSITION_IDENTITY_UNAVAILABLE");
  }
  const results = [];
  signal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15000)]);
  let warningLimit = MAX_WARNINGS, issueLimit = MAX_ISSUES;
  for (const composition of compositions) {
    try {
      const result = await scanComposition(composition, { warningLimit, issueLimit }, signal);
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
    warnings: MAX_WARNINGS, issues: MAX_ISSUES, gitCommandMs: 5000, parserMs: 5000, totalMs: 15000 } };
}
