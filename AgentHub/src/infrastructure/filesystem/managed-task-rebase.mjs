import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";

import { TaskRebaseRejectedError } from "../../domain/task-git-reference.mjs";
import { assertPlainIsolationPath } from "./preparation-git-isolation.mjs";
import { projectTaskSource } from "./task-source-projection.mjs";

const oid = /^[0-9a-f]{40}$/u;
const mainRef = "refs/heads/main";
const identity = "Agent Hub <agent-hub@local.invalid> 946684800 +0000";
const cleanStatus = ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"];
const recordPrefix = "refs/agent-hub/task-rebases/";
const operationMarkers = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer", "rebase-merge", "rebase-apply"];

export function taskRebaseRefPrefix(taskId, repositoryKey) {
  return recordPrefix + taskId + "/" + repositoryKey + "/";
}

export async function effectiveRebasedTaskBase(git, prefix, head, claimBase) {
  const values = String(await git(["for-each-ref", "--format=%(refname)", prefix + "results/"]))
    .split(/\r?\n/u).filter(Boolean);
  if (!values.length) return null;
  const records = new Map(values.map(ref => [ref.slice((prefix + "results/").length), ref]));
  const history = String(await git(["rev-list", "--first-parent", head, "--not", claimBase])).split(/\r?\n/u);
  for (const candidate of history) {
    if (!records.has(candidate)) continue;
    const ref = records.get(candidate);
    const base = String(await git(["rev-parse", ref + "^{commit}"]));
    if (await git(["merge-base", base, candidate]) !== base) {
      throw new Error("Managed rebase base is outside its result history");
    }
    return { base, ref };
  }
  return null;
}

function recordFile(root) {
  return path.join(root, "rebase.json");
}

async function load(root) {
  await assertPlainIsolationPath(root);
  const file = recordFile(root);
  const stat = await lstat(file).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Managed rebase journal is not a private file");
  return JSON.parse(await readFile(file, "utf8"));
}

function validateRecord(state, binding) {
  if (state.version !== 1 || JSON.stringify(state.binding) !== JSON.stringify(binding)
      || ![state.source, state.claimBase, state.previousBase, state.base, state.projected].every(value => oid.test(value))
      || (state.result && !oid.test(state.result))
      || (state.conflict && ![state.conflict.old, state.conflict.leftInput, state.conflict.rightInput,
        state.conflict.automaticTree].every(value => oid.test(value)))
      || !Object.entries(state.rewritten ?? {}).every(([old, rewritten]) => oid.test(old) && oid.test(rewritten))) {
    throw new Error("Managed rebase operation binding changed");
  }
}

async function save(root, state, lease) {
  await lease.assertOwned();
  const scratch = path.join(root, randomUUID() + ".tmp");
  await writeDurable(scratch, JSON.stringify(state) + "\n");
  try {
    await lease.assertOwned();
    await rename(scratch, recordFile(root));
  } finally {
    await rm(scratch, { force: true });
  }
}

