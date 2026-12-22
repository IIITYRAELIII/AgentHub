import { taskSourceProjection } from "./task-source-projection.mjs";
import { retainedLineRanges } from "./git-line-ranges.mjs";

const oid = /^[a-f0-9]{40}$/u;
const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export async function devTree(git, commit) {
  const tree = await git(["rev-parse", "--verify", `${commit}^{tree}`]);
  if (!oid.test(tree)) throw new Error("Exact dev tree is unavailable");
  return tree;
}

export async function devCommit(git, tree, parents, message) {
  return git(["-c", "user.name=Agent Hub", "-c", "user.email=agent-hub@local.invalid",
    "commit-tree", tree, ...parents.flatMap(parent => ["-p", parent]), "-m", message]);
}

export async function devResultEffects(git, { head, main, results }) {
  const effects = [];
  const seen = new Set();
  for (const result of results) {
    if (result.alreadyIntegrated || seen.has(result.devCommit)) continue;
    const [after, parent, side] = (await git(["rev-list", "--parents", "-n", "1",
      result.devCommit])).split(" ");
    const before = result.devBeforeCommit ?? parent;
    if (after !== result.devCommit || !oid.test(before) || parent !== before
        || (side !== result.resultCommit && !result.devBeforeCommit)) {
      throw new Error("Integrate receipt does not identify the exact dev effect");
    }
    // A published effect cannot be removed by a Task operation.
    if (main && !await git(["rev-list", "-1", after, `^${main}`])) continue;
    if (await git(["merge-base", after, head]) !== after) {
      throw new Error("Integrate receipt is outside the current dev history");
    }
    seen.add(after);
    effects.push({ before, after });
  }
  return effects;
}

export async function composeDevTrees(git, { base, head, incoming, resolveConflict }) {
  const output = await git(["merge-tree", "--write-tree", "--no-messages", "--name-only", "-z",
    `--merge-base=${base}`, head, incoming], { rawOutput: true, acceptableExitCodes: [1] });
  const [tree, ...entries] = String(output).split("\0");
  if (!oid.test(tree)) throw new Error("Git did not produce an exact composition tree");
  const conflicts = entries.filter(Boolean);
  if (!conflicts.length) return tree;
  if (resolveConflict) return resolveConflict({ base, head, incoming, tree, conflicts });
  throw Object.assign(new Error(`dev contains conflicting changes in ${conflicts.join(", ")}`), {
    code: "TASK_DEV_RESULT_CONFLICT", conflicts,
  });
}

export async function removeDevResult(git, { head, effects, resolveConflict }) {
  if (!effects.length) throw new Error("Task has no unpublished dev effect to defer");
  let tree = await devTree(git, head);
  for (const effect of effects.toReversed()) {
    tree = await composeDevTrees(git, {
      base: effect.after, head: tree, incoming: effect.before, resolveConflict,
    });
  }
  return tree;
}

async function devTreeDiff(git, before, after) {
  const output = await git(["diff-tree", "--no-commit-id", "-r", "-t",
    "--raw", "-z", "--no-abbrev", "--no-renames", "--no-relative", "--ignore-submodules=none",
    "--no-ext-diff", "--no-textconv", "--no-color", before, after, "--"], { rawOutput: true });
  // Keep the Git path bytes distinct even for names that are invalid UTF-8.
  const entries = output.toString("latin1").split("\0").slice(0, -1);
  const changes = [];
  for (let index = 0; index < entries.length; index += 2) {
    const [beforeMode, afterMode, beforeObject, afterObject] = entries[index].slice(1).split(" ");
    changes.push({ path: entries[index + 1], beforeMode, afterMode, beforeObject, afterObject });
  }
  return changes;
}

function isEffectEntry(mode, object) {
  // A nonempty directory is represented by its entries. An empty tree has
  // its own identity, including when its last entry was added or removed.
  return mode !== "000000" && (mode !== "040000" || object === emptyTree);
}

