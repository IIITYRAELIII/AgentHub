// Retained pre-cutover checkpoint data for recovery tests. The caller supplies
// the synthetic historical Git tree; this fixture performs no composition.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runTaskGitCommand } from "../../src/infrastructure/filesystem/task-git-workspace.mjs";

export async function retainLegacyPreparedCandidate({ candidate, baseCommit,
  planRevision, tasks, tree, parents }) {
  const root = await realpath(candidate.releaseRoot);
  const relative = path.relative(await realpath(os.tmpdir()), root);
  assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
  const git = (args, options = {}) => runTaskGitCommand(args, { ...options, cwd: root });
  assert.equal(await git(["rev-parse", `${tree}^{tree}`]), tree);
  const preReleaseHead = await git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit-tree", tree, ...parents.flatMap(parent => ["-p", parent]),
    "-m", "retained historical candidate fixture"]);
  const oldManifest = JSON.parse(await readFile(candidate.manifestFile, "utf8"));
  const { compositionPolicy, merges, cutover, ...identity } = oldManifest;
  const manifest = { ...identity, projectionPolicy: "task-net-ancestry-v2",
    planRevision, baseCommit, tasks };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestHash = createHash("sha256").update(manifestText).digest("hex");
  const manifestFile = path.join(path.dirname(candidate.manifestFile), `${manifestHash}.json`);
  await writeFile(manifestFile, manifestText, { encoding: "utf8", flag: "wx" });
  const checkpoint = { schemaVersion: 2, phase: "prepared", netProjectedTaskIds: tasks.map(t => t.taskId),
    planRevision, manifestHash, manifestFile, baseCommit, preReleaseHead,
    updatedAt: "2026-08-23T00:00:00.000Z" };
  const checkpointFile = path.join(path.dirname(path.dirname(candidate.manifestFile)), "checkpoint.json");
  await writeFile(checkpointFile, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
  await git(["update-ref", "refs/heads/PreRelease", preReleaseHead, candidate.preReleaseHead]);
  await git(["read-tree", "--reset", "-u", preReleaseHead]);
  return { ...candidate, ...checkpoint, checkpointFile, manifest, frozenTasks: tasks };
}

// Generate the old Git and SQLite originals for tests that exercise their
// retained readers. Current ordinary Accept has a separate dev workflow suite.
export function installLegacyAcceptFixture({ lifecycle, taskBoard, taskGitWorkspaces, releasePreflight, workspace }) {
  const legacyInvocation = new AsyncLocalStorage();
  const update = lifecycle.updateWorkflowStatus.bind(lifecycle);
  lifecycle.updateWorkflowStatus = options => legacyInvocation.run(options, () => update(options));
  const begin = taskBoard.beginLifecycleTransition.bind(taskBoard);
  taskBoard.beginLifecycleTransition = options => {
    if (legacyInvocation.getStore()?.status !== "awaiting_implementation") return begin(options);
    const { acceptInDev, ...historicalEvidence } = options.evidence ?? {};
    return begin({ ...options, evidence: Object.keys(historicalEvidence).length ? historicalEvidence : null });
  };
  taskGitWorkspaces.acceptDevResultOwned = async ({ taskId, projectRoot, reference, lease }) => {
    const original = legacyInvocation.getStore();
    assert.equal(original?.status, "awaiting_implementation");
    const { operationId, binding = {} } = original;
    const prior = taskBoard.task(taskId);
    return releasePreflight.prepareAwaitAcceptance({
      workspaceId: workspace.id, acceptingTask: { id: taskId, revision: prior.revision },
      projectRoot, lease, operationId, committedDev: !lease.repositoryLockKeys?.size,
      readAcceptedAwaitOutcome: id => taskBoard.lifecycleOutcome(id),
      async commitPrepared(prepared) {
        assert.equal(prepared.task.resultCommit, reference.resultCommit);
        await lease.assertOwned();
        await prepared.verifyNativeAwaitAuthority?.();
        const releaseCandidate = { status: "prepared", reason: "LiveIntegration includes the accepted result", planRevision: prepared.planRevision };
        const adviser = lifecycle.integrationVariableAdvisory;
        const candidate = prepared.releaseCandidates.find(item => item.repositoryRoot === projectRoot);
        const advisory = adviser && candidate ? { integrationAdvisory: {
          version: 1, advisoryOnly: true, taskId, operationId, stage: "PreRelease/Await",
          diagnostic: await adviser({ compositions: [{ repositoryRoot: candidate.releaseRoot, commit: candidate.preReleaseHead,
            expectedTree: candidate.tree, baselineCommit: candidate.advisoryBaselineCommit }], signal: lease.signal }),
        } } : {};
        let task;
        try {
          task = await taskBoard.commitWorkflowTransition({ operationId, gitReferences: [],
            replaceGitReferences: false, ...binding, evidence: { outcome: "accepted_existing_result",
              resultCommit: reference.resultCommit, releaseIntegration: prepared.task,
              ...(prepared.nativeAwaitProof ? { nativeAwaitProof: prepared.nativeAwaitProof } : {}),
              response: { releaseCandidate, ...advisory },
            },
          });
        } catch (error) {
          try {
            const outcome = taskBoard.lifecycleOutcome(operationId);
            if (outcome?.taskId !== taskId || outcome?.result?.evidence?.resultCommit !== reference.resultCommit) throw error;
            task = outcome.result.task;
          } catch (readback) {
            if (readback === error) throw error;
            throw Object.assign(new Error("Legacy Accept fixture outcome is unknown", { cause: readback }),
              { code: "AWAIT_ACCEPTANCE_UNKNOWN" });
          }
        }
        return { task, releaseIntegration: prepared.task, releaseCandidate, ...advisory };
      },
    });
  };
}