async function writeDurable(file, bytes) {
  const handle = await open(file, "wx");
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function resolve(git, ref) {
  return String(await git(["rev-parse", "--verify", ref + "^{commit}"]));
}

async function optionalRef(git, ref) {
  const rows = String(await git(["for-each-ref", "--format=%(refname)%09%(objectname)", ref]));
  const match = rows.split("\n").map(row => row.split("\t")).find(([name]) => name === ref);
  if (!match) return null;
  if (!oid.test(match[1])) throw new Error("Managed rebase reference is malformed");
  return match[1];
}

function transaction(git, instructions) {
  return git(["update-ref", "--stdin"], { input: ["start", ...instructions, "prepare", "commit", ""].join("\n") });
}

async function synthetic(git, tree, parents, message) {
  const raw = ["tree " + tree, ...parents.map(parent => "parent " + parent),
    "author " + identity, "committer " + identity, "", message, ""].join("\n");
  return String(await git(["hash-object", "-t", "commit", "-w", "--stdin"], { input: raw }));
}

async function rewritten(git, tree, parents, source) {
  const original = await git(["cat-file", "commit", source], { rawOutput: true });
  const separator = original.indexOf("\n\n");
  if (separator <= 0) throw new Error("Task commit has no Git message boundary");
  const headers = original.subarray(0, separator).toString("utf8").split("\n")
    .filter(line => /^(author |committer |encoding )/u.test(line));
  if (headers.filter(line => line.startsWith("author ")).length !== 1
      || headers.filter(line => line.startsWith("committer ")).length !== 1) throw new Error("Task commit has invalid identity headers");
  const prefix = ["tree " + tree, ...parents.map(parent => "parent " + parent), ...headers, "", ""].join("\n");
  return String(await git(["hash-object", "-t", "commit", "-w", "--stdin"], {
    input: Buffer.concat([Buffer.from(prefix), original.subarray(separator + 2)]),
  }));
}

async function replayStep(git, old, before, left, project) {
  const base = await project(before);
  const source = await project(old);
  const raw = await git(["merge-tree", "--write-tree", "--name-only", "-z", "--merge-base=" + base, left, source],
    { acceptableExitCodes: [1], rawOutput: true });
  const output = String(raw);
  const [tree, ...entries] = output.split("\0");
  if (!oid.test(tree) || !output.endsWith("\0") || !Buffer.from(output).equals(raw)) {
    throw new Error("Managed rebase did not produce a complete UTF-8 Git result");
  }
  const messageStart = entries.indexOf("");
  const files = [...new Set(entries.slice(0, messageStart))];
  if (files.length === 0 && entries.slice(messageStart + 1).some(field => field.startsWith("CONFLICT"))) {
    throw new Error("Managed rebase has a Git conflict without resolvable index paths");
  }
  return { tree, files, base, source };
}

async function replay(state, { git, lease, root, conflictRoot, gitConflict, pinDraft }) {
  const cache = new Map();
  const project = commit => {
    if (!cache.has(commit)) cache.set(commit, projectTaskSource(git, commit).then(value => value ?? commit));
    return cache.get(commit);
  };
  const lines = String(await git(["rev-list", "--topo-order", "--reverse", "--parents",
    state.source, "--not", state.base])).split(/\r?\n/u).filter(Boolean);
  const remaining = new Set(lines.map(line => line.split(" ", 1)[0]));
  const mapped = commit => {
    if (Object.hasOwn(state.rewritten, commit)) return state.rewritten[commit];
    if (remaining.has(commit)) throw new Error("Task rebase graph is not in parent order");
    return state.projected;
  };
  for (const line of lines) {
    const [old, ...originalParents] = line.split(" ");
    if (Object.hasOwn(state.rewritten, old)) continue;
    if (!originalParents.length) throw new Error("Task rebase encountered an unrelated root");
    if (originalParents.length === 1 && await project(originalParents[0]) === old) {
      state.rewritten[old] = mapped(originalParents[0]);
    } else {
      const parents = [...new Set(originalParents.map(mapped))];
      const left = parents[0];
      let tree;
      if (state.conflict?.old === old) {
        tree = await readResolution(state.conflict, git, gitConflict(conflictRoot(state.conflict)));
        if (!tree) return false;
        state.conflict = null;
      } else {
        const step = await replayStep(git, old, originalParents[0], left, project);
        if (step.files.length) {
          const leftInput = await synthetic(git, await git(["rev-parse", left + "^{tree}"]), [step.base], "Hub rebase destination");
          const rightInput = await synthetic(git, await git(["rev-parse", step.source + "^{tree}"]), [step.base], "Hub rebase source");
          state.conflict = { old, leftInput, rightInput, automaticTree: step.tree, files: step.files };
          await pinDraft(await synthetic(git, step.tree, [...new Set([leftInput, rightInput, ...Object.values(state.rewritten)])],
            "Hub rebase conflict checkpoint"));
          await save(root, state, lease);
          const checkout = conflictRoot(state.conflict);
          await issueResolution(state.conflict, git, gitConflict(checkout), checkout);
          return false;
        }
        tree = step.tree;
      }
      state.rewritten[old] = parents.length === 1 && tree === await git(["rev-parse", left + "^{tree}"])
        ? left : await rewritten(git, tree, parents, old);
    }
    await save(root, state, lease);
  }
  state.result = mapped(state.source);
  await pinDraft(state.result);
  await save(root, state, lease);
  return true;
}

async function issueResolution(conflict, git, gitConflict, conflictRoot) {
  await assertPlainIsolationPath(conflictRoot);
  const existing = await git(["worktree", "list", "--porcelain", "-z"], { rawOutput: true });
  const listed = String(existing).split("\0").some(field => field.startsWith("worktree ")
    && path.relative(field.slice("worktree ".length), conflictRoot) === "");
  // Avoid the Windows Git child checkout that inherits an absolute GIT_DIR.
  if (!listed) await git(["worktree", "add", "--detach", "--no-checkout", "--", conflictRoot, conflict.leftInput]);
  if (await resolve(gitConflict, "HEAD") !== conflict.leftInput) throw new Error("Managed rebase checkout HEAD changed");
  const index = await gitConflict(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  const exists = await lstat(index).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!exists) {
    if ((await readdir(conflictRoot)).some(name => name !== ".git")) throw new Error("Uninitialized rebase checkout contains files");
    await gitConflict(["read-tree", "-m", "-u", conflict.leftInput]);
  }
  const merge = await gitConflict(["rev-parse", "-q", "--verify", "MERGE_HEAD"], { acceptableExitCodes: [1] });
  if (merge && merge !== conflict.rightInput) throw new Error("Managed rebase checkout has a different merge");
  if (!merge) {
    if (await gitConflict(cleanStatus)) throw new Error("Managed rebase checkout has unrelated changes");
    await gitConflict(["-c", "user.name=Agent Hub", "-c", "user.email=agent-hub@local.invalid",
      "merge", "--no-commit", "--no-ff", "--", conflict.rightInput], { acceptableExitCodes: [1] });
  }
}

async function readResolution(conflict, git, gitConflict) {
  if (await resolve(gitConflict, "HEAD") !== conflict.leftInput
      || await resolve(gitConflict, "MERGE_HEAD") !== conflict.rightInput) {
    throw new Error("Stage the resolution in the issued rebase checkout");
  }
  if (await gitConflict(["ls-files", "-u", "-z"])) return null;
  if (await gitConflict(["diff-files", "--name-only", "-z"])
      || await gitConflict(["ls-files", "--others", "--exclude-standard", "-z"])) {
    throw new Error("Stage all resolved files in the issued rebase checkout");
  }
  const tree = String(await gitConflict(["write-tree"]));
  const changed = String(await git(["diff-tree", "-r", "--no-commit-id", "--name-only", "-z",
    conflict.automaticTree, tree])).split("\0").filter(Boolean);
  if (changed.some(file => !conflict.files.includes(file))) throw new Error("Rebase resolution changes an automatic merge path");
  return tree;
}

function outcome(state, conflictRoot) {
  return {
    operationRequestId: state.binding.operationRequestId,
    status: state.status ?? (state.conflict ? "conflict" : state.worktreeDirty ? "worktree_dirty" : state.result ? "prepared" : "pending"),
    previousHead: state.source, previousBase: state.previousBase,
    baseCommit: state.base, projectedBase: state.projected,
    ...(state.result ? { headCommit: state.result } : {}),
    ...(state.blockingPath && !state.status ? { blockingPath: state.blockingPath } : {}),
    ...(state.conflict && !state.status ? { conflictRoot: conflictRoot(state.conflict), conflicts: state.conflict.files } : {}),
  };
}

async function ignoredCollision(gitTask, before, after) {
  const paths = args => gitTask(args, { rawOutput: true }).then(raw => {
    const text = String(raw);
    if (!Buffer.from(text).equals(raw)) throw new Error("Task worktree paths are not UTF-8");
    return text.split("\0").filter(Boolean);
  });
  const targets = await paths(["diff", "--name-only", "--no-renames", "--diff-filter=AMT", "-z", before, after, "--"]);
  if (!targets.length) return null;
  const ignored = await paths(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]);
  if (!ignored.length) return null;
  const ignoreCase = await gitTask(["config", "--bool", "core.ignorecase"], { acceptableExitCodes: [1] }) === "true";
  const pathKey = name => ignoreCase ? name.toLowerCase() : name;
  const ancestors = name => {
    const parents = [];
    for (let slash = name.lastIndexOf("/"); slash > 0; slash = name.lastIndexOf("/", slash - 1)) {
      parents.push(name.slice(0, slash));
    }
    return parents;
  };
  const destinations = new Set(targets.map(pathKey));
  const directories = new Set([...destinations].flatMap(ancestors));
  return ignored.find(file => {
    const name = pathKey(file);
    return destinations.has(name) || directories.has(name) || ancestors(name).some(parent => destinations.has(parent));
  }) ?? null;
}