async function devText(git, object) {
  const bytes = await git(["cat-file", "blob", object], { rawOutput: true });
  const text = bytes.toString("utf8");
  return !text.includes("\0") && text.endsWith("\n") && Buffer.from(text).equals(bytes) ? text : null;
}

function uniqueLineOffset(text, snippet) {
  const lines = "\n" + text;
  const needle = "\n" + snippet;
  const offset = lines.indexOf(needle);
  if (offset < 0 || lines.indexOf(needle, offset + 1) !== -1) return null;
  return text.slice(0, offset).split("\n").length - 1;
}

async function lateTextHunks(git, { beforeObject, afterObject }, readText) {
  const before = await readText(beforeObject);
  const after = await readText(afterObject);
  if (before === null || after === null) return null;
  const ranges = await retainedLineRanges(git, beforeObject, afterObject, 3);
  if (!ranges?.length) return null;
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  const hunks = [];
  for (const { oldStart, oldCount, newStart, newCount } of ranges) {
    if (!oldCount || !newCount) return null;
    const oldSnippet = oldLines.slice(oldStart, oldStart + oldCount).join("\n") + "\n";
    const newSnippet = newLines.slice(newStart, newStart + newCount).join("\n") + "\n";
    if (uniqueLineOffset(before, oldSnippet) !== oldStart || uniqueLineOffset(after, newSnippet) !== newStart) return null;
    hunks.push({ snippet: oldSnippet, start: oldStart, count: oldCount });
  }
  return hunks;
}

async function traceTextHunks(git, from, to, hunks, readText) {
  if (from === to) return hunks;
  const target = await readText(to);
  if (target === null) return null;
  const ranges = await retainedLineRanges(git, from, to);
  if (!ranges?.length) return null;
  const traced = [];
  for (const { snippet, start, count } of hunks) {
    let shift = 0;
    for (const { oldStart, oldCount, newCount } of ranges) {
      const oldEnd = oldStart + oldCount;
      const hunkEnd = start + count;
      const hasEmptySide = oldCount === 0 || newCount === 0;
      // An insertion or deletion exactly at a hunk boundary has an
      // ambiguous anchor. Adjacent spans of actual lines remain disjoint.
      if (oldStart > hunkEnd || (oldStart === hunkEnd && !hasEmptySide)) break;
      if (oldEnd > start || (oldEnd === start && hasEmptySide)) return null;
      shift += newCount - oldCount;
    }
    const mapped = start + shift;
    if (uniqueLineOffset(target, snippet) !== mapped) return null;
    traced.push({ snippet, start: mapped, count });
  }
  return traced;
}

async function firstParentGap(git, from, to) {
  if (from === to) return [];
  const history = await git(["rev-list", "--first-parent", "--parents", from, `^${to}`]);
  const parents = [];
  let commit = from;
  for (const row of history.split("\n")) {
    const [head, parent] = row.split(" ");
    if (head !== commit || !oid.test(parent)) return null;
    parents.push(parent);
    commit = parent;
  }
  return commit === to ? parents : null;
}

async function gapBlob(git, commit, file, pathBytes, expectedMode) {
  const output = await git(["--literal-pathspecs", "ls-tree", "--full-tree", "-z", commit, "--", file],
    { rawOutput: true });
  const [record, terminator, extra] = output.toString("latin1").split("\0");
  const tab = record.indexOf("\t");
  if (terminator !== "" || extra !== undefined || tab < 0 || record.slice(tab + 1) !== pathBytes) return null;
  const [mode, type, blob] = record.slice(0, tab).split(" ");
  return mode === expectedMode && type === "blob" && oid.test(blob) ? blob : null;
}

