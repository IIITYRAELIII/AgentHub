import { taskSourceProjection } from "./task-source-projection.mjs";

const oid = /^[a-f0-9]{40}$/u;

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

async function devTreeDiff(git, before, after, format) {
  const output = await git(["diff-tree", "--no-commit-id", "-r", "-t",
    format, "-z", "--no-renames", "--no-relative", "--ignore-submodules=none",
    "--no-ext-diff", "--no-textconv", "--no-color", before, after, "--"], { rawOutput: true });
  // Keep the Git path bytes distinct even for names that are invalid UTF-8.
  return output.toString("latin1").split("\0").slice(0, -1);
}

function integratedPaths(entries) {
  const files = new Set();
  const trees = new Set();
  const parents = new Set();
  for (let index = 0; index < entries.length; index += 2) {
    const modes = entries[index].slice(1, 14).split(" ");
    const path = entries[index + 1];
    if (modes.every(mode => mode === "040000" || mode === "000000")) trees.add(path);
    else files.add(path);
    const slash = path.lastIndexOf("/");
    if (slash !== -1) parents.add(path.slice(0, slash));
  }
  // Recursive diffs with -t list every changed ancestor. Keep terminal tree
  // entries (such as an empty subtree) without claiming siblings of changed files.
  return [...files, ...[...trees].filter(tree => !parents.has(tree))];
}

async function retainsIntegratedPaths(git, tree, effects) {
  const changed = new Set(await devTreeDiff(git, effects.at(-1).after, tree, "--name-only"));
  if (!changed.size) return true;
  for (const { before, after } of effects) {
    const entries = await devTreeDiff(git, before, after, "--raw");
    if (integratedPaths(entries).some(path => changed.has(path))) return false;
  }
  return true;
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