async function assertNoGitOperation(gitTask) {
  const gitDir = await gitTask(["rev-parse", "--absolute-git-dir"]);
  for (const marker of operationMarkers) {
    const active = await lstat(path.join(gitDir, marker)).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (active) throw new TaskRebaseRejectedError("В рабочей копии задачи уже выполняется операция Git: " + marker);
  }
}

async function restoreMaterialization(state, { git, gitTask, branch }) {
  await assertNoGitOperation(gitTask);
  if (await gitTask(["symbolic-ref", "--quiet", "HEAD"]) !== branch || await resolve(gitTask, "HEAD") !== state.source) {
    throw new Error("Task HEAD changed during rebase materialization; staged files were preserved");
  }
  const current = await gitTask(["write-tree"]);
  if (current === await git(["rev-parse", state.source + "^{tree}"])) return;
  if (current !== await git(["rev-parse", state.result + "^{tree}"])
      || await gitTask(["diff-files", "--name-only", "-z"])) {
    throw new Error("Task worktree has new edits; staged files were preserved");
  }
  if (await ignoredCollision(gitTask, state.result, state.source)) {
    throw new Error("Task worktree has new ignored files; staged files were preserved");
  }
  await gitTask(["read-tree", "-m", "-u", state.result, state.source]);
}