async function traceDevGap(git, next, after, entry, readGap, readText) {
  const parents = await readGap(next.commit, after);
  if (!parents) return null;
  if (!parents.length) return next.blob === entry.afterObject ? next.hunks : null;
  const pathBytes = Buffer.from(entry.path, "latin1");
  const file = pathBytes.toString("utf8");
  if (!Buffer.from(file).equals(pathBytes)) return null;
  let { blob, hunks } = next;
  // Endpoint blobs can hide an intervening replacement of the hunk's original
  // occurrence. Follow each first-parent state, including merge resolutions.
  for (const parent of parents) {
    const parentBlob = parent === after ? entry.afterObject : await gapBlob(git, parent, file, entry.path, entry.afterMode);
    if (!parentBlob) return null;
    hunks = await traceTextHunks(git, blob, parentBlob, hunks, readText);
    if (!hunks) return null;
    blob = parentBlob;
  }
  return hunks;
}

async function retainsIntegratedPaths(git, tree, effects) {
  const changed = new Map();
  for (const change of await devTreeDiff(git, effects.at(-1).after, tree)) {
    changed.set(change.path, changed.has(change.path) ? null : change);
  }
  if (!changed.size) return true;
  const texts = new Map();
  const readText = object => {
    if (!texts.has(object)) texts.set(object, devText(git, object));
    return texts.get(object);
  };
  const gaps = new Map();
  const readGap = (from, to) => {
    const key = `${from}:${to}`;
    if (!gaps.has(key)) gaps.set(key, firstParentGap(git, from, to));
    return gaps.get(key);
  };
  const tested = effects.at(-1).after;
  const textProofs = new Map();
  for (const { before, after } of effects.toReversed()) {
    for (const entry of await devTreeDiff(git, before, after)) {
      if (!changed.has(entry.path)
          || !(isEffectEntry(entry.beforeMode, entry.beforeObject) || isEffectEntry(entry.afterMode, entry.afterObject))) continue;
      const late = changed.get(entry.path);
      if (!late || !/^100(?:644|755)$/u.test(late.beforeMode)
          || ![late.afterMode, entry.beforeMode, entry.afterMode].every(mode => mode === late.beforeMode)) return false;
      const next = textProofs.get(entry.path) ?? {
        commit: tested, blob: late.beforeObject, hunks: await lateTextHunks(git, late, readText),
      };
      if (!next.hunks) return false;
      // Trace exact line positions through both the intervening dev edits and
      // the Task's own delta. A matching snippet from another position cannot
      // supply evidence for the late edit.
      const afterHunks = await traceDevGap(git, next, after, entry, readGap, readText);
      if (!afterHunks) return false;
      const beforeHunks = await traceTextHunks(git, entry.afterObject, entry.beforeObject, afterHunks, readText);
      if (!beforeHunks) return false;
      textProofs.set(entry.path, { commit: before, blob: entry.beforeObject, hunks: beforeHunks });
    }
  }
  return true;
}

async function isDevAncestor(git, before, after) {
  return before === await git(["merge-base", before, after], { acceptableExitCodes: [1] });
}

export async function verifyDevIntegrationReceipt(git, { head, resultCommit, results }) {
  const receipt = results.at(-1);
  if (!receipt?.operationId || receipt.resultCommit !== resultCommit || !oid.test(resultCommit) || !oid.test(receipt.devCommit)
      || !await isDevAncestor(git, receipt.devCommit, head) || !await isDevAncestor(git, resultCommit, receipt.devCommit)) {
    throw Object.assign(new Error("The current exact Integrate receipt is missing from dev history"),
      { code: "TASK_DEV_RESULT_MISSING" });
  }
  return { resultCommit, integrationOperationId: receipt.operationId };
}

async function devLogRecords(git, args) {
  const log = String(await git(["log", "--no-show-signature", "-z", "--format=%H%x00%s%x00%b", ...args]));
  const fields = log.split("\0").slice(0, -1);
  const records = [];
  for (let index = 0; index < fields.length; index += 3) {
    const [commit, subject, body] = fields.slice(index, index + 3);
    records.push({ commit, subject, body });
  }
  return records;
}