// The Task namespace stores the durable result. Control requests may read or
// continue this exact record, but cannot create their own rebase inputs.
export async function runManagedTaskRebase({
  git, gitTask, gitConflict, lease, root, binding, baseRef,
  prefix, action, readPublishedMain, assertCurrent, withPublication,
}) {
  const branch = "refs/heads/" + binding.branch;
  const operationKey = createHash("sha256").update(binding.operationRequestId).digest("hex");
  const backupRef = prefix + "sources/" + operationKey;
  const completedRef = prefix + "completed/" + operationKey;
  const draftRef = prefix + "drafts/" + operationKey;
  const pinDraft = async commit => git(["update-ref", draftRef, commit, await optionalRef(git, draftRef) ?? "0".repeat(40)]);
  const conflictRoot = conflict => path.join(root, conflict.old.slice(0, 16));
  let state = await load(root);
  if (state) validateRecord(state, binding);
  if (!state) {
    if (action !== "start") throw new Error("Original managed rebase record is unavailable");
    await assertCurrent();
    await assertNoGitOperation(gitTask);
    const source = await resolve(gitTask, "HEAD");
    const claimBase = await resolve(git, baseRef);
    const publication = await readPublishedMain();
    const base = publication.main;
    if (await gitTask(["symbolic-ref", "--quiet", "HEAD"]) !== branch) throw new Error("Task branch changed before rebase");
    const previousBase = (await effectiveRebasedTaskBase(git, prefix, source, claimBase))?.base ?? claimBase;
    const common = await git(["merge-base", previousBase, base]);
    if (common !== previousBase || await git(["merge-base", previousBase, source]) !== previousBase) {
      throw new Error("Published main does not contain the exact previous Task base");
    }
    const projected = await projectTaskSource(git, base) ?? base;
    state = { version: 1, binding, source, claimBase, previousBase, base, projected, publication, rewritten: {} };
    await mkdir(root, { recursive: true });
    await save(root, state, lease);
  }
  if (state.status === "cancelled") return outcome(state, conflictRoot);
  const committed = await optionalRef(git, completedRef);
  if (committed) {
    if (state.result !== committed || await resolve(git, completedRef) !== state.result
        || await resolve(git, prefix + "results/" + state.result) !== state.base
        || await resolve(git, backupRef) !== state.source) throw new Error("Committed managed rebase evidence changed");
    if (state.status !== "succeeded") {
      state.status = "succeeded";
      await save(root, state, lease);
    }
    return outcome(state, conflictRoot);
  }
  if (state.status === "succeeded") throw new Error("Committed managed rebase receipt ref is missing");
  if (action === "read") return outcome(state, conflictRoot);
  if (action === "cancel") {
    if (state.materializing) await restoreMaterialization(state, { git, gitTask, branch });
    state.status = "cancelled";
    await save(root, state, lease);
    return outcome(state, conflictRoot);
  }

  const assertInputs = async () => {
    await assertCurrent();
    await assertNoGitOperation(gitTask);
    if (JSON.stringify(await readPublishedMain()) !== JSON.stringify(state.publication)
        || await resolve(git, baseRef) !== state.claimBase
        || await gitTask(["symbolic-ref", "--quiet", "HEAD"]) !== branch
        || await resolve(gitTask, "HEAD") !== state.source) throw new TaskRebaseRejectedError("Task HEAD or published main changed during rebase");
  };
  await assertInputs();
  const backup = await optionalRef(git, backupRef);
  if (!backup) {
    await transaction(git, ["verify " + branch + " " + state.source, "verify " + baseRef + " " + state.claimBase,
      "verify " + mainRef + " " + state.base, "create " + backupRef + " " + state.source]);
  } else if (backup !== state.source) throw new Error("Managed rebase backup changed");

  if (state.conflict) {
    const checkout = conflictRoot(state.conflict);
    await issueResolution(state.conflict, git, gitConflict(checkout), checkout);
  }
  if (!state.result && !await replay(state, { git, lease, root, conflictRoot, gitConflict, pinDraft })) {
    return outcome(state, conflictRoot);
  }
  return withPublication(async () => {
    await assertInputs();
    const status = await gitTask(cleanStatus);
    if (!state.materializing && status) {
      state.worktreeDirty = true;
      state.blockingPath = null;
      await save(root, state, lease);
      return outcome(state, conflictRoot);
    }
    const newTree = await git(["rev-parse", state.result + "^{tree}"]);
    if (await gitTask(["write-tree"]) !== newTree) {
      if (status) throw new Error("Task worktree has changed since rebase materialization");
      const collision = await ignoredCollision(gitTask, state.source, state.result);
      if (collision) {
        state.worktreeDirty = true;
        state.blockingPath = collision;
        state.materializing = false;
        await save(root, state, lease);
        return outcome(state, conflictRoot);
      }
      if (!state.materializing) {
        state.materializing = true;
        await save(root, state, lease);
      }
      await assertNoGitOperation(gitTask);
      await gitTask(["read-tree", "-m", "-u", state.source, state.result]);
    }
    if (await gitTask(["write-tree"]) !== newTree || await gitTask(["diff-files", "--name-only", "-z"])) {
      throw new Error("Task index and worktree do not match the prepared rebase");
    }
    try {
      await assertInputs();
      const ref = prefix + "results/" + state.result;
      const existing = await optionalRef(git, ref);
      if (existing && existing !== state.base) throw new Error("Managed rebase result already has a different base");
      await transaction(git, ["verify " + mainRef + " " + state.base, "verify " + baseRef + " " + state.claimBase,
        "update " + branch + " " + state.result + " " + state.source,
        "create " + completedRef + " " + state.result,
        "delete " + draftRef + " " + state.result,
        existing ? "verify " + ref + " " + existing : "create " + ref + " " + state.base]);
    } catch (error) {
      // A lost process response does not imply the atomic ref transaction failed.
      if (await optionalRef(git, completedRef) !== state.result) {
        await restoreMaterialization(state, { git, gitTask, branch });
        state.materializing = false;
        await save(root, state, lease);
        throw error;
      }
    }
    state.status = "succeeded";
    await save(root, state, lease);
    return outcome(state, conflictRoot);
  });
}