export async function devReleaseReverts(git, head) {
  const commits = await devLogRecords(git, ["--grep=^This reverts commit ", head, "--"]);
  return commits.flatMap(({ commit, subject, body }) => {
    const target = /^This reverts commit ([a-f0-9]{40})(?:\.|, reversing\nchanges made to [a-f0-9]{40}\.)$/mu.exec(body)?.[1];
    return target ? [{ commit, subject, target }] : [];
  });
}

export async function devReleaseTaskChanges(git, { branch, resultCommit, results, reverts }) {
  const branchHead = branch ? await git(["rev-parse", "--revs-only", `refs/heads/${branch}`]) : "";
  const newCommits = branchHead && branchHead !== resultCommit && await isDevAncestor(git, resultCommit, branchHead)
    ? (await devLogRecords(git, ["--reverse", "--topo-order", `${resultCommit}..${branchHead}`, "--"]))
      .map(({ commit, subject }) => ({ commit, subject }))
    : [];
  const integrations = results.filter(result => result.resultCommit === resultCommit && !result.alreadyIntegrated);
  // A no-op Integrate only observes dev; it does not supersede an explicit
  // revert of the result. Use the last receipt that actually integrated it.
  const since = integrations.at(-1)?.devCommit ?? resultCommit;
  const targets = new Set([resultCommit, ...integrations.map(result => result.devCommit)]);
  const devReverts = [];
  for (const revert of reverts) {
    if (targets.has(revert.target) && !await isDevAncestor(git, revert.commit, since)) devReverts.push(revert);
  }
  return { branch, branchHead: branchHead || null, newCommits, devReverts };
}

export async function verifyDevResult(git, { head, tree, resultCommit, results }) {
  const receipt = results.at(-1);
  if (receipt?.resultCommit !== resultCommit || await git(["merge-base", resultCommit, head]) !== resultCommit) {
    throw Object.assign(new Error("The current exact Integrate result is missing from dev"),
      { code: "TASK_DEV_RESULT_MISSING" });
  }
  const effects = await devResultEffects(git, { head, results });
  const latest = effects.at(-1);
  const verified = { resultCommit, integrationOperationId: receipt.operationId, devCommit: head, devTree: tree };
  // Later Integrates can incorporate intervening changes that prevent reversing
  // an earlier delta. Compare the tested tree entries without undoing those changes.
  const integrated = results.findLast(result => !result.alreadyIntegrated);
  if (effects.length > 1 && integrated?.devCommit === latest.after && integrated.resultCommit === resultCommit
      && await devTree(git, head) === tree
      && (latest.after === head || await retainsIntegratedPaths(git, tree, effects))) {
    return verified;
  }
  let base;
  if (effects.length === 1) base = latest.before;
  else if (latest) base = await removeDevResult(git, { head: latest.after, effects });
  else base = (await taskSourceProjection(git, { baseCommit: receipt.baseCommit, resultCommit }))?.base ?? receipt.baseCommit;
  if (await composeDevTrees(git, { base, head, incoming: latest?.after ?? resultCommit }) !== tree) {
    throw Object.assign(new Error("The tested integration is no longer represented in dev"),
      { code: "TASK_DEV_RESULT_MISSING" });
  }
  return verified;
}

export async function restoreDevResult(git, { head, deferred, resultCommit, sourceBase, resolveConflict }) {
  const tree = await composeDevTrees(git, {
    base: deferred.afterDevCommit, head, incoming: deferred.beforeDevCommit, resolveConflict,
  });
  const related = await git(["merge-base", deferred.resultCommit, resultCommit]);
  const base = related === deferred.resultCommit ? related : sourceBase;
  if (base === related) {
    return composeDevTrees(git, { base, head: tree, incoming: resultCommit, resolveConflict });
  }
  // A Task Rebase replaces its original commit IDs. Compare the old and new
  // source effects on the new base before applying the correction to dev.
  const priorTree = await composeDevTrees(git, {
    base: deferred.baseCommit, head: sourceBase, incoming: deferred.resultCommit, resolveConflict,
  });
  return composeDevTrees(git, { base: priorTree, head: tree, incoming: resultCommit, resolveConflict });
}
