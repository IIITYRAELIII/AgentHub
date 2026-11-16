import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { WorkspaceReleasePreflightService } from "../../src/application/workspace-release-preflight-service.mjs";
import { normalizedTaskSquashTransfer } from "../../src/domain/task-squash-transfer.mjs";
import { ReleaseGitWorkspaceService } from "../../src/infrastructure/filesystem/release-git-workspace.mjs";
import { createRepositoryProductionValidationAdapter } from "../../src/infrastructure/process/repository-production-validation.mjs";
import { preparationEnvelope } from "../helpers/release-preparation-envelope.mjs";
import { preparationHash } from "../../src/application/release-preparation-admission.mjs";
import { localSourceSelectionHash } from "../../src/domain/release-base-provenance.mjs";
import { measureTaskOperation, withTaskOperationTiming } from "../../src/infrastructure/process/task-operation-timing.mjs";

test("generation preflight emits fixed validation timings and preserves planner rejection", async () => {
  const f = localSourceFixture(), events = [];
  f.service.measureOperation = measureTaskOperation;
  f.service.releaseGitWorkspaces.prepareGeneration = async request => {
    await request.validateBeforeCommit();
    return f.candidate;
  };
  const original = { workspaceId: "workspace-1", operationId: "timed-release", generation: 4,
    taskIds: ["task-current"] };
  const result = await withTaskOperationTiming({ operationId: original.operationId, generation: 4,
    record: event => events.push(event) }, () => f.service.prepareOperationGeneration(original));
  assert.equal(result.releaseCandidates[0].baseCommit, f.p.sourceBaseCommit);
  for (const stage of ["release:planner", "release:publication", "release:primary-validation"]) {
    assert.ok(events.some(e => e.stage === stage && e.phase === "end" && e.outcome === "ok"), stage);
  }
  const refusal = new Error("private exact planner rejection");
  f.service.releasePlanner.plan = async () => { throw refusal; };
  await assert.rejects(withTaskOperationTiming({ operationId: original.operationId, generation: 5,
    record: event => events.push(event) }, () => f.service.prepareOperationGeneration({ ...original, generation: 5 })),
  error => error === refusal);
  assert.equal(events.find(e => e.generation === 5 && e.stage === "release:planner" && e.phase === "end").outcome, "error");
  assert.ok(!JSON.stringify(events).includes(refusal.message));
  assert.equal(events.filter(e => e.stage === "trace-summary").length, 2);
});
import { WorkspaceReleaseOperationAdapter } from "../../src/application/workspace-release-operation-adapter.mjs";
import { ReleaseOperationService } from "../../src/application/release-operation-service.mjs";
import { ReleaseOperationStore } from "../../src/infrastructure/persistence/release-operation-store.mjs";
import { HubMcpService } from "../../src/application/hub-mcp-service.mjs";
import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { mcpArgumentsHash } from "../../src/domain/mcp-arguments-hash.mjs";
import { taskOperationExecutionStorage } from "../../src/ports/task-operation-execution-context.mjs";

const execFileAsync = promisify(execFile);

function localSourceFixture() {
  const f = fixture({ planRevision: "local-plan", publishedRevision: "f".repeat(40) });
  const envelope = preparationEnvelope(f.projectRoot);
  envelope.planRevision = f.plan.revision;
  f.plan.ready = envelope.tasks.map(({ rowRevision, ...item }) => item);
  const publication = { repositories: [{ root: f.projectRoot, revision: "f".repeat(40) }] };
  envelope.publicationHash = preparationHash(publication);
  const repository = envelope.repositories[0];
  repository.approvedBaseCommit = "f".repeat(40);
  repository.localSourceBaseline = { schemaVersion: 1, kind: "installed-local-source-v1",
    publishedBaseCommit: "f".repeat(40), agreedMainCommit: "f".repeat(40), sourceBaseCommit: "c".repeat(40),
    compositionBaseCommit: "f".repeat(40),
    sourceBaseTree: "b".repeat(40), sourcePatchSha256: "d".repeat(64), installedReleaseId: "installed-repair",
    installedManifestSha256: "e".repeat(64), planRevision: f.plan.revision,
    selectionHash: localSourceSelectionHash(f.plan.ready) };
  const p = repository.localSourceBaseline;
  f.service.readPublicationState = async () => publication;
  f.service.taskGitWorkspaces.releaseBaseEvidence = async () => ({ baseCommit: p.agreedMainCommit, publishedBaseCommit: p.publishedBaseCommit });
  f.service.taskGitWorkspaces.releaseIntegrationEvidence = async () => ({ tasks: f.plan.ready });
  f.service.taskGitWorkspaces.withTaskLocks = async (_ids, operation) => operation({ assertOwned: async () => {} });
  f.service.taskGitWorkspaces.withTaskRepositoryRecoveryLock = async (_id, _root, lease, operation) => operation(lease);
  let verified = 0;
  f.service.releaseGitWorkspaces.validateLocalSourceBaseline = async request => {
    assert.equal(request.provenance.sourceBaseCommit, p.sourceBaseCommit);
    assert.equal(request.planRevision, f.plan.revision);
    assert.deepEqual(request.tasks, f.plan.ready);
    verified += 1;
    return { provenance: request.provenance };
  };
  const candidate = { repositoryRoot: f.projectRoot, releaseRoot: path.resolve("D:/release-clone"),
    checkpointPhase: "prepared", planRevision: f.plan.revision, baseCommit: p.compositionBaseCommit,
    preReleaseHead: "a".repeat(40), tree: "b".repeat(40), manifestHash: "d".repeat(64),
    manifest: { workspaceId: "workspace-1", planRevision: f.plan.revision,
      compositionPolicy: "main-selected-git-merge-v1", baseCommit: p.compositionBaseCommit,
      baseProvenance: p, tasks: f.plan.ready } };
  f.service.releaseGitWorkspaces.frozenCandidate = async () => candidate;
  f.service.releaseGitWorkspaces.assertPrimaryInvariant = async () => ({ projectRoot: f.projectRoot, headCommit: p.agreedMainCommit });
  f.service.releaseGitWorkspaces.inspectMainChanges = async () => ({ projectRoot: f.projectRoot,
    publishedRevision: p.publishedBaseCommit, localMain: p.agreedMainCommit, originMain: p.publishedBaseCommit,
    approvalRequired: false, approved: false });
  return { ...f, envelope, candidate, p, verified: () => verified };
}

test("reviewed-main recovery rechecks the sealed source and exact selection inside the existing Await boundary", async () => {
  const f = localSourceFixture();
  f.service.releaseGitWorkspaces.inspectMainChanges = async () => ({ projectRoot: f.projectRoot,
    publishedRevision: f.p.publishedBaseCommit, localMain: f.p.agreedMainCommit, originMain: f.p.agreedMainCommit,
    approvalRequired: false, approved: true });
  const approvedRepositories = [{ projectRoot: f.projectRoot, approvedLocalMainCommit: f.p.agreedMainCommit,
    approvedOriginMainCommit: f.p.agreedMainCommit }];
  let commitCount = 0;
  const result = await f.service.withReviewedMainRecovery({ workspaceId: "workspace-1", taskIds: f.plan.ready.map(t => t.taskId),
    approvedRepositories, commit: async (authority, validate) => {
      assert.equal(authority.preparedCandidates[0].commit, f.candidate.preReleaseHead);
      assert.deepEqual(authority.approvedRepositories, approvedRepositories);
      await validate(); commitCount++; return "committed";
    } });
  assert.equal(result, "committed"); assert.equal(commitCount, 1); assert.equal(f.verified(), 2);
  assert.deepEqual(f.locks, ["workspace-1"]);
  assert.equal(f.calls.some(([name]) => ["prepare-candidate", "prepare-dev"].includes(name)), false);
});

for (const drift of ["main", "selection", "manifest"]) test(`reviewed-main recovery refuses ${drift} drift after original readback`, async () => {
  const f = localSourceFixture(); let origin = f.p.agreedMainCommit;
  f.service.releaseGitWorkspaces.inspectMainChanges = async () => ({ projectRoot: f.projectRoot,
    publishedRevision: f.p.publishedBaseCommit, localMain: f.p.agreedMainCommit, originMain: origin,
    approvalRequired: false, approved: true });
  await assert.rejects(f.service.withReviewedMainRecovery({ workspaceId: "workspace-1", taskIds: f.plan.ready.map(t => t.taskId),
    approvedRepositories: [{ projectRoot: f.projectRoot, approvedLocalMainCommit: f.p.agreedMainCommit, approvedOriginMainCommit: origin }],
    commit: async (_authority, validate) => {
      if (drift === "main") origin = "a".repeat(40);
      if (drift === "selection") f.plan.revision = "new-plan";
      if (drift === "manifest") f.candidate.manifestHash = "a".repeat(64);
      await validate(); assert.fail("changed authority may not commit");
    } }), /stale|changed/u);
});

for (const localSource of [false, true]) for (const drift of [false, true]) {
  test(`reviewed-main recovery fences earlier repository after final prepared await (local=${localSource}, drift=${drift})`, async () => {
    const f = fixture({ publishedRevision: "f".repeat(40) });
    const roots = [f.projectRoot, path.resolve("D:/second-reviewed-repository")];
    const agreed = "a".repeat(40), changed = "b".repeat(40), published = "f".repeat(40);
    const origins = new Map(roots.map(root => [root, agreed]));
    f.plan.ready = roots.map((projectRoot, index) => ({ taskId: `selected-${index}`, taskRevision: 7,
      projectRoot, resultCommit: "c".repeat(40) }));
    f.service.readPublicationState = async () => ({ repositories: roots.map(root => ({ root, revision: published })) });
    f.service.taskGitWorkspaces.releaseIntegrationEvidence = async ({ tasks }) => ({ tasks });
    f.service.taskGitWorkspaces.releaseBaseEvidence = async () => ({ baseCommit: agreed, publishedBaseCommit: published });
    f.service.releaseGitWorkspaces.assertPrimaryInvariant = async () => ({});
    f.service.releaseGitWorkspaces.inspectMainChanges = async ({ projectRoot }) => ({ projectRoot,
      publishedRevision: published, localMain: agreed, originMain: origins.get(projectRoot), approved: true, approvalRequired: false });
    let checkpoints = 0, committed = 0;
    f.service.releaseGitWorkspaces.validateLocalSourceBaseline = async request => ({ provenance: request.provenance });
    f.service.releaseGitWorkspaces.frozenCandidate = async projectRoot => {
      checkpoints++;
      if (drift && checkpoints === 4) origins.set(roots[0], changed);
      const tasks = f.plan.ready.filter(task => task.projectRoot === projectRoot);
      const provenance = localSource ? { schemaVersion: 1, kind: "installed-local-source-v1",
        publishedBaseCommit: published, agreedMainCommit: agreed, sourceBaseCommit: "d".repeat(40),
        compositionBaseCommit: published,
        sourceBaseTree: "e".repeat(40), sourcePatchSha256: "e".repeat(64), installedReleaseId: "retained",
        installedManifestSha256: "e".repeat(64), planRevision: f.plan.revision,
        selectionHash: localSourceSelectionHash(tasks), approvedOriginMainCommit: agreed, adoptions: [] }
        : { schemaVersion: 1, kind: "explicit-reviewed-main-v1", publishedBaseCommit: published,
          approvedLocalMainCommit: agreed, approvedOriginMainCommit: agreed };
      return { planRevision: f.plan.revision, manifestHash: "e".repeat(64), preReleaseHead: "c".repeat(40),
        baseCommit: localSource ? provenance.compositionBaseCommit : agreed, manifest: { tasks, baseProvenance: provenance } };
    };
    const pending = f.service.withReviewedMainRecovery({ workspaceId: "workspace-1",
      taskIds: f.plan.ready.map(task => task.taskId), approvedRepositories: roots.map(projectRoot => ({ projectRoot,
        approvedLocalMainCommit: agreed, approvedOriginMainCommit: agreed })),
      commit: async (_authority, validate) => { await validate(); committed++; } });
    if (drift) { await assert.rejects(pending, /approval is stale/u); assert.equal(committed, 0); }
    else { await pending; assert.equal(committed, 1); }
  });
}

test("ordinary Await derives installed source with incoming or agreed-main origin and rechecks before Task CAS", async () => {
  for (const incoming of [true, false]) for (const drift of [false, true, "missing-authority"]) {
    const f = localSourceFixture();
    if (!incoming) f.p.agreedMainCommit = "a".repeat(40);
    const adoptions = incoming ? [{ taskId: "task-current", recordHash: "receipt" }] : [];
    f.service.taskGitWorkspaces.releaseBaseEvidence = async () => ({
      baseCommit: f.p.agreedMainCommit, publishedBaseCommit: f.p.publishedBaseCommit, adoptions,
    });
    let derived = 0;
    f.service.releaseGitWorkspaces.deriveInstalledLocalSourceBaselineForSelection = async request => {
      assert.equal(request.planRevision, f.plan.revision);
      assert.deepEqual(request.tasks, f.plan.ready);
      assert.deepEqual(request.adoptions, adoptions);
      derived++;
      return f.p;
    };
    let changed = false, committed = 0;
    const verify = f.service.releaseGitWorkspaces.validateLocalSourceBaseline;
    f.service.releaseGitWorkspaces.validateLocalSourceBaseline = async request => {
      if (changed) throw new Error("installed source authority changed");
      return verify(request);
    };
    f.service.releaseGitWorkspaces.prepareCandidate = async request => {
      assert.deepEqual(request.baseProvenance, f.p);
      assert.equal(request.approvedBaseCommit, f.p.publishedBaseCommit);
      await request.validateBeforeCommit();
      changed = drift;
      const candidate = { ...f.candidate, frozenTasks: f.plan.ready };
      if (drift === "missing-authority") delete candidate.manifest;
      else candidate.verifyNativeAwaitAuthority = request.validateBeforeCommit;
      await request.commitPrepared(candidate);
    };
    const operation = f.service.prepareAwaitAcceptance({ workspaceId: "workspace-1",
      acceptingTask: { id: "task-current" }, projectRoot: f.projectRoot, operationId: "ordinary-await",
      commitPrepared: async () => { committed++; return "accepted"; } });
    if (drift) await assert.rejects(operation,
      drift === "missing-authority" ? /authority recheck is unavailable/ : /authority changed/);
    else assert.equal(await operation, "accepted");
    assert.equal(derived, 1);
    assert.equal(committed, drift ? 0 : 1);
  }
});

test("installed local source preparation forwards exact baseline/review and rechecks before terminal", async () => {
  const f = localSourceFixture();
  const review = { requestId: "review-original", text: "Exact independent ACCEPT" };
  f.envelope.repositories[0].nativeResolutionReview = review;
  f.service.releaseGitWorkspaces.prepareCandidate = async request => {
    assert.equal(request.approvedBaseCommit, f.p.publishedBaseCommit);
    assert.deepEqual(request.baseProvenance, f.p);
    assert.deepEqual(request.nativeResolutionReview, review);
    await request.validateBeforeCommit();
    await request.commitPrepared(f.candidate);
  };
  const result = await f.service.prepareCurrentAwaitSet({ workspaceId: "workspace-1", envelope: f.envelope,
    requestId: "migration-original", argumentsHash: "a".repeat(64), validate: async () => {},
    commitPrepared: async value => ({ tasks: value.taskIds }) });
  assert.deepEqual(result.tasks, ["task-current"]);
  assert.ok(f.verified() >= 3);
});

test("manual public version survives the actual preflight generation boundary", async () => {
  const f = localSourceFixture();
  const calls = [];
  f.service.releaseGitWorkspaces.prepareGeneration = async request => {
    await request.validateBeforeCommit(); calls.push(request); return f.candidate;
  };
  const input = { workspaceId: "workspace-1", operationId: "version-original", generation: 1, taskIds: ["task-current"] };
  await f.service.prepareOperationGeneration({ ...input, releaseVersion: "3.7.9" });
  assert.equal(calls[0].releaseVersion, "3.7.9");
  await f.service.prepareOperationGeneration(input);
  assert.equal(Object.hasOwn(calls[1], "releaseVersion"), false);
});

test("two publication targets share one exact repository approval through generation preflight", async () => {
  const f = localSourceFixture();
  const captures = [];
  f.service.releaseGitWorkspaces.prepareGeneration = async request => {
    await request.validateBeforeCommit();
    captures.push(request);
    return { ...f.candidate, frozenTasks: f.plan.ready };
  };
  const adapter = new WorkspaceReleaseOperationAdapter({ releasePreflight: f.service,
    publication: { publish: async () => null, readback: async () => null },
    finalization: { finalize: async () => null } });
  const target = { kind: "agent-hub-publication", repositoryRoot: f.projectRoot,
    approvedLocalMainCommit: f.p.agreedMainCommit, approvedOriginMainCommit: f.p.publishedBaseCommit };
  const operation = { operationId: "same-two-target-original", workspaceId: "workspace-1", selectedResults: [],
    authorization: { taskIds: ["task-current"], fingerprint: "original", releaseVersion: "2.1.6",
      approvedTargets: [{ ...target, targetId: "public", environment: "github-release" },
        { ...target, targetId: "local", environment: "production", repositoryRoot: path.join(f.projectRoot, ".") }] } };
  const before = structuredClone(operation);
  const result = await adapter.compose({ operation, generation: 1 });
  assert.equal(captures.length, 1);
  assert.equal(captures[0].releaseVersion, "2.1.6");
  assert.equal(captures[0].approvedBaseCommit, f.p.publishedBaseCommit);
  assert.equal(result.candidates.length, 1);
  assert.deepEqual(result.selectedResults.map(item => item.taskId), ["task-current"]);
  assert.deepEqual(operation, before, "both target authorities and original input stay immutable");
});

test("failed before first capture resumes the same SQLite original with exact absence and prepared authority", async t => {
  const f = localSourceFixture();
  const root = await mkdtemp(path.join(os.tmpdir(), "first-uncaptured-original-"));
  const awaitOwner = new ReleaseGitWorkspaceService({ dataDir: root });
  f.service.releaseGitWorkspaces.withAwaitTransition = awaitOwner.withAwaitTransition.bind(awaitOwner);
  const bounded = operation => taskOperationExecutionStorage.run({
    signal: AbortSignal.timeout(15_000), assertExecuting() {},
  }, operation);
  const catalog = new WorkspaceCatalogStore({ databaseFile: path.join(root, "catalog.sqlite") });
  await catalog.load();
  const boardStore = new TaskBoardStore({ databaseFile: path.join(root, "catalog.sqlite") });
  t.after(async () => {
    boardStore.close(); catalog.close();
    await rm(root, { recursive: true, force: true });
  });
  const board = new TaskBoardService({ store: boardStore, workspaceCatalog: catalog });
  const workspace = catalog.createWorkspace({ name: "First compose recovery" });
  f.candidate.manifest.workspaceId = workspace.id;
  const rmStream = catalog.createStream({ workspaceId: workspace.id, name: "RM", settings: { releaseManager: true } });
  const otherStream = catalog.createStream({ workspaceId: workspace.id, name: "other RM", settings: { releaseManager: true } });
  catalog.bindThread({ provider: "codex", threadId: "rm-thread", streamId: rmStream.id });
  catalog.bindThread({ provider: "codex", threadId: "other-thread", streamId: otherStream.id });
  const store = new ReleaseOperationStore({ dataDir: root, idFactory: () => "uncaptured-original" });
  const absence = { kind: "uncaptured-first-generation-v1", operationId: "uncaptured-original", generation: 1,
    repositoryRoot: f.projectRoot, generationRoot: path.join(root, "generation"), identitySha256: "e".repeat(64) };
  let occupied = false, captures = 0, fixed = false;
  f.service.releaseGitWorkspaces.firstFrozenGeneration = async () => {
    if (occupied) throw new Error("First generation capture is occupied, partial or archived");
    return { binding: absence, candidate: null };
  };
  f.service.releaseGitWorkspaces.prepareGeneration = async request => {
    await request.validateBeforeCommit();
    assert.deepEqual(request.expectedAbsentGeneration, absence);
    assert.equal(request.releaseVersion, "2.1.6");
    captures++;
    return { ...f.candidate, frozenTasks: f.plan.ready };
  };
  const adapter = new WorkspaceReleaseOperationAdapter({ releasePreflight: f.service,
    publication: { publish: async () => null, readback: async () => null },
    finalization: { finalize: async () => null } });
  const service = new ReleaseOperationService({ store, ownerId: "test-owner", processAlive: pid => pid === process.pid,
    compose: input => fixed ? adapter.compose(input) : f.service.prepareOperationGeneration({
      workspaceId: input.operation.workspaceId, operationId: input.operation.operationId, generation: input.generation,
      taskIds: input.operation.authorization.taskIds, approvedRepositories: input.operation.authorization.approvedTargets
        .map(target => ({ projectRoot: target.repositoryRoot, approvedLocalMainCommit: target.approvedLocalMainCommit,
          approvedOriginMainCommit: target.approvedOriginMainCommit })) }),
    inspectFirstCompose: input => adapter.inspectFirstCompose(input),
    recoverFirstCompose: input => adapter.recoverFirstCompose(input),
    validate: async () => { throw Object.assign(new Error("stop before publication"), { code: "RELEASE_VALIDATION_FAILED" }); },
    publishTarget: () => assert.fail("no publication in this regression"),
    readTarget: async () => ({ status: "not_applied" }), finalize: () => assert.fail("no finalization") });
  const target = { kind: "agent-hub-publication", repositoryRoot: f.projectRoot,
    approvedLocalMainCommit: f.p.agreedMainCommit, approvedOriginMainCommit: f.p.publishedBaseCommit };
  const ack = service.start({ requestId: "same-original", workspaceId: workspace.id, streamId: rmStream.id, threadId: "rm-thread",
    authorization: { taskIds: ["task-current"], validationMode: "full", releaseVersion: "2.1.6",
      approvedTargets: [{ ...target, targetId: "public", environment: "github-release" },
        { ...target, targetId: "local", environment: "production" }] } });
  const failed = await service.drain(ack.operationId);
  assert.equal(failed.operation.state, "failed");
  assert.match(failed.operation.lastError.message, /duplicated or ambiguous/u);
  assert.equal(captures, 0);
  const before = structuredClone(failed);
  fixed = true;
  const request = { requestId: "same-original-recovery", expectedRevision: failed.operation.revision, expectedGeneration: 0 };
  assert.equal((await service.continue(ack.operationId, { ...request, expectedRevision: 1 })).reason, "stale-revision");
  occupied = true;
  await assert.rejects(bounded(() => service.continue(ack.operationId, request)), /occupied, partial or archived/u);
  assert.deepEqual(store.snapshot(ack.operationId), before);
  occupied = false;
  const conflicting = structuredClone(failed.operation);
  conflicting.authorization.approvedTargets[1].approvedOriginMainCommit = "c".repeat(40);
  await assert.rejects(adapter.inspectFirstCompose({ operation: conflicting, generation: 1 }), /conflicting repository approval/u);
  const foreignSelection = structuredClone(failed.operation);
  foreignSelection.authorization.taskIds.push("foreign-task");
  await assert.rejects(bounded(() => adapter.inspectFirstCompose({ operation: foreignSelection, generation: 1 })), /whole selection changed/u);
  const oldTree = f.candidate.tree;
  f.candidate.tree = "changed-before-admission";
  const preview = await bounded(() => adapter.inspectFirstCompose({ operation: failed.operation, generation: 1 }));
  f.candidate.tree = oldTree;
  await assert.rejects(bounded(() => adapter.recoverFirstCompose({ operation: failed.operation, generation: 1,
    recovery: { candidates: preview }, validateBeforeCommit: async () => {} })), /source or custody changed/u);
  assert.equal(captures, 0);
  const hub = new HubMcpService({ workspaceCatalog: catalog, taskBoard: board, taskLifecycle: {},
    workLog: { threadTurns: () => [] }, attachmentDirectory: path.join(root, "attachments"), secret: "synthetic-first-compose",
    releasePreflight: f.service, releaseCompleter: { completeRelease: () => assert.fail("no legacy completion") },
    releaseOperations: service, reconcilePendingOnStartup: false });
  const token = hub.contextToken({ provider: "codex", threadId: "rm-thread" });
  const args = { context_token: token, operation_id: ack.operationId, request_id: request.requestId,
    expected_revision: request.expectedRevision, expected_generation: 0 };
  catalog.beginMcpOperation({ requestId: request.requestId, workspaceId: workspace.id, streamId: rmStream.id,
    provider: "codex", threadId: "rm-thread", toolName: "hub_release_continue", argumentsHash: mcpArgumentsHash(args) });
  assert.equal(catalog.mcpOperation(request.requestId).status, "pending");
  await assert.rejects(hub.call("hub_release_continue", { ...args, expected_revision: 1 }), /another operation/u);
  await assert.rejects(hub.call("hub_release_continue", { ...args,
    context_token: hub.contextToken({ provider: "codex", threadId: "other-thread" }) }), /another operation/u);
  occupied = true;
  await assert.rejects(bounded(() => hub.call("hub_release_continue", args)), /occupied, partial or archived/u);
  assert.equal(catalog.mcpOperation(request.requestId).status, "unknown");
  const unknown = catalog.mcpOperation(request.requestId);
  assert.deepEqual(store.snapshot(ack.operationId), before);
  occupied = false;
  const completeUnknown = catalog.completeUnknownMcpOperation.bind(catalog);
  catalog.completeUnknownMcpOperation = () => { throw new Error("controlled lost durable acknowledgement"); };
  await assert.rejects(bounded(() => hub.call("hub_release_continue", args)), /receipt reconciliation is required/u);
  const capturedRecovery = store.get(ack.operationId).firstComposeRecovery;
  assert.equal(capturedRecovery.requestId, request.requestId);
  await service.drain(ack.operationId);
  catalog.completeUnknownMcpOperation = completeUnknown;
  const admitted = await bounded(() => hub.call("hub_release_continue", args));
  assert.equal(admitted.accepted, true);
  assert.equal(admitted.recovery, capturedRecovery.identitySha256);
  assert.equal(admitted.operatorReconciliation.kind, "failed-first-compose-owner-continuation-v1");
  assert.equal(admitted.operatorReconciliation.priorReceipt.error, unknown.error);
  assert.equal(catalog.mcpOperation(request.requestId).status, "succeeded");
  assert.deepEqual(await hub.call("hub_release_continue", args), admitted);
  const result = await service.drain(ack.operationId);
  assert.equal(result.operation.currentGeneration, 1);
  assert.equal(result.operation.waitReason.code, "validation_failed");
  assert.equal(captures, 1);
  assert.deepEqual(result.operation.authorization, before.operation.authorization);
  assert.deepEqual(result.receipts.find(item => item.stepId === "compose" && item.attempt === 1), before.receipts[0]);
  assert.equal(result.receipts.find(item => item.stepId === "compose" && item.attempt === 2).status, "applied");
  const lost = { ...args, request_id: "lost-recovery-ack" };
  catalog.beginMcpOperation({ requestId: lost.request_id, workspaceId: workspace.id, streamId: rmStream.id,
    provider: "codex", threadId: "rm-thread", toolName: "hub_release_continue", argumentsHash: mcpArgumentsHash(lost) });
  catalog.markMcpOperationUnknown(lost.request_id, new Error("foreign recovery request"));
  await assert.rejects(hub.call("hub_release_continue", lost), /durable recovery admission/u);
  assert.equal(catalog.mcpOperation(lost.request_id).status, "unknown");
  for (const changed of [
    { request_id: "ordinary-unknown", expected_generation: 1 },
    { request_id: "mixed-unknown", test_selection: { mode: "none", ids: [] } },
  ]) {
    const input = { ...args, ...changed };
    catalog.beginMcpOperation({ requestId: input.request_id, workspaceId: workspace.id, streamId: rmStream.id,
      provider: "codex", threadId: "rm-thread", toolName: "hub_release_continue", argumentsHash: mcpArgumentsHash(input) });
    catalog.markMcpOperationUnknown(input.request_id, new Error("unrelated unknown"));
    await assert.rejects(hub.call("hub_release_continue", input), /outcome is unknown/u);
    assert.equal(catalog.mcpOperation(input.request_id).status, "unknown");
  }
  assert.equal(captures, 1);
  const after = store.snapshot(ack.operationId);
  const readback = await service.reconcileFirstComposeContinuation(ack.operationId, request);
  assert.equal(readback.recovery, admitted.recovery);
  assert.deepEqual(store.snapshot(ack.operationId), after);
  await awaitOwner.withAwaitTransition(workspace.id, async () => {});
});

test("first compose preflight fences whole original bindings before recovery and retains artifact version", async () => {
  const f = localSourceFixture();
  const calls = [];
  const binding = { repositoryRoot: f.projectRoot, commit: "original-frozen", releaseVersion: "2.1.5",
    runtimeReleaseVersion: "2.1.5+build.29901174" };
  const candidate = { ...f.candidate, manifest: { ...f.candidate.manifest, taskIds: ["task-current"] } };
  let effects = 0;
  f.service.releaseGitWorkspaces.firstFrozenGeneration = async input => {
    calls.push(input);
    if (!input.inspectOnly) { await input.validateBeforeCommit(); effects++; }
    return { binding, candidate };
  };
  const input = { workspaceId: "workspace-1", operationId: "same-original", generation: 1,
    taskIds: ["task-current"], releaseVersion: "2.1.5", approvedRepositories: [{ projectRoot: f.projectRoot,
      approvedLocalMainCommit: f.p.agreedMainCommit, approvedOriginMainCommit: f.p.publishedBaseCommit }] };
  const preview = await f.service.firstOperationGeneration({ ...input, inspectOnly: true });
  assert.deepEqual(preview.releaseCandidates[0].binding, binding);
  await assert.rejects(f.service.firstOperationGeneration({ ...input, expectedBindings: [{ ...binding, commit: "changed" }] }), /binding changed/);
  await assert.rejects(f.service.firstOperationGeneration({ ...input, taskIds: ["extra-task"], expectedBindings: [binding] }), /whole selection/);
  assert.equal(effects, 0);
  let checks = 0;
  const recovered = await f.service.firstOperationGeneration({ ...input, expectedBindings: [binding],
    validateBeforeCommit: async () => { checks++; } });
  assert.equal(effects, 1);
  assert.equal(checks, 3);
  assert.equal(recovered.releaseCandidates[0], candidate);
  assert.deepEqual(calls.at(-1).expectedBinding, binding);
  const versions = [];
  f.service.releaseGitWorkspaces.prepareGeneration = async input => {
    await input.validateBeforeCommit(); versions.push(input); return f.candidate;
  };
  await f.service.prepareOperationGeneration({ workspaceId: "workspace-1", operationId: "same-original",
    generation: 2, taskIds: ["task-current"], frozenVersions: [binding] });
  assert.equal(versions[0].releaseVersion, binding.releaseVersion);
  assert.equal(versions[0].expectedRuntimeVersion, binding.runtimeReleaseVersion);
  await assert.rejects(f.service.prepareOperationGeneration({ workspaceId: "workspace-1", operationId: "same-original",
    generation: 3, taskIds: ["task-current"], frozenVersions: [binding], releaseVersion: "2.1.6" }), /version binding changed/);
  assert.equal(versions.length, 1);
});

test("installed local source generation reuses the sealed exact selection without changing agreed main", async () => {
  const f = localSourceFixture();
  let generationCalls = 0;
  f.service.releaseGitWorkspaces.prepareGeneration = async request => {
    generationCalls++;
    assert.equal(request.approvedBaseCommit, f.p.publishedBaseCommit);
    assert.equal(request.baseProvenance.agreedMainCommit, f.p.agreedMainCommit);
    await request.validateBeforeCommit();
    return f.candidate;
  };
  const result = await f.service.prepareOperationGeneration({ workspaceId: "workspace-1",
    operationId: "release-original", generation: 1, taskIds: ["task-current"] });
  assert.equal(result.releaseCandidates[0].baseCommit, f.p.publishedBaseCommit);
  f.candidate.manifest.tasks = [{ ...f.plan.ready[0], resultCommit: "0".repeat(40) }];
  await assert.rejects(f.service.prepareOperationGeneration({ workspaceId: "workspace-1",
    operationId: "release-other", generation: 1, taskIds: ["task-current"] }), { code: "RELEASE_PREPARED_CANDIDATE_STALE" });
  assert.equal(generationCalls, 1, "stale selection must refuse before another generation is captured");
});

test("stale prepared publication provenance remains a typed capture refusal with its original cause", async () => {
  const f = localSourceFixture();
  f.candidate.manifest.baseProvenance = { ...f.p, publishedBaseCommit: "0".repeat(40) };
  const before = structuredClone(f.candidate);
  f.service.releaseGitWorkspaces.prepareGeneration = () => assert.fail("stale provenance cannot capture a generation");
  const check = (error, capture) => {
    assert.match(error.message, /prepared PreRelease base provenance belongs to published/u);
    assert.ok(error.cause instanceof Error);
    assert.equal(error.message, `${error.cause.message} for ${f.projectRoot}`);
    assert.equal(error.code, capture ? "RELEASE_PREPARED_CANDIDATE_STALE" : undefined);
    return true;
  };
  await assert.rejects(f.service.prepareOperationGeneration({ workspaceId: "workspace-1",
    operationId: "release-original", generation: 1, taskIds: ["task-current"] }), error => check(error, true));
  await assert.rejects(f.service.preflight({ workspaceId: "workspace-1",
    expectedPlanRevision: f.plan.revision }), error => check(error, false));
  assert.deepEqual(f.candidate, before, "refusal must preserve the prepared holder and evidence");
});

test("stale prepared base refuses capture with a typed code and preserves ordinary preflight refusal", async () => {
  const f = localSourceFixture();
  f.candidate.baseCommit = "0".repeat(40);
  f.candidate.manifest.baseCommit = f.candidate.baseCommit;
  const before = structuredClone(f.candidate);
  f.service.releaseGitWorkspaces.prepareGeneration = () => assert.fail("stale base cannot capture a generation");
  const check = (error, capture) => {
    assert.match(error.message, /prepared PreRelease base does not match reviewed main/u);
    assert.equal(error.code, capture ? "RELEASE_PREPARED_CANDIDATE_STALE" : undefined);
    return true;
  };
  await assert.rejects(f.service.prepareOperationGeneration({ workspaceId: "workspace-1",
    operationId: "release-original", generation: 1, taskIds: ["task-current"] }), error => check(error, true));
  await assert.rejects(f.service.preflight({ workspaceId: "workspace-1",
    expectedPlanRevision: f.plan.revision }), error => check(error, false));
  assert.deepEqual(f.candidate, before);
});

test("installed local source preflight verifies the sealed source base rather than silently using main", async () => {
  const f = localSourceFixture();
  const result = await f.service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: f.plan.revision });
  assert.equal(result.releaseCandidates[0].baseCommit, f.p.publishedBaseCommit);
  assert.ok(f.verified() >= 1);
  assert.equal(f.calls.some(([name]) => name === "verify-upstream-adoption"), false);
});

test("PUBLIC ordinary Await without a private carry keeps agreed main separate from published composition", async () => {
  const f = fixture({ publishedRevision: "f".repeat(40) });
  const agreedMain = "a".repeat(40), published = "f".repeat(40);
  f.service.taskGitWorkspaces.releaseBaseEvidence = async () => ({ baseCommit: agreedMain, publishedBaseCommit: published });
  f.service.releaseGitWorkspaces.prepareCandidate = async request => {
    assert.equal(request.approvedBaseCommit, published);
    assert.equal(request.baseProvenance.agreedMainCommit, agreedMain);
    assert.equal(request.baseProvenance.compositionBaseCommit, published);
    await request.validateBeforeCommit();
    await request.commitPrepared({ repositoryRoot: request.projectRoot, frozenTasks: request.frozenTasks,
      planRevision: f.plan.revision, baseCommit: published,
      manifest: { tasks: request.frozenTasks, baseProvenance: request.baseProvenance } });
  };
  assert.equal(await f.service.prepareAwaitAcceptance({ workspaceId: "workspace-1", acceptingTask: { id: "task-1" },
    projectRoot: f.projectRoot, operationId: "published-only-await", commitPrepared: async () => "accepted" }), "accepted");
});

test("PUBLIC preflight and generation reject legacy installed-carry candidates without composing", async () => {
  const f = localSourceFixture();
  delete f.p.compositionBaseCommit;
  f.candidate.baseCommit = f.p.sourceBaseCommit;
  f.candidate.manifest.baseCommit = f.p.sourceBaseCommit;
  f.service.releaseGitWorkspaces.prepareGeneration = async () => assert.fail("legacy candidate may not reach generation effects");
  await assert.rejects(f.service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: f.plan.revision }), /operational only/u);
  await assert.rejects(f.service.prepareOperationGeneration({ workspaceId: "workspace-1",
    operationId: "legacy-prepared", generation: 1, taskIds: ["task-current"] }), /operational only/u);
  assert.equal(f.calls.some(([name]) => ["prepare-candidate", "prepare-generation", "prepare-dev"].includes(name)), false);
});

async function git(cwd, ...args) {
  return String((await execFileAsync("git", args, { cwd, windowsHide: true })).stdout).trim();
}

async function commit(cwd, message) {
  await git(cwd, "add", "-A");
  await git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

async function treeEntry(cwd, treeish, file) {
  const value = await git(cwd, "ls-tree", treeish, "--", file);
  if (!value) return null;
  const match = /^(\d{6}) blob ([0-9a-f]{40})\t/u.exec(value);
  assert.ok(match, `expected blob entry for ${treeish}:${file}`);
  return { mode: match[1], object: match[2] };
}

function exactProductionValidation({ workspaceId = "workspace-1", planRevision = "plan-1", repositories }) {
  return {
    status: "ready",
    workspaceId,
    planRevision,
    repositories: repositories.map((repository) => ({
      projectRoot: repository.projectRoot,
      headCommit: repository.headCommit,
      resultCommits: [...repository.resultCommits],
      taskIds: [...repository.taskIds],
      frozenTasks: [...repository.frozenTasks],
      candidateCommit: repository.frozenCandidate?.preReleaseHead ?? null,
      candidateTree: repository.frozenCandidate?.tree ?? null,
    })),
    check: { kind: "repository-owned-qa", id: "qa-check-1" },
  };
}

function originalReceipt(overrides = {}) {
  return {
    requestId: "releaseManager-bwm12-release-preflight-20260912-v1",
    workspaceId: "workspace-1",
    streamId: "releaseManager",
    provider: "codex",
    threadId: "thread-release-manager",
    toolName: "hub_release_preflight",
    argumentsHash: "preflight-args",
    expectedArgumentsHash: "preflight-args",
    status: "unknown",
    ...overrides,
  };
}

function fixture({
  planRevision = "plan-1", contourHead = "dev-head", rejectDev = null, rejectPrimary = null,
  publishedRevision = "published-head",
} = {}) {
  const calls = [];
  const locks = [];
  const projectRoot = path.resolve("D:/repo");
  const plan = {
    revision: planRevision,
    ready: [{ taskId: "task-1", taskRevision: 7, projectRoot, resultCommit: "task-result" }],
    blocked: [],
    conflicts: [],
  };
  const service = new WorkspaceReleasePreflightService({
    releasePlanner: {
      plan: async (workspaceId) => {
        calls.push(["plan", workspaceId]);
        return plan;
      },
    },
    taskGitWorkspaces: {
      releaseBaseEvidence: async ({ publishedBaseCommit }) => ({ publishedBaseCommit, baseCommit: "main-head" }),
      assertExplicitUpstreamAdoption: async (request) => {
        calls.push(["verify-upstream-adoption", request]);
        return { adoptedByResultCommit: null };
      },
      prepareDev: async (requestedProjectRoot) => {
        calls.push(["prepare-dev", requestedProjectRoot]);
        return {
          repositoryRoot: projectRoot,
          projectRoot: path.resolve("D:/dev-worktree"),
          branch: "dev",
          headCommit: "dev-head",
        };
      },
      verifyReleaseResultsInDev: async (request) => {
        calls.push(["verify-dev", request]);
        if (rejectDev) throw rejectDev;
        return {
          repositoryRoot: projectRoot,
          projectRoot: path.resolve("D:/dev-worktree"),
          branch: "dev",
          headCommit: "dev-head",
          resultCommits: ["task-result"],
        };
      },
      releaseIntegrationEvidence: async (request) => {
        calls.push(["release-integrations", request]);
        return {
          repositoryRoot: projectRoot,
          projectRoot: path.resolve("D:/dev-worktree"),
          branch: "dev",
          headCommit: "dev-head",
          tasks: [{
            taskId: "task-1",
            taskRevision: 7,
            resultCommit: "task-result",
            integrations: [{ commit: "integration-1", parent: "integration-parent", order: 1 }],
          }],
        };
      },
    },
    releaseGitWorkspaces: {
      deriveInstalledLocalSourceBaselineForSelection: async () => null,
      withAwaitTransition: async (workspaceId, operation) => {
        locks.push(workspaceId);
        return operation();
      },
      assertPrimaryInvariant: async (requestedProjectRoot, options) => {
        calls.push(["guard-primary", requestedProjectRoot, options]);
        if (rejectPrimary) throw rejectPrimary;
        return { projectRoot: requestedProjectRoot, branch: "refs/heads/main", headCommit: "main-head" };
      },
      inspectMainChanges: async (request) => {
        calls.push(["inspect-main", request]);
        return {
          projectRoot,
          publishedRevision,
          localMain: "main-head",
          originMain: "main-head",
          commits: [],
          changed: false,
          diverged: false,
          approved: false,
          approvalRequired: false,
        };
      },
      prepareCandidate: async (request) => {
        calls.push(["prepare-candidate", request]);
        return {
          repositoryRoot: request.projectRoot,
          releaseRoot: path.resolve("D:/release-clone"),
          preReleaseHead: "prerelease-head",
          manifestHash: "manifest-hash",
          primaryPreserved: true,
        };
      },
    },
    readPublicationState: async () => ({
      repositories: [{ root: projectRoot, revision: publishedRevision }],
    }),
    resolveReleaseValidationSource: async (repositories) => {
      calls.push(["resolve-contour", repositories]);
      return { kind: "workspace-release-pipeline", ...repositories[0], sourceRoot: path.resolve("D:/dev-worktree/AgentHub") };
    },
    refreshTestContour: async (request) => {
      calls.push(["refresh-contour", request]);
    },
    readTestContourStatus: async () => {
      calls.push(["read-contour"]);
      return {
        running: true,
        root: "D:/test-contour",
        source: { branch: "dev", headCommit: contourHead },
      };
    },
  });
  service.releaseGitWorkspaces.frozenCandidate = async (root) => {
    calls.push(["read-candidate", root]);
    return {
      repositoryRoot: projectRoot, releaseRoot: path.resolve("D:/release-clone"),
      checkpointPhase: "prepared", planRevision, baseCommit: "main-head",
      preReleaseHead: "prerelease-head", tree: "candidate-tree", manifestHash: "manifest-hash",
      manifest: { workspaceId: "workspace-1", planRevision, baseCommit: "main-head", tasks: plan.ready },
    };
  };
  return { calls, locks, plan, projectRoot, service };
}

for (const approvedMain of [false, true]) for (const drift of ["none", "plan", "publication", "member", "row", "base",
  ...(approvedMain ? ["approved-base", "origin"] : [])]) {
  test(`preparation-only ${approvedMain ? "reviewed-main " : ""}complete selection and ${drift} checks run through existing locks and terminal callback`, async () => {
    const { service, plan, projectRoot, calls } = fixture();
    const envelope = preparationEnvelope(projectRoot);
    const main = approvedMain ? "e".repeat(40) : "f".repeat(40);
    Object.assign(envelope.repositories[0], { approvedBaseCommit: drift === "approved-base" ? "0".repeat(40) : main,
      primaryMainCommit: main, originMainCommit: main });
    let currentOrigin = main;
    if (approvedMain) service.releaseGitWorkspaces.inspectMainChanges = async () => assert.fail("resume must not repeat main audit");

    plan.ready = envelope.tasks.map(({ rowRevision, ...item }) => item);
    const publication = { generation: "generation-1", repositories: [{ root: projectRoot, revision: "f".repeat(40) }] };
    envelope.publicationHash = preparationHash(publication);
    service.readPublicationState = async () => publication;
    service.taskGitWorkspaces.releaseIntegrationEvidence = async () => ({
      tasks: envelope.tasks.map(({ rowRevision, ...item }) => (
        drift === "base" ? { ...item, baseCommit: "0".repeat(40) } : item
      )),
    });
    service.taskGitWorkspaces.releaseBaseEvidence = async () => (
      { baseCommit: main, publishedBaseCommit: "f".repeat(40) }
    );
    const locks = [];
    service.releaseGitWorkspaces.withAwaitTransition = async (_workspaceId, operation) => {
      locks.push("await"); try { return await operation(); } finally { locks.pop(); }
    };
    service.taskGitWorkspaces.withTaskLocks = async (ids, operation) => {
      assert.deepEqual(ids, ["task-current"]); locks.push("tasks");
      try { return await operation({ assertOwned: async () => {} }); } finally { locks.pop(); }
    };
    service.taskGitWorkspaces.withTaskRepositoryRecoveryLock = async (_id, _root, lease, operation) => {
      locks.push("repository"); try { return await operation(lease); } finally { locks.pop(); }
    };
    let composed = 0;
    let terminal = 0;
    service.releaseGitWorkspaces.prepareCandidate = async (request) => {
      assert.deepEqual(locks, ["await", "tasks", "repository"]);
      composed += 1;
      assert.equal(request.preflightRequestId, "preparation-original");
      assert.equal(request.preparationGuard.approvedTree, envelope.repositories[0].approvedTree);
      assert.equal(request.approvedBaseCommit, main);
      if (approvedMain) {
        assert.equal(request.baseProvenance.approvedLocalMainCommit, main);
        assert.equal(request.baseProvenance.approvedOriginMainCommit, main);
      }
      if (drift === "origin") currentOrigin = "0".repeat(40);

      if (drift === "plan") plan.revision = "changed";
      if (drift === "publication") publication.generation = "changed";
      if (drift === "member") plan.ready.push({ ...plan.ready[0], taskId: "foreign" });
      await request.validateBeforeCommit();
      await request.commitPrepared({ repositoryRoot: projectRoot, tree: "7".repeat(40) });
    };
    let validations = 0;
    const operation = service.prepareCurrentAwaitSet({ workspaceId: "workspace-1", envelope,
      requestId: "preparation-original", argumentsHash: "a".repeat(64),
      validate: async () => {
        validations += 1;
        if (currentOrigin !== envelope.repositories[0].originMainCommit) throw new Error("origin pin changed");
        if (drift === "row" && validations > 1) throw new Error("selected row changed");
      },
      commitPrepared: async (candidate) => {
        assert.deepEqual(locks, ["await", "tasks", "repository"]);
        terminal += 1;
        assert.deepEqual(candidate.taskIds, ["task-current"]);
        return { original: "preparation-original" };
      } });
    if (drift === "none") assert.deepEqual(await operation, { original: "preparation-original" });
    else await assert.rejects(operation, /changed|agreed main/);
    assert.equal(composed, ["base", "approved-base"].includes(drift) ? 0 : 1);
    assert.equal(terminal, drift === "none" ? 1 : 0);
    assert.deepEqual(locks, []);
    assert.equal(calls.some(([name]) => ["refresh-contour", "resolve-contour", "production-validation"].includes(name)), false);
  });
}

test("release preflight preserves the Test-owned squash result revision for integration evidence", async () => {
  const { plan, projectRoot, service } = fixture();
  plan.ready[0].resultReleaseRevision = 6;
  plan.ready[0].squashTransfer = { proofHash: "proof-1" };
  service.taskGitWorkspaces.releaseIntegrationEvidence = async ({ tasks }) => {
    assert.equal(tasks[0].taskRevision, 7);
    assert.equal(tasks[0].resultReleaseRevision, 6);
    assert.deepEqual(tasks[0].squashTransfer, { proofHash: "proof-1" });
    return { tasks };
  };
  service.releaseGitWorkspaces.prepareCandidate = () => assert.fail("Await acceptance must not build PreRelease");

  const result = await service.validateAwaitAcceptance({
    workspaceId: "workspace-1",
    acceptingTask: { id: "task-1", revision: 6 },
    projectRoot,
  });
  assert.equal(result.planRevision, "plan-1");
  assert.equal(result.task.resultReleaseRevision, 6);
});

test("release preflight reuses prepared PreRelease without dev preparation or contour refresh", async () => {
  const { calls, locks, service } = fixture({ publishedRevision: "main-head" });
  const result = await service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "plan-1" });
  assert.deepEqual(calls.map(([name]) => name), [
    "plan", "inspect-main", "guard-primary", "read-candidate", "verify-upstream-adoption",
    "resolve-contour", "guard-primary", "read-candidate", "plan",
  ]);
  assert.deepEqual(locks, ["workspace-1"]);
  assert.equal(result.planRevision, "plan-1");
  assert.equal(result.testContour, undefined);
  assert.equal(result.repositories[0].headCommit, "prerelease-head");
  assert.equal(result.releaseCandidates[0].manifestHash, "manifest-hash");
  assert.equal(result.releaseCandidates[0].reused, true);
  assert.equal(result.status, "ready");
});

test("release preflight returns every post-publication main commit before side effects", async () => {
  const { calls, service } = fixture();
  service.releaseGitWorkspaces.inspectMainChanges = async (request) => {
    calls.push(["inspect-main", request]);
    return {
      projectRoot: request.projectRoot,
      publishedRevision: request.publishedRevision,
      localMain: "local-main",
      originMain: "origin-main",
      commits: [{ commit: "external-commit", subject: "external" }],
      changed: true,
      diverged: true,
      approved: false,
      approvalRequired: true,
    };
  };

  const result = await service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "plan-1" });

  assert.equal(result.status, "main_review_required");
  assert.equal(result.mainAudits[0].commits[0].commit, "external-commit");
  assert.deepEqual(calls.map(([name]) => name), ["plan", "inspect-main"]);
});

test("historical prepared candidate requires its retained adoption before preflight validation", async () => {
  const { calls, projectRoot, service } = fixture();
  service.releaseGitWorkspaces.inspectMainChanges = async (request) => {
    calls.push(["inspect-main", request]);
    return {
      projectRoot,
      publishedRevision: "published-head",
      localMain: "local-main",
      originMain: "approved-origin-main",
      commits: [{ commit: "approved-origin-main" }],
      changed: true,
      diverged: true,
      approved: true,
      approvalRequired: false,
    };
  };
  service.taskGitWorkspaces.assertExplicitUpstreamAdoption = async (request) => {
    calls.push(["verify-upstream-adoption", request]);
    throw new Error("approved upstream requires explicit adoption by a selected Task result and managed dev");
  };
  service.releaseGitWorkspaces.assertPrimaryInvariant = async (root, options) => {
    calls.push(["guard-primary", root, options]);
    return { projectRoot: root, headCommit: "local-main" };
  };

  await assert.rejects(service.preflight({
    workspaceId: "workspace-1",
    expectedPlanRevision: "plan-1",
    approvedRepositories: [{
      projectRoot,
      approvedLocalMainCommit: "local-main",
      approvedOriginMainCommit: "approved-origin-main",
    }],
  }), /requires explicit adoption by a selected Task/u);
  assert.deepEqual(calls.map(([name]) => name), ["plan", "inspect-main", "guard-primary", "read-candidate", "verify-upstream-adoption"]);
  const request = calls.find(([name]) => name === "verify-upstream-adoption")[1];
  assert.deepEqual(request.frozenTasks, [{
    taskId: "task-1",
    taskRevision: 7,
    taskNumber: null,
    projectRoot,
    branch: undefined,
    resultCommit: "task-result",
  }]);
  assert.equal("resultCommits" in request, false);
});

test("release preflight rejects an unscoped global publication baseline", async () => {
  const { calls, service } = fixture();
  service.readPublicationState = async () => ({ revision: "foreign-agent-hub-sha" });

  await assert.rejects(
    () => service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "plan-1" }),
    /repository-scoped publication evidence/u,
  );
  assert.deepEqual(calls.map(([name]) => name), ["plan"]);
});

test("release preflight reads a repository baseline appended from a local publisher receipt", async () => {
  const { calls, projectRoot, service } = fixture();
  service.readPublicationState = async () => ({
    revision: "legacy-unscoped-head",
    repositories: [{
      root: projectRoot,
      revision: "main-head",
      adoptedFrom: "local-publisher-receipt",
      publisher: { kind: "agent-hub-publication-receipt", runId: "publisher-run-1" },
    }],
  });

  const result = await service.preflight({
    workspaceId: "workspace-1",
    expectedPlanRevision: "plan-1",
  });

  assert.equal(result.status, "ready");
  assert.equal(calls.find(([name]) => name === "inspect-main")[1].publishedRevision, "main-head");
});

test("release preflight binds approved main commits to the selected repository", async () => {
  const LOCAL = "1".repeat(40);
  const ORIGIN = "2".repeat(40);
  const RESULT = "3".repeat(40);
  const RECORD = "4".repeat(40);
  const { calls, projectRoot, service } = fixture({ publishedRevision: LOCAL });
  const adoption = {
    taskId: "task-1", resultCommit: RESULT,
    recordRef: `refs/agent-hub/upstream-adoptions/task-1/repo-key/${RESULT}/${ORIGIN}`,
    recordHash: RECORD, adoptedCommit: ORIGIN, acceptedLocalMainCommit: LOCAL,
  };
  let provenance = null;
  let currentAdoption = adoption;
  service.taskGitWorkspaces.releaseBaseEvidence = async ({ publishedBaseCommit }) => ({
    publishedBaseCommit, baseCommit: ORIGIN, adoptions: [currentAdoption],
  });
  service.releaseGitWorkspaces.assertPrimaryInvariant = async () => ({ projectRoot, headCommit: LOCAL });
  const readCandidate = service.releaseGitWorkspaces.frozenCandidate;
  service.releaseGitWorkspaces.frozenCandidate = async (root) => {
    const candidate = await readCandidate(root);
    return { ...candidate, baseCommit: ORIGIN, manifest: {
      ...candidate.manifest, baseCommit: ORIGIN, ...(provenance ? { baseProvenance: provenance } : {}),
    } };
  };
  service.releaseGitWorkspaces.inspectMainChanges = async (request) => {
    calls.push(["inspect-main", request]);
    return {
      projectRoot: request.projectRoot,
      publishedRevision: request.publishedRevision,
      localMain: LOCAL,
      originMain: ORIGIN,
      commits: [{ commit: ORIGIN, subject: "external" }],
      changed: true,
      diverged: true,
      approved: request.approvedLocalMainCommit === LOCAL
        && request.approvedOriginMainCommit === ORIGIN,
      approvalRequired: request.approvedLocalMainCommit !== LOCAL
        || request.approvedOriginMainCommit !== ORIGIN,
    };
  };

  const stale = await service.preflight({
    workspaceId: "workspace-1",
    expectedPlanRevision: "plan-1",
    approvedRepositories: [{
      projectRoot,
      approvedLocalMainCommit: "5".repeat(40),
      approvedOriginMainCommit: ORIGIN,
    }],
  });
  assert.equal(stale.status, "main_review_required");
  assert.equal(stale.mainAudits[0].approvalRequired, true);

  await assert.rejects(
    () => service.preflight({
      workspaceId: "workspace-1",
      expectedPlanRevision: "plan-1",
      approvedRepositories: [{
        projectRoot: path.resolve("D:/other-repo"),
        approvedLocalMainCommit: LOCAL,
        approvedOriginMainCommit: ORIGIN,
      }],
    }),
    /unrelated repository/u,
  );

  const approval = {
    workspaceId: "workspace-1",
    expectedPlanRevision: "plan-1",
    approvedRepositories: [{
      projectRoot,
      approvedLocalMainCommit: LOCAL,
      approvedOriginMainCommit: ORIGIN,
    }],
  };
  // A later approved preflight cannot retroactively supply missing authority.
  await assert.rejects(() => service.preflight(approval), /without immutable provenance/u);

  provenance = {
    schemaVersion: 1, kind: "selected-task-adoption-v1",
    publishedBaseCommit: LOCAL, adoptedBaseCommit: ORIGIN, adoptions: [adoption],
  };
  const approved = await service.preflight(approval);
  assert.equal(approved.status, "ready");
  assert.equal(approved.mainAudits[0].approved, true);

  currentAdoption = { ...adoption, recordHash: "6".repeat(40) };
  await assert.rejects(() => service.preflight(approval), /selected Task adoption authority is stale/u);
  currentAdoption = adoption;
  provenance = { ...provenance, publishedBaseCommit: "7".repeat(40) };
  await assert.rejects(() => service.preflight(approval), /belongs to published/u);
});

test("release preflight requires repository-scoped top-level approvals for multi-repository plans", async () => {
  const repoA = path.resolve("D:/repo-a");
  const repoB = path.resolve("D:/repo-b");
  const commits = {
    "repo-a": { published: "a".repeat(40), local: "b".repeat(40), origin: "c".repeat(40) },
    "repo-b": { published: "d".repeat(40), local: "e".repeat(40), origin: "f".repeat(40) },
  };
  const ids = (projectRoot) => commits[path.basename(projectRoot)];
  const plan = {
    revision: "plan-1",
    ready: [
      { taskId: "task-a", taskRevision: 2, projectRoot: repoA, resultCommit: "result-a" },
      { taskId: "task-b", taskRevision: 3, projectRoot: repoB, resultCommit: "result-b" },
    ],
    blocked: [],
    conflicts: [],
  };
  const service = new WorkspaceReleasePreflightService({
    releasePlanner: { plan: async () => plan },
    taskGitWorkspaces: {
      assertExplicitUpstreamAdoption: async () => ({}),
      prepareDev: async (projectRoot) => ({ repositoryRoot: projectRoot, projectRoot, branch: "dev", headCommit: `dev-${path.basename(projectRoot)}` }),
      verifyReleaseResultsInDev: async ({ projectRoot, resultCommits }) => ({
        repositoryRoot: projectRoot, projectRoot, branch: "dev", headCommit: `dev-${path.basename(projectRoot)}`,
        resultCommits,
      }),
      releaseIntegrationEvidence: async ({ projectRoot, tasks }) => ({
        repositoryRoot: projectRoot,
        projectRoot,
        branch: "dev",
        headCommit: `dev-${path.basename(projectRoot)}`,
        tasks: tasks.map((task, order) => ({
          taskId: task.taskId,
          taskRevision: task.taskRevision,
          resultCommit: task.resultCommit,
          integrations: [{ commit: `integration-${task.taskId}`, parent: "parent", order }],
        })),
      }),
    },
    releaseGitWorkspaces: {
      withAwaitTransition: async (_workspaceId, operation) => operation(),
      assertPrimaryInvariant: async (projectRoot) => ({ projectRoot, branch: "refs/heads/main", headCommit: ids(projectRoot).local }),
      inspectMainChanges: async (request) => ({
        projectRoot: request.projectRoot,
        publishedRevision: request.publishedRevision,
        localMain: ids(request.projectRoot).local,
        originMain: ids(request.projectRoot).origin,
        commits: [{ commit: `commit-${path.basename(request.projectRoot)}` }],
        approvalRequired: false,
      }),
      prepareCandidate: async (request) => ({
        repositoryRoot: request.projectRoot,
        preReleaseHead: `pre-${path.basename(request.projectRoot)}`,
        manifestHash: `manifest-${path.basename(request.projectRoot)}`,
      }),
      frozenCandidate: async (projectRoot) => ({
        repositoryRoot: projectRoot,
        releaseRoot: path.join(projectRoot, "release"),
        checkpointPhase: "prepared",
        planRevision: "plan-1",
        baseCommit: ids(projectRoot).origin,
        preReleaseHead: `pre-${path.basename(projectRoot)}`,
        tree: `tree-${path.basename(projectRoot)}`,
        manifestHash: `manifest-${path.basename(projectRoot)}`,
        manifest: {
          workspaceId: "workspace-1",
          planRevision: "plan-1",
          baseCommit: ids(projectRoot).origin,
          baseProvenance: {
            schemaVersion: 1,
            kind: "explicit-reviewed-main-v1",
            publishedBaseCommit: ids(projectRoot).published,
            approvedLocalMainCommit: ids(projectRoot).local,
            approvedOriginMainCommit: ids(projectRoot).origin,
          },
          tasks: plan.ready
            .filter((task) => path.resolve(task.projectRoot) === path.resolve(projectRoot))
            .map((task) => ({
              taskId: task.taskId,
              taskRevision: task.taskRevision,
              resultCommit: task.resultCommit,
            })),
        },
      }),
    },
    readPublicationState: async () => ({
      repositories: [
        { root: repoA, revision: commits["repo-a"].published },
        { root: repoB, revision: commits["repo-b"].published },
      ],
    }),
    resolveReleaseValidationSource: async () => ({
      kind: "external-validation-required",
      reason: "non-AgentHub validation required",
    }),
    refreshTestContour: async () => assert.fail("multi-repository non-AgentHub preflight must not run AgentHub Test Contour"),
    readTestContourStatus: async () => assert.fail("multi-repository non-AgentHub preflight must not read AgentHub Test Contour"),
    validateProductionCandidate: async ({ workspaceId, planRevision, repositories }) => ({
      ...exactProductionValidation({ workspaceId, planRevision, repositories }),
      kind: "external",
    }),
  });

  await assert.rejects(
    () => service.preflight({
      workspaceId: "workspace-1",
      expectedPlanRevision: "plan-1",
      approvedLocalMainCommit: commits["repo-a"].local,
      approvedOriginMainCommit: commits["repo-a"].origin,
    }),
    /top-level approved release main commits/u,
  );

  const result = await service.preflight({
    workspaceId: "workspace-1",
    expectedPlanRevision: "plan-1",
    approvedRepositories: [
      { projectRoot: repoA, approvedLocalMainCommit: commits["repo-a"].local, approvedOriginMainCommit: commits["repo-a"].origin },
      { projectRoot: repoB, approvedLocalMainCommit: commits["repo-b"].local, approvedOriginMainCommit: commits["repo-b"].origin },
    ],
  });
  assert.equal(result.status, "ready");
  assert.equal(result.productionValidation.kind, "external");
  assert.deepEqual(result.mainAudits.map((audit) => audit.publishedRevision),
    [commits["repo-a"].published, commits["repo-b"].published]);
  assert.equal(result.releaseCandidates.length, 2);
});

test("release preflight rejects stale external production validation evidence", async () => {
  const repo = path.resolve("D:/android-repo");
  const plan = {
    revision: "plan-android",
    ready: [{ taskId: "task-android", taskRevision: 2, projectRoot: repo, resultCommit: "result-android" }],
    blocked: [],
    conflicts: [],
  };
  const service = new WorkspaceReleasePreflightService({
    releasePlanner: { plan: async () => plan },
    taskGitWorkspaces: {
      assertExplicitUpstreamAdoption: async () => ({}),
      prepareDev: async (projectRoot) => ({
        repositoryRoot: projectRoot, projectRoot, branch: "dev", headCommit: "dev-current",
      }),
      verifyReleaseResultsInDev: async ({ projectRoot, resultCommits }) => ({
        repositoryRoot: projectRoot, projectRoot, branch: "dev", headCommit: "dev-current", resultCommits,
      }),
      releaseIntegrationEvidence: async ({ projectRoot, tasks }) => ({
        repositoryRoot: projectRoot, projectRoot, branch: "dev", headCommit: "dev-current", tasks,
      }),
    },
    releaseGitWorkspaces: {
      withAwaitTransition: async (_workspaceId, operation) => operation(),
      assertPrimaryInvariant: async (projectRoot) => ({ projectRoot, branch: "refs/heads/main", headCommit: "main" }),
      inspectMainChanges: async (request) => ({ projectRoot: request.projectRoot, publishedRevision: request.publishedRevision, localMain: "main", originMain: "main", commits: [], approvalRequired: false }),
      prepareCandidate: async (request) => ({ repositoryRoot: request.projectRoot, preReleaseHead: "candidate", manifestHash: "manifest-android" }),
      frozenCandidate: async (projectRoot) => ({
        repositoryRoot: projectRoot,
        releaseRoot: path.join(projectRoot, "release"),
        checkpointPhase: "prepared",
        planRevision: "plan-android",
        baseCommit: "main",
        preReleaseHead: "candidate",
        tree: "tree-android",
        manifestHash: "manifest-android",
        manifest: {
          workspaceId: "workspace-1",
          planRevision: "plan-android",
          baseCommit: "main",
          tasks: [{ taskId: "task-android", taskRevision: 2, resultCommit: "result-android" }],
        },
      }),
    },
    readPublicationState: async () => ({ repositories: [{ root: repo, revision: "main" }] }),
    resolveReleaseValidationSource: async () => ({ kind: "external-validation-required", repositories: [{ projectRoot: repo }] }),
    refreshTestContour: async () => assert.fail("external validation must not refresh AgentHub contour"),
    readTestContourStatus: async () => assert.fail("external validation must not read AgentHub contour"),
    validateProductionCandidate: async ({ workspaceId, planRevision, repositories }) => ({
      ...exactProductionValidation({ workspaceId, planRevision, repositories }),
      repositories: [{ ...repositories[0], headCommit: "dev-stale" }],
    }),
  });

  await assert.rejects(
    () => service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "plan-android" }),
    /stale/u,
  );

  service.validateProductionCandidate = async ({ workspaceId, planRevision, repositories }) => ({
    ...exactProductionValidation({ workspaceId, planRevision, repositories }),
    repositories: [{ ...exactProductionValidation({ workspaceId, planRevision, repositories }).repositories[0], candidateCommit: "candidate-old" }],
  });
  await assert.rejects(
    () => service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "plan-android" }),
    /stale/u,
  );
});

async function realExternalValidationFixture(t, {
  afterValidation = null, beforePromotion = null, squash = false, reviewedMain = false, releaseNotes = false,
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-preflight-real-adapter-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = path.join(root, "origin.git");
  const primary = path.join(root, "primary");
  const dataDir = path.join(root, "data");
  await git(root, "init", "--bare", "--initial-branch=main", origin);
  await git(root, "clone", origin, primary);
  await git(primary, "config", "core.autocrlf", "false");
  await mkdir(path.join(primary, "AgentHub"), { recursive: true });
  await writeFile(path.join(primary, "AgentHub", "package.json"), "{}\n", "utf8");
  if (releaseNotes) {
    const metadata = { name: "agent-hub", version: "1.0.0" };
    await writeFile(path.join(primary, "AgentHub/package.json"), JSON.stringify(metadata));
    await writeFile(path.join(primary, "AgentHub/package-lock.json"), JSON.stringify({ ...metadata, packages: { "": metadata } }));
    await writeFile(path.join(primary, "CHANGELOG.md"), "# Published history\n\nPrevious release\n");
  }
  await writeFile(path.join(primary, "app.txt"), "base\n", "utf8");
  const base = await commit(primary, "base");
  await git(primary, "push", "-u", "origin", "main");
  let reviewedMainCommit = base;
  if (reviewedMain) {
    await writeFile(path.join(primary, "AgentHub", "reviewed-main.txt"), "reviewed upstream content\n", "utf8");
    reviewedMainCommit = await commit(primary, "reviewed main");
    await git(primary, "push", "origin", "main");
  }
  let sourceResult = null;
  if (squash) {
    const sourceRoot = path.join(root, "source");
    await git(primary, "worktree", "add", "-b", "HUB-real-source", sourceRoot, "main");
    t.after(() => git(primary, "worktree", "remove", "--force", sourceRoot).catch(() => {}));
    await writeFile(path.join(sourceRoot, "source.txt"), "source\n", "utf8");
    sourceResult = await commit(sourceRoot, "source result");
  }
  const taskRoot = path.join(root, "task");
  await git(primary, "worktree", "add", "-b", "HUB-real-adapter", taskRoot, "main");
  t.after(() => git(primary, "worktree", "remove", "--force", taskRoot).catch(() => {}));
  await writeFile(path.join(taskRoot, "app.txt"), "candidate\n", "utf8");
  if (squash) await writeFile(path.join(taskRoot, "source.txt"), "source\n", "utf8");
  const resultCommit = await commit(taskRoot, "task result");
  let integration = null;
  let squashTransfer = null;
  if (squash) {
    const devRoot = path.join(root, "dev");
    await git(primary, "worktree", "add", "-b", "dev-fixture", devRoot, "main");
    t.after(() => git(primary, "worktree", "remove", "--force", devRoot).catch(() => {}));
    await git(devRoot, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "merge", "--no-ff", "--no-edit", resultCommit);
    const integrationCommit = await git(devRoot, "rev-parse", "HEAD");
    const devAfterTree = await git(devRoot, "rev-parse", "HEAD^{tree}");
    integration = { commit: integrationCommit, parent: base, order: 1 };
    const appBaseline = await treeEntry(primary, base, "app.txt");
    const appResult = await treeEntry(primary, resultCommit, "app.txt");
    const sourceEntry = await treeEntry(primary, sourceResult, "source.txt");
    const survivorSourceEntry = await treeEntry(primary, resultCommit, "source.txt");
    squashTransfer = normalizedTaskSquashTransfer({
      version: 1,
      kind: "task-squash-transfer-v1",
      survivor: {
        taskId: "task-real", revision: 5, releaseRevision: 4,
        resultCommit, baseCommit: base, branch: "HUB-real-adapter",
      },
      source: {
        taskId: "task-source", revision: 3, releaseRevision: 3,
        resultCommit: sourceResult, baseCommit: base, branch: "HUB-real-source",
      },
      projectRoot: primary,
      previousResultCommit: base,
      baselineResultCommit: base,
      devBeforeCommit: base,
      devAfterTree,
      sourceWitnesses: [{
        path: "source.txt", source: sourceEntry, survivor: survivorSourceEntry,
        disposition: "preserved",
      }],
      ownerWitnesses: [{
        path: "app.txt", baseline: appBaseline, beforeDev: appBaseline,
        newResult: appResult, afterDev: appResult, disposition: "applied",
      }, {
        path: "source.txt", baseline: null, beforeDev: null,
        newResult: survivorSourceEntry, afterDev: survivorSourceEntry, disposition: "applied",
      }],
      authority: {
        workspaceId: "workspace-1", streamId: "release", provider: "codex",
        threadId: "thread", proofRequestId: "real-preflight-squash-proof",
      },
      integrationCommit,
    });
  }
  const releaseGitWorkspaces = new ReleaseGitWorkspaceService({ dataDir });
  if (beforePromotion) {
    const prepare = releaseGitWorkspaces.prepareCandidate.bind(releaseGitWorkspaces);
    releaseGitWorkspaces.prepareCandidate = request => prepare({ ...request,
      validateBeforeCommit: async () => {
        await request.validateBeforeCommit?.();
        await beforePromotion({ root, primary, origin, dataDir, reviewedMainCommit, releaseGitWorkspaces });
      } });
  }
  let validationCalls = 0;
  let integrationEvidence = null;
  const plan = {
    revision: "plan-real-adapter",
    ready: [{
      taskId: "task-real", taskRevision: squash ? 6 : 2, projectRoot: primary, resultCommit,
      ...(squash ? { resultReleaseRevision: 5, squashTransfer } : {}),
    }],
    blocked: [],
    conflicts: [],
  };
  const service = new WorkspaceReleasePreflightService({
    releasePlanner: { plan: async () => plan },
    taskGitWorkspaces: {
      assertExplicitUpstreamAdoption: async () => ({}),
      prepareDev: async (projectRoot) => ({
        repositoryRoot: projectRoot,
        projectRoot,
        branch: "dev",
        headCommit: resultCommit,
      }),
      verifyReleaseResultsInDev: async ({ projectRoot, resultCommits }) => ({
        repositoryRoot: projectRoot,
        projectRoot,
        branch: "dev",
        headCommit: resultCommit,
        resultCommits,
      }),
      releaseIntegrationEvidence: async ({ projectRoot, tasks }) => {
        integrationEvidence = {
          repositoryRoot: projectRoot,
          projectRoot,
          branch: "dev",
          headCommit: resultCommit,
          tasks: tasks.map((task) => ({
            ...task,
            baseCommit: base,
            integrations: integration ? [integration] : [],
          })),
        };
        return integrationEvidence;
      },
      releaseBaseEvidence: async ({ publishedBaseCommit }) => ({
        publishedBaseCommit, baseCommit: await git(primary, "rev-parse", "refs/heads/main"),
      }),
    },
    releaseGitWorkspaces,
    readPublicationState: async () => ({ repositories: [{ root: primary, revision: base }] }),
    resolveReleaseValidationSource: async () => ({ kind: "external-validation-required", reason: "fixture external QA" }),
    refreshTestContour: async () => assert.fail("external fixture must not refresh AgentHub contour"),
    readTestContourStatus: async () => assert.fail("external fixture must not read AgentHub contour"),
    validateProductionCandidate: async (request) => {
      const result = await createRepositoryProductionValidationAdapter({
        dataDir: path.join(dataDir, "validation"),
        policies: [{
          enabled: true,
          projectRoot: primary,
          check: {
            kind: "fixture-qa",
            id: "real-frozen-candidate",
            commands: [{ command: "git", args: ["rev-parse", "HEAD"] }],
            artifacts: ["app.txt"],
          },
        }],
      })(request);
      validationCalls += 1;
      await afterValidation?.({ root, primary, dataDir, releaseGitWorkspaces, result, validationCalls, base, resultCommit });
      return result;
    },
  });
  if (reviewedMain) {
    await service.prepareReviewedAwaitSet({
      workspaceId: "workspace-1",
      approvedLocalMainCommit: reviewedMainCommit,
      approvedOriginMainCommit: reviewedMainCommit,
    });
  } else await service.prepareAwaitSet({ workspaceId: "workspace-1" });
  return {
    root, primary, dataDir, base, reviewedMainCommit, resultCommit, squashTransfer,
    integrationEvidence, releaseGitWorkspaces, service, plan,
  };
}

function preparedNotesAdapter(f) {
  return new WorkspaceReleaseOperationAdapter({ releasePreflight: f.service,
    publication: { publish: () => assert.fail("no publication"), readback: () => assert.fail("no publication readback") },
    finalization: { finalize: () => assert.fail("no finalization") } });
}

function notesMetadata(sourcePath, bytes) {
  const digest = value => createHash("sha256").update(value).digest("hex");
  return { sourcePath, byteLength: bytes.length, rawSha256: digest(bytes),
    canonicalSha256: digest(bytes.toString("utf8").replace(/\r\n/gu, "\n")) };
}

async function preparedNotesFixture(t) {
  const f = await realExternalValidationFixture(t, { releaseNotes: true });
  const prepared = await f.releaseGitWorkspaces.frozenCandidate(f.primary);
  const history = await readFile(path.join(prepared.releaseRoot, "CHANGELOG.md"));
  const notes = Buffer.concat([Buffer.from("# Consolidated selected release\r\n\r\n"), history]);
  const file = path.join(prepared.releaseRoot, "CHANGELOG.md");
  await writeFile(file, notes);
  const operation = { operationId: "prepared-notes-original", workspaceId: "workspace-1", selectedResults: [],
    authorization: { taskIds: ["task-real"], approvedTargets: [], fingerprint: "original",
      releaseMetadata: notesMetadata(file, notes) } };
  return { ...f, prepared, history, notes, file, operation, adapter: preparedNotesAdapter(f) };
}

test("verified dirty prepared notes traverse the real adapter preflight capture and freeze", async t => {
  const f = await preparedNotesFixture(t);
  const checkpoint = await readFile(f.prepared.checkpointFile);
  const manifest = await readFile(f.prepared.manifestFile);
  const original = structuredClone(f.operation);
  const composed = await f.adapter.compose({ operation: f.operation, generation: 1 });
  assert.equal(composed.candidates.length, 1);
  const captured = composed.candidates[0];
  assert.equal(JSON.parse(await readFile(path.join(captured.releaseRoot, "..", "checkpoint.json"), "utf8")).phase, "frozen");
  assert.equal(await git(captured.releaseRoot, "symbolic-ref", "--short", "HEAD"), "main");
  assert.equal(captured.manifest.preparedCandidate.commit, f.prepared.preReleaseHead);
  assert.equal(captured.manifest.preparedCandidate.tree, f.prepared.tree);
  assert.deepEqual(captured.manifest.tasks, f.prepared.manifest.tasks);
  assert.deepEqual(await readFile(path.join(captured.releaseRoot, "CHANGELOG.md")), f.notes);
  assert.ok(f.notes.subarray(-f.history.length).equals(f.history));
  assert.equal(await git(captured.releaseRoot, "status", "--porcelain=v1"), "");
  assert.equal(await git(f.prepared.releaseRoot, "rev-parse", "HEAD"), f.prepared.preReleaseHead);
  assert.deepEqual(await readFile(f.prepared.checkpointFile), checkpoint);
  assert.deepEqual(await readFile(f.prepared.manifestFile), manifest);
  assert.deepEqual(await readFile(f.file), f.notes);
  assert.deepEqual(f.operation, original, "capture cannot replace original authorization or receipt identity");
  assert.equal(await git(f.primary, "rev-parse", "HEAD"), f.base);
  assert.equal(await git(f.primary, "status", "--porcelain=v1"), "");
});

test("prepared notes retain exact metadata source selection and strict default guards", async t => {
  const f = await preparedNotesFixture(t);
  const checkpoint = await readFile(f.prepared.checkpointFile);
  const compose = operation => f.adapter.compose({ operation, generation: 1 });
  for (const field of ["rawSha256", "canonicalSha256", "byteLength"]) {
    const changed = structuredClone(f.operation);
    changed.authorization.releaseMetadata[field] = field === "byteLength" ? f.notes.length + 1 : "0".repeat(64);
    await assert.rejects(compose(changed), /metadata artifact identity changed/u);
  }
  const missing = structuredClone(f.operation);
  delete missing.authorization.releaseMetadata;
  await assert.rejects(compose(missing), /exact clean PreRelease/u);
  await assert.rejects(f.service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: f.plan.revision }), /exact clean PreRelease/u);
  const foreign = path.join(f.root, "foreign-notes.md"), other = Buffer.from("foreign notes\n");
  await writeFile(foreign, other);
  const changed = structuredClone(f.operation);
  changed.authorization.releaseMetadata = notesMetadata(foreign, other);
  await assert.rejects(compose(changed), /exact clean PreRelease/u);
  // Valid retained artifact identity cannot authorize different physical source bytes.
  await writeFile(foreign, f.notes);
  changed.authorization.releaseMetadata = notesMetadata(foreign, f.notes);
  await writeFile(f.file, other);
  await assert.rejects(compose(changed), /exact clean PreRelease/u);
  await writeFile(f.file, f.notes);
  const extra = path.join(f.prepared.releaseRoot, "unbound.txt");
  await writeFile(extra, "unbound\n");
  await assert.rejects(compose(f.operation), /exact clean PreRelease/u);
  await rm(extra);
  await rm(f.file);
  // Windows junctions exercise the same non-following regular-file boundary
  // without requiring the machine's optional file-symlink privilege.
  await symlink(process.platform === "win32" ? f.root : foreign, f.file,
    process.platform === "win32" ? "junction" : "file");
  await assert.rejects(compose(changed), /exact clean PreRelease/u);
  await rm(f.file);
  await writeFile(f.file, f.notes);
  await git(f.prepared.releaseRoot, "checkout", "--detach", f.prepared.preReleaseHead);
  await assert.rejects(compose(f.operation), /exact clean PreRelease/u);
  await git(f.prepared.releaseRoot, "checkout", "PreRelease");
  await git(f.prepared.releaseRoot, "update-ref", "refs/heads/PreRelease", f.base);
  await assert.rejects(compose(f.operation), /prepared head/u);
  await git(f.prepared.releaseRoot, "update-ref", "refs/heads/PreRelease", f.prepared.preReleaseHead);
  const task = f.plan.ready[0];
  f.plan.ready[0] = { ...task, resultCommit: f.base };
  await assert.rejects(compose(f.operation), /accepted release plan/u);
  f.plan.ready[0] = task;
  assert.deepEqual(await readFile(f.prepared.checkpointFile), checkpoint);
  assert.deepEqual(await readFile(f.file), f.notes);
  assert.equal(await git(f.prepared.releaseRoot, "rev-parse", "HEAD"), f.prepared.preReleaseHead);
  assert.equal(await git(f.primary, "status", "--porcelain=v1"), "");
});

test("explicit reviewed-main prepare and preflight retain upstream content and exact authority", async (t) => {
  const {
    primary, base, reviewedMainCommit, service, releaseGitWorkspaces,
  } = await realExternalValidationFixture(t, { reviewedMain: true });
  const approval = {
    approvedLocalMainCommit: reviewedMainCommit,
    approvedOriginMainCommit: reviewedMainCommit,
  };
  const expectedProvenance = {
    schemaVersion: 1,
    kind: "agreed-main-native-git-v1",
    publishedBaseCommit: base,
    agreedMainCommit: reviewedMainCommit,
    ...approval,
  };
  const before = await releaseGitWorkspaces.frozenCandidate(primary);
  const serializedManifest = JSON.parse(await readFile(before.manifestFile, "utf8"));
  assert.equal(before.baseCommit, reviewedMainCommit);
  assert.deepEqual(serializedManifest.baseProvenance, expectedProvenance);
  assert.deepEqual(before.manifest.baseProvenance, expectedProvenance);
  assert.equal(await git(before.releaseRoot, "show", `${before.preReleaseHead}:AgentHub/reviewed-main.txt`),
    "reviewed upstream content");

  const result = await service.preflight({
    workspaceId: "workspace-1",
    expectedPlanRevision: "plan-real-adapter",
    ...approval,
  });
  assert.equal(result.status, "ready");
  assert.deepEqual(result.releaseCandidates[0].manifest.baseProvenance, expectedProvenance);

  const checkpointBytes = await readFile(before.checkpointFile);
  const checkpoint = JSON.parse(checkpointBytes.toString("utf8"));
  delete checkpoint.baseProvenance;
  await writeFile(before.checkpointFile, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
  await assert.rejects(
    () => releaseGitWorkspaces.frozenCandidate(primary),
    /provenance disagrees/u,
  );
  await writeFile(before.checkpointFile, checkpointBytes);

  await assert.rejects(
    () => service.prepareReviewedAwaitSet({
      workspaceId: "workspace-1",
      approvedLocalMainCommit: base,
      approvedOriginMainCommit: reviewedMainCommit,
    }),
    /stale/u,
  );
  assert.deepEqual(await releaseGitWorkspaces.frozenCandidate(primary), before);
});

test("release preflight reuses real prepared candidate readback with the repository validation adapter", async (t) => {
  const { primary, service, releaseGitWorkspaces } = await realExternalValidationFixture(t);
  const before = await releaseGitWorkspaces.frozenCandidate(primary);
  const checkpointBefore = await readFile(before.checkpointFile);
  service.releaseGitWorkspaces.prepareCandidate = () => assert.fail("preflight must not rebuild the prepared candidate");

  const result = await service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "plan-real-adapter" });

  assert.equal(result.status, "ready");
  assert.equal(result.productionValidation.repositories[0].candidateCommit, result.releaseCandidates[0].preReleaseHead);
  assert.equal(result.productionValidation.evidence[0].manifestHash, result.releaseCandidates[0].manifestHash);
  assert.equal(typeof result.productionValidation.evidence[0].evidenceHash, "string");
  assert.equal(await git(primary, "symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal(await git(primary, "status", "--porcelain=v1"), "");
  assert.deepEqual(await releaseGitWorkspaces.frozenCandidate(primary), before);
  assert.deepEqual(await readFile(before.checkpointFile), checkpointBefore);
});

test("reviewed native promotion rechecks changed origin inside its held Git owner", async t => {
  let witnessed;
  await assert.rejects(realExternalValidationFixture(t, { reviewedMain: true,
    beforePromotion: async current => {
      if (witnessed) return;
      witnessed = current;
      const writer = path.join(current.root, "origin-writer");
      await git(current.root, "clone", current.origin, writer);
      await writeFile(path.join(writer, "foreign.txt"), "unapproved origin change\n");
      await commit(writer, "origin moved after reviewed preparation");
      await git(writer, "push", "origin", "main");
    } }), /reviewed main authority changed/u);
  assert.ok(witnessed);
  assert.equal(await git(witnessed.primary, "rev-parse", "HEAD"), witnessed.reviewedMainCommit);
  const repositories = path.join(witnessed.dataDir, "release-repositories");
  const paths = await readdir(repositories);
  for (const key of paths) {
    const candidate = path.join(repositories, key, "repository");
    assert.equal(await git(candidate, "rev-parse", "HEAD"), witnessed.reviewedMainCommit);
  }
});

test("real plan through prepare and preflight preserves exact squash result release identity", async (t) => {
  const {
    primary, service, releaseGitWorkspaces, squashTransfer, integrationEvidence,
  } = await realExternalValidationFixture(t, {
    squash: true,
  });
  assert.equal(integrationEvidence.tasks[0].resultReleaseRevision, 5);
  assert.deepEqual(integrationEvidence.tasks[0].squashTransfer, squashTransfer);
  const candidate = await releaseGitWorkspaces.frozenCandidate(primary);
  const serializedManifest = JSON.parse(await readFile(candidate.manifestFile, "utf8"));
  assert.equal(serializedManifest.tasks[0].resultReleaseRevision, 5);
  assert.deepEqual(serializedManifest.tasks[0].squashTransfer, squashTransfer);
  assert.equal(candidate.manifest.tasks[0].resultReleaseRevision, 5);
  assert.deepEqual(candidate.manifest.tasks[0].squashTransfer, squashTransfer);

  const result = await service.preflight({
    workspaceId: "workspace-1",
    expectedPlanRevision: "plan-real-adapter",
  });
  assert.equal(result.status, "ready");
  assert.equal(result.productionValidation.repositories[0].frozenTasks[0].resultReleaseRevision, 5);
  assert.deepEqual(result.productionValidation.repositories[0].frozenTasks[0].squashTransfer,
    squashTransfer);

  const readCandidate = service.releaseGitWorkspaces.frozenCandidate.bind(service.releaseGitWorkspaces);
  for (const mutate of [
    (task) => { delete task.resultReleaseRevision; },
    (task) => { task.resultReleaseRevision += 1; },
    (task) => { delete task.squashTransfer; },
  ]) {
    service.releaseGitWorkspaces.frozenCandidate = async (projectRoot) => {
      const current = structuredClone(await readCandidate(projectRoot));
      mutate(current.manifest.tasks[0]);
      return current;
    };
    await assert.rejects(
      () => service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "plan-real-adapter" }),
      /prepared PreRelease does not match the accepted release plan/u,
    );
  }
});

test("release preflight rejects source candidate movement after external validation", async (t) => {
  const context = await realExternalValidationFixture(t, {
    afterValidation: async ({ releaseGitWorkspaces, primary, base }) => {
      const candidate = await releaseGitWorkspaces.frozenCandidate(primary);
      await git(candidate.releaseRoot, "checkout", "--detach", base);
    },
  });

  await assert.rejects(
    () => context.service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "plan-real-adapter" }),
    /frozen candidate|release checkpoint clone/u,
  );
  assert.equal(await git(context.primary, "symbolic-ref", "HEAD"), "refs/heads/main");
});

test("release preflight rejects primary movement after external validation", async (t) => {
  const context = await realExternalValidationFixture(t, {
    afterValidation: async ({ primary }) => {
      await git(primary, "checkout", "--detach", "HEAD");
    },
  });

  await assert.rejects(
    () => context.service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "plan-real-adapter" }),
    /primary Workspace invariant/u,
  );
});

test("release preflight requires external validation for repositories not covered by AgentHub contour", async () => {
  const repoHub = path.resolve("D:/agent-hub");
  const repoAndroid = path.resolve("D:/android");
  const plan = {
    revision: "plan-mixed",
    ready: [
      { taskId: "task-hub", taskRevision: 2, projectRoot: repoHub, resultCommit: "result-hub" },
      { taskId: "task-android", taskRevision: 3, projectRoot: repoAndroid, resultCommit: "result-android" },
    ],
    blocked: [],
    conflicts: [],
  };
  const repositories = new Map();
  const calls = [];
  const service = new WorkspaceReleasePreflightService({
    releasePlanner: { plan: async () => plan },
    taskGitWorkspaces: {
      assertExplicitUpstreamAdoption: async () => ({}),
      prepareDev: async (projectRoot) => {
        const prepared = {
          repositoryRoot: projectRoot,
          projectRoot: path.join(projectRoot, "dev"),
          branch: "dev",
          headCommit: projectRoot === repoHub ? "dev-hub" : "dev-android",
        };
        repositories.set(projectRoot, prepared);
        return prepared;
      },
      verifyReleaseResultsInDev: async ({ projectRoot, resultCommits }) => ({
        ...repositories.get(projectRoot), resultCommits,
      }),
      releaseIntegrationEvidence: async ({ projectRoot, tasks }) => ({
        ...repositories.get(projectRoot),
        tasks: tasks.map((task) => ({ ...task, integrations: [{ commit: `integration-${task.taskId}`, parent: "parent", order: 1 }] })),
      }),
    },
    releaseGitWorkspaces: {
      withAwaitTransition: async (_workspaceId, operation) => operation(),
      assertPrimaryInvariant: async (projectRoot) => ({ projectRoot, branch: "refs/heads/main", headCommit: "main" }),
      inspectMainChanges: async (request) => ({ projectRoot: request.projectRoot, publishedRevision: request.publishedRevision, localMain: "main", originMain: "main", commits: [], approvalRequired: false }),
      prepareCandidate: async (request) => ({
        repositoryRoot: request.projectRoot,
        preReleaseHead: `candidate-${path.basename(request.projectRoot)}`,
        manifestHash: `manifest-${path.basename(request.projectRoot)}`,
      }),
      frozenCandidate: async (projectRoot) => ({
        repositoryRoot: projectRoot,
        releaseRoot: path.join(projectRoot, "release"),
        checkpointPhase: "prepared",
        planRevision: "plan-mixed",
        baseCommit: "main",
        preReleaseHead: `candidate-${path.basename(projectRoot)}`,
        tree: `tree-${path.basename(projectRoot)}`,
        manifestHash: `manifest-${path.basename(projectRoot)}`,
        manifest: {
          workspaceId: "workspace-1",
          planRevision: "plan-mixed",
          baseCommit: "main",
          tasks: plan.ready
            .filter((task) => path.resolve(task.projectRoot) === path.resolve(projectRoot))
            .map((task) => ({
              taskId: task.taskId,
              taskRevision: task.taskRevision,
              resultCommit: task.resultCommit,
            })),
        },
      }),
    },
    readPublicationState: async () => ({
      repositories: [{ root: repoHub, revision: "main" }, { root: repoAndroid, revision: "main" }],
    }),
    resolveReleaseValidationSource: async (prepared) => ({ kind: "workspace-release-pipeline", ...prepared[0], sourceRoot: path.join(prepared[0].worktreeRoot, "AgentHub") }),
    refreshTestContour: async () => ({
      operationId: "mixed-contour",
      refreshOutcome: "refreshed",
      operation: {
        operationId: "mixed-contour",
        status: "ready",
        phase: "ready",
        releaseId: "release-mixed",
        source: { headCommit: "dev-hub" },
        target: { root: "D:/contour", contourId: "contour", port: 88, model: "codex" },
      },
    }),
    readTestContourStatus: async () => ({
      running: true,
      status: "ready",
      planned: false,
      root: "D:/contour",
      source: { headCommit: "dev-hub" },
      operation: {
        operationId: "mixed-contour", status: "ready", phase: "ready", releaseId: "release-mixed",
        source: { headCommit: "dev-hub" }, target: { root: "D:/contour", contourId: "contour", port: 88, model: "codex" },
      },
      state: { operationId: "mixed-contour", releaseId: "release-mixed", contourId: "contour", port: 88, model: "codex" },
      readback: { outcome: "exact", operation: {
        operationId: "mixed-contour", status: "ready", phase: "ready", releaseId: "release-mixed",
        source: { headCommit: "dev-hub" }, target: { root: "D:/contour", contourId: "contour", port: 88, model: "codex" },
      } },
    }),
    validateProductionCandidate: async ({ workspaceId, planRevision, repositories: requested }) => {
      calls.push(requested.map((repository) => ({
        projectRoot: repository.projectRoot,
        candidate: repository.frozenCandidate?.preReleaseHead,
      })));
      return exactProductionValidation({ workspaceId, planRevision, repositories: requested });
    },
  });

  const result = await service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "plan-mixed" });

  assert.deepEqual(calls, [[{ projectRoot: repoAndroid, candidate: "candidate-android" }]]);
  assert.equal(result.status, "ready");
  assert.equal(result.testContour, undefined);
  assert.equal(result.productionValidation.repositories[0].projectRoot, repoAndroid);
});

test("unrelated dev or contour state does not gate the prepared release", async () => {
  const { calls, service } = fixture({
    contourHead: "stale-head", rejectDev: new Error("unrelated dev work"), publishedRevision: "main-head",
  });
  service.taskGitWorkspaces.prepareDev = () => assert.fail("must not prepare dev");
  service.refreshTestContour = () => assert.fail("must not refresh contour");
  assert.equal((await service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "plan-1" })).status, "ready");
  assert.equal(calls.some(([name]) => name === "verify-dev" || name === "release-integrations"), false);
});

test("release preflight binds all side effects to the exact plan revision", async () => {
  const { calls, service } = fixture();
  await assert.rejects(
    () => service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "older-plan" }),
    /revision changed/u,
  );
  assert.deepEqual(calls.map(([name]) => name), ["plan"]);
});

test("release preflight stops before side effects when the registered primary is detached", async () => {
  const { calls, service } = fixture({ rejectPrimary: new Error("primary must remain attached to main") });
  await assert.rejects(
    () => service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "plan-1" }),
    /attached to main/u,
  );
  assert.deepEqual(calls.map(([name]) => name), ["plan", "inspect-main", "guard-primary"]);
});

test("Await refuses missing publication authority and changed base before committing acceptance", async () => {
  const { service } = fixture();
  const publication = service.readPublicationState;
  let committed = false;
  service.releaseGitWorkspaces.prepareCandidate = async (request) => {
    service.readPublicationState = async () => ({ repositories: [{ root: request.projectRoot, revision: "new-publication" }] });
    await request.validateBeforeCommit();
    committed = true;
  };
  service.readPublicationState = async () => null;
  await assert.rejects(service.prepareAwaitSet({ workspaceId: "workspace-1" }), /repository-scoped publication evidence/u);
  service.readPublicationState = publication;
  await assert.rejects(service.prepareAwaitSet({ workspaceId: "workspace-1" }), /accepted release base changed/u);
  assert.equal(committed, false);
});

test("explicit reviewed-main preparation requires pinned authority and rechecks it before promotion", async () => {
  const { projectRoot, service } = fixture();
  const approval = {
    approvedLocalMainCommit: "main-head",
    approvedOriginMainCommit: "main-head",
  };
  service.releaseGitWorkspaces.inspectMainChanges = async (request) => ({
    projectRoot,
    publishedRevision: request.publishedRevision,
    localMain: "main-head",
    originMain: "main-head",
    commits: [{ commit: "reviewed-change" }],
    changed: true,
    diverged: false,
    approved: request.approvedLocalMainCommit === "main-head"
      && request.approvedOriginMainCommit === "main-head",
    approvalRequired: request.approvedLocalMainCommit !== "main-head"
      || request.approvedOriginMainCommit !== "main-head",
  });
  let promoted = false;
  service.releaseGitWorkspaces.prepareCandidate = async (request) => {
    assert.equal(request.approvedBaseCommit, "main-head");
    assert.deepEqual(request.baseProvenance, {
      schemaVersion: 1,
      kind: "agreed-main-native-git-v1",
      publishedBaseCommit: "published-head",
      agreedMainCommit: "main-head",
      ...approval,
    });
    service.readPublicationState = async () => ({
      repositories: [{ root: projectRoot, revision: "changed-publication" }],
    });
    await request.validateBeforeCommit();
    promoted = true;
  };

  await assert.rejects(
    () => service.prepareReviewedAwaitSet({ workspaceId: "workspace-1", ...approval }),
    /published release base changed|accepted release base changed/u,
  );
  assert.equal(promoted, false);
});

test("explicit reviewed-main preparation rejects missing approval before candidate effects", async () => {
  const { projectRoot, service } = fixture();
  service.releaseGitWorkspaces.prepareCandidate = () => assert.fail("candidate effects must not start");
  const cases = [
    [{ workspaceId: "workspace-1" }, /missing approval/u],
    [{ workspaceId: "workspace-1", approvedLocalMainCommit: "main-head" }, /require both/u],
    [{
      workspaceId: "workspace-1",
      approvedRepositories: [
        { projectRoot, approvedLocalMainCommit: "main-head", approvedOriginMainCommit: "main-head" },
        { projectRoot, approvedLocalMainCommit: "main-head", approvedOriginMainCommit: "main-head" },
      ],
    }, /duplicated or ambiguous/u],
    [{
      workspaceId: "workspace-1",
      approvedRepositories: [{
        projectRoot: path.resolve("D:/unrelated"),
        approvedLocalMainCommit: "main-head",
        approvedOriginMainCommit: "main-head",
      }],
    }, /unrelated repository/u],
  ];
  for (const [request, expected] of cases) {
    await assert.rejects(() => service.prepareReviewedAwaitSet(request), expected);
  }
});

test("preflight rejects an approved reviewed-main base without its immutable provenance", async () => {
  const { service } = fixture();
  service.releaseGitWorkspaces.inspectMainChanges = async (request) => ({
    projectRoot: request.projectRoot,
    publishedRevision: request.publishedRevision,
    localMain: "main-head",
    originMain: "main-head",
    commits: [{ commit: "reviewed-change" }],
    changed: true,
    diverged: false,
    approved: true,
    approvalRequired: false,
  });
  await assert.rejects(
    () => service.preflight({
      workspaceId: "workspace-1",
      expectedPlanRevision: "plan-1",
      approvedLocalMainCommit: "main-head",
      approvedOriginMainCommit: "main-head",
    }),
    /advances base main-head beyond published published-head without immutable provenance/u,
  );
});

test("automatic Await preparation composes accepted code without running release preflight", async () => {
  const { calls, service } = fixture();
  const result = await service.prepareAwaitSet({ workspaceId: "workspace-1", preserveFrozen: true });
  assert.equal(result.releaseCandidates[0].preReleaseHead, "prerelease-head");
  assert.deepEqual(calls.map(([name]) => name), [
    "plan", "guard-primary", "release-integrations", "prepare-candidate", "plan",
  ]);
  assert.equal(calls.find(([name]) => name === "prepare-candidate")[1].preserveFrozen, true);
  assert.equal(calls.find(([name]) => name === "prepare-candidate")[1].approvedBaseCommit, "main-head");
});

test("prospective composition validation does not promote candidates or commit acceptance", async () => {
  const { service, projectRoot } = fixture();
  const before = { revision: "before", blocked: [], conflicts: [], ready: [] };
  const after = { ...before, revision: "prospective", ready: [
    { taskId: "task-1", taskRevision: 8, projectRoot, resultCommit: "result" },
  ] };
  const projection = { id: "task-1", revision: 7 };
  service.releasePlanner.plan = async (_id, options) => {
    if (options?.acceptingTask) {
      assert.deepEqual(options.acceptingTask, projection);
      return after;
    }
    return before;
  };
  service.releaseGitWorkspaces.prepareCandidate = () => assert.fail("must not promote PreRelease");
  const lease = { async assertOwned() {} };
  service.taskGitWorkspaces.releaseIntegrationEvidence = async (options) => {
    assert.equal(options.lease, lease);
    return { tasks: options.tasks };
  };
  let validations = 0;
  service.releaseGitWorkspaces.validateCandidate = async (options) => {
    validations += 1;
    assert.equal(options.planRevision, "prospective");
    assert.equal(options.approvedBaseCommit, "main-head");
    assert.equal(options.commitPrepared, undefined);
    await options.validateBeforeCommit();
    return { status: "validated", tree: "selected-tree", baseCommit: options.approvedBaseCommit };
  };
  const result = await service.prepareAwaitSet({ workspaceId: "workspace-1",
    acceptingTask: projection, validateOnly: true, lease });
  assert.equal(validations, 1);
  assert.equal(result.planRevision, "prospective");
  assert.deepEqual(result.taskIds, ["task-1"]);
  assert.equal(result.releaseCandidates[0].tree, "selected-tree");
  await assert.rejects(service.prepareAwaitSet({ workspaceId: "workspace-1", validateOnly: true,
    commitPrepared: () => assert.fail("must not commit") }), /cannot commit/);
});

for (const changed of ["plan", "base"]) test(`composition validation rejects ${changed} drift without acceptance`, async () => {
  const { service } = fixture();
  service.releaseGitWorkspaces.prepareCandidate = () => assert.fail("must not promote PreRelease");
  service.releaseGitWorkspaces.validateCandidate = async (options) => {
    if (changed === "plan") service.releasePlanner.plan = async () => ({ revision: "different" });
    else service.readPublicationState = async () => ({ repositories: [{ root: options.projectRoot, revision: "changed" }] });
    await options.validateBeforeCommit();
    assert.fail("drift must fail");
  };
  await assert.rejects(service.prepareAwaitSet({ workspaceId: "workspace-1", validateOnly: true }), /changed/);
});

for (const refusal of [null, "second-repository", "status-cas"]) {
  test(`prospective Await holds all candidate boundaries until status CAS (${refusal ?? "success"})`, async () => {
    const { service, projectRoot } = fixture();
    const roots = [projectRoot, path.resolve("D:/second-repository")];
    service.readPublicationState = async () => ({ repositories: roots.map((root) => ({ root, revision: "published" })) });
    const plan = {
      revision: "after-acceptance", blocked: [], conflicts: [],
      ready: roots.map((root, i) => ({ taskId: `task-${i + 1}`, taskRevision: 8,
        projectRoot: root, resultCommit: "a".repeat(40) })),
    };
    service.releasePlanner.plan = async (_workspaceId, options) => options?.acceptingTask
      ? plan : { ...plan, revision: "before-acceptance" };
    service.taskGitWorkspaces.releaseIntegrationEvidence = async ({ tasks }) => ({ tasks });
    const heads = new Map(roots.map((root) => [root, "old"]));
    const active = new Set();
    let commits = 0;
    service.releaseGitWorkspaces.prepareCandidate = async ({ projectRoot: root, frozenTasks, commitPrepared, validateBeforeCommit }) => {
      const prior = heads.get(root);
      active.add(root);
      try {
        if (root === roots[1] && refusal === "second-repository") throw new Error("second repository conflict");
        await validateBeforeCommit();
        heads.set(root, "new");
        const prepared = { repositoryRoot: root, preReleaseHead: "new", frozenTasks };
        await commitPrepared(prepared);
        return prepared;
      } catch (error) {
        heads.set(root, prior);
        throw error;
      } finally { active.delete(root); }
    };
    const operation = service.prepareAwaitAcceptance({
      workspaceId: "workspace-1", acceptingTask: { id: "task-2", revision: 7 },
      projectRoot: roots[1], operationId: "serial-multi-repository",
      commitPrepared: async (prepared) => {
        assert.equal(active.size, 2);
        assert.equal(prepared.releaseCandidates.length, 2);
        assert.deepEqual([...heads.values()], ["new", "new"]);
        if (refusal === "status-cas") throw new Error("status CAS rejected");
        commits += 1;
        return prepared;
      },
    });
    if (refusal) await assert.rejects(operation, /conflict|CAS rejected/u);
    else assert.equal((await operation).planRevision, "after-acceptance");
    assert.equal(commits, refusal ? 0 : 1);
    assert.deepEqual([...heads.values()], refusal ? ["old", "old"] : ["new", "new"]);
    assert.equal(active.size, 0);
  });
}

test("removing the last Await Task prepares an empty candidate for its repository", async () => {
  const { calls, projectRoot, service } = fixture();
  service.releasePlanner.plan = async () => ({ revision: "empty-plan", ready: [], blocked: [], conflicts: [] });
  service.taskGitWorkspaces.releaseIntegrationEvidence = async (request) => {
    assert.deepEqual(request.tasks, []);
    return { tasks: [] };
  };
  const result = await service.prepareAwaitSet({
    workspaceId: "workspace-1", fallbackProjectRoots: [projectRoot], preserveFrozen: true,
  });
  assert.deepEqual(result.taskIds, []);
  assert.deepEqual(calls.find(([name]) => name === "prepare-candidate")[1].frozenTasks, []);
  assert.equal(result.releaseCandidates.length, 1);
});

test("a selected project subdirectory does not overwrite the accepted repository with an empty candidate", async () => {
  const { calls, projectRoot, service } = fixture();
  service.releaseGitWorkspaces.assertPrimaryInvariant = async () => ({ projectRoot });
  const result = await service.prepareAwaitSet({
    workspaceId: "workspace-1", fallbackProjectRoots: [path.join(projectRoot, "AgentHub")], preserveFrozen: true,
  });
  assert.equal(result.releaseCandidates.length, 1);
  const candidates = calls.filter(([name]) => name === "prepare-candidate");
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0][1].frozenTasks[0].taskId, "task-1");
});

test("Await rebuild rejects a stale plan before publishing its candidate", async () => {
  const { projectRoot, service } = fixture();
  let reads = 0;
  service.releasePlanner.plan = async () => ({
    revision: reads++ === 0 ? "plan-1" : "plan-2",
    ready: [{ taskId: "task-1", taskRevision: 7, projectRoot, resultCommit: "task-result" }],
    blocked: [],
    conflicts: [],
  });
  service.releaseGitWorkspaces.prepareCandidate = async (request) => {
    await request.validateBeforeCommit();
    return { preReleaseHead: "must-not-publish" };
  };

  await assert.rejects(
    () => service.prepareAwaitSet({ workspaceId: "workspace-1", expectedPlanRevision: "plan-1" }),
    /revision changed during PreRelease rebuild/u,
  );
});

test("release preflight holds the Await lock and rejects a plan changed during readback", async () => {
  const { locks, projectRoot, service } = fixture({ publishedRevision: "main-head" });
  let reads = 0;
  service.releasePlanner.plan = async () => ({
    revision: reads++ === 0 ? "plan-1" : "plan-2",
    ready: [{ taskId: "task-1", taskRevision: 7, projectRoot, resultCommit: "task-result" }],
    blocked: [],
    conflicts: [],
  });
  service.releaseGitWorkspaces.prepareCandidate = async (request) => {
    await request.validateBeforeCommit();
    return { preReleaseHead: "must-not-publish" };
  };

  await assert.rejects(
    () => service.preflight({ workspaceId: "workspace-1", expectedPlanRevision: "plan-1" }),
    /revision changed during release preflight/u,
  );
  assert.deepEqual(locks, ["workspace-1"]);
});

test("release preflight reconciliation reads exact frozen checkpoint without replay", async () => {
  const { projectRoot, service } = fixture();
  service.releaseGitWorkspaces.frozenCandidate = async (requestedProjectRoot) => ({
    repositoryRoot: requestedProjectRoot,
    releaseRoot: path.resolve("D:/release-clone"),
    checkpointFile: path.resolve("D:/release-clone/checkpoint.json"),
    checkpointPhase: "prepared",
    planRevision: "plan-1",
    manifestHash: "manifest-hash",
    manifest: {
      manifestHash: "manifest-hash",
      workspaceId: "workspace-1",
      planRevision: "plan-1",
      baseCommit: "main-head",
      taskIds: ["task-1"],
      tasks: [{ taskId: "task-1", taskRevision: 7, resultCommit: "task-result" }],
    },
    preflightRequestId: "releaseManager-bwm12-release-preflight-20260912-v1",
    baseCommit: "main-head",
    preReleaseHead: "prerelease-head",
  });

  const result = await service.reconcilePreflight({
    workspaceId: "workspace-1",
    expectedPlanRevision: "plan-1",
    expectedRepositories: [{ projectRoot, revision: "prerelease-head" }],
    originalRequestId: "releaseManager-bwm12-release-preflight-20260912-v1",
    errorClass: "serialization_error",
    originalReceipt: originalReceipt(),
  });

  assert.equal(result.status, "candidate_snapshot_only");
  assert.equal(result.originalOutcome, "unknown");
  assert.equal(result.reason, "prepared checkpoint is not final preflight outcome evidence");
  assert.equal(result.replayed, false);
  assert.equal(result.releaseCandidates[0].preReleaseHead, "prerelease-head");

  await assert.rejects(
    () => service.reconcilePreflight({
      workspaceId: "workspace-1",
      expectedPlanRevision: "plan-1",
      expectedRepositories: [{ projectRoot, revision: "stale-head" }],
      originalRequestId: "releaseManager-bwm12-release-preflight-20260912-v1",
      originalReceipt: originalReceipt(),
    }),
    /stale/u,
  );
});

test("release preflight reconciliation rejects missing or foreign original MCP receipts", async () => {
  const { projectRoot, service } = fixture();
  service.releaseGitWorkspaces.frozenCandidate = async () => ({
    checkpointPhase: "prepared",
    planRevision: "plan-1",
    manifestHash: "manifest-hash",
    manifest: {
      manifestHash: "manifest-hash",
      workspaceId: "workspace-1",
      planRevision: "plan-1",
      baseCommit: "main-head",
      tasks: [{ taskId: "task-1", taskRevision: 7, resultCommit: "task-result" }],
    },
    preflightRequestId: "releaseManager-bwm12-release-preflight-20260912-v1",
    baseCommit: "main-head",
    preReleaseHead: "prerelease-head",
  });
  const request = {
    workspaceId: "workspace-1",
    expectedPlanRevision: "plan-1",
    expectedRepositories: [{ projectRoot, revision: "prerelease-head" }],
    originalRequestId: "releaseManager-bwm12-release-preflight-20260912-v1",
  };

  await assert.rejects(() => service.reconcilePreflight(request), /receipt was not found/u);
  await assert.rejects(
    () => service.reconcilePreflight({ ...request, originalReceipt: originalReceipt({ toolName: "hub_task_claim" }) }),
    /not a release preflight/u,
  );
  await assert.rejects(
    () => service.reconcilePreflight({ ...request, originalReceipt: originalReceipt({ workspaceId: "workspace-2" }) }),
    /another Workspace/u,
  );
  await assert.rejects(
    () => service.reconcilePreflight({ ...request, originalReceipt: originalReceipt({ expectedArgumentsHash: "other" }) }),
    /arguments do not match/u,
  );
});

test("release preflight reconciliation keeps old unbound checkpoints as snapshot-only", async () => {
  const { projectRoot, service } = fixture();
  service.releaseGitWorkspaces.frozenCandidate = async () => ({
    checkpointPhase: "prepared",
    planRevision: "plan-1",
    manifestHash: "manifest-hash",
    manifest: {
      manifestHash: "manifest-hash",
      workspaceId: "workspace-1",
      planRevision: "plan-1",
      baseCommit: "main-head",
      tasks: [{ taskId: "task-1", taskRevision: 7, resultCommit: "task-result" }],
    },
    preflightRequestId: "",
    baseCommit: "main-head",
    preReleaseHead: "prerelease-head",
  });

  const result = await service.reconcilePreflight({
    workspaceId: "workspace-1",
    expectedPlanRevision: "plan-1",
    expectedRepositories: [{ projectRoot, revision: "prerelease-head" }],
    originalRequestId: "releaseManager-bwm12-release-preflight-20260912-v1",
    originalReceipt: originalReceipt(),
  });

  assert.equal(result.status, "candidate_snapshot_only");
  assert.equal(result.originalOutcome, "unknown");
  assert.equal(result.replayed, false);
});

test("release preflight reconciliation rejects stale manifest Task evidence", async () => {
  const { projectRoot, service } = fixture();
  service.releaseGitWorkspaces.frozenCandidate = async () => ({
    checkpointPhase: "prepared",
    planRevision: "plan-1",
    manifestHash: "manifest-hash",
    manifest: {
      manifestHash: "manifest-hash",
      workspaceId: "workspace-1",
      planRevision: "plan-1",
      baseCommit: "main-head",
      tasks: [{ taskId: "task-1", taskRevision: 6, resultCommit: "task-result" }],
    },
    preflightRequestId: "releaseManager-bwm12-release-preflight-20260912-v1",
    baseCommit: "main-head",
    preReleaseHead: "prerelease-head",
  });

  await assert.rejects(() => service.reconcilePreflight({
    workspaceId: "workspace-1",
    expectedPlanRevision: "plan-1",
    expectedRepositories: [{ projectRoot, revision: "prerelease-head" }],
    originalRequestId: "releaseManager-bwm12-release-preflight-20260912-v1",
    originalReceipt: originalReceipt(),
  }), /Task evidence is stale/u);
});

test("release preflight reconciliation rejects plan movement during readback", async () => {
  const { projectRoot, service } = fixture();
  let reads = 0;
  service.releasePlanner.plan = async () => ({
    revision: reads++ === 0 ? "plan-1" : "plan-2",
    ready: [{ taskId: "task-1", taskRevision: 7, projectRoot, resultCommit: "task-result" }],
    blocked: [],
    conflicts: [],
  });
  service.releaseGitWorkspaces.frozenCandidate = async () => ({
    checkpointPhase: "prepared",
    planRevision: "plan-1",
    manifestHash: "manifest-hash",
    manifest: {
      manifestHash: "manifest-hash",
      workspaceId: "workspace-1",
      planRevision: "plan-1",
      baseCommit: "main-head",
      tasks: [{ taskId: "task-1", taskRevision: 7, resultCommit: "task-result" }],
    },
    preflightRequestId: "releaseManager-bwm12-release-preflight-20260912-v1",
    baseCommit: "main-head",
    preReleaseHead: "prerelease-head",
  });

  await assert.rejects(() => service.reconcilePreflight({
    workspaceId: "workspace-1",
    expectedPlanRevision: "plan-1",
    expectedRepositories: [{ projectRoot, revision: "prerelease-head" }],
    originalRequestId: "releaseManager-bwm12-release-preflight-20260912-v1",
    originalReceipt: originalReceipt(),
  }), /plan revision changed during preflight readback/u);
});

test("ordinary native Await persists agreed main independently of historical adoption metadata", async () => {
  const PUBLISHED = "1".repeat(40);
  const ADOPTED = "2".repeat(40);
  const RESULT = "3".repeat(40);
  const { calls, projectRoot, service, plan } = fixture({ publishedRevision: PUBLISHED });
  plan.ready[0].resultCommit = RESULT;
  const integrationEvidence = service.taskGitWorkspaces.releaseIntegrationEvidence;
  service.taskGitWorkspaces.releaseIntegrationEvidence = async request => {
    const evidence = await integrationEvidence(request);
    return { ...evidence, tasks: evidence.tasks.map(item => ({ ...item, resultCommit: RESULT })) };
  };
  const adoption = {
    taskId: "task-1", resultCommit: RESULT,
    recordRef: `refs/agent-hub/upstream-adoptions/task-1/repo-key/${RESULT}/${ADOPTED}`,
    recordHash: "4".repeat(40), adoptedCommit: ADOPTED, acceptedLocalMainCommit: PUBLISHED,
  };
  service.taskGitWorkspaces.releaseBaseEvidence = async ({ publishedBaseCommit }) => ({
    publishedBaseCommit, baseCommit: ADOPTED, adoptions: [adoption],
  });
  let derivations = 0;
  service.releaseGitWorkspaces.deriveInstalledLocalSourceBaselineForSelection = async request => {
    assert.equal(request.projectRoot, projectRoot);
    assert.equal(request.planRevision, plan.revision);
    assert.equal(request.publishedRevision, PUBLISHED);
    assert.equal(request.tasks[0].resultCommit, RESULT);
    assert.deepEqual(request.adoptions, [adoption]);
    derivations++;
    return null; // This fixture has no installed local-source migration.
  };
  const envelope = {
    schemaVersion: 1, kind: "agreed-main-native-git-v1",
    publishedBaseCommit: PUBLISHED, agreedMainCommit: ADOPTED,
  };
  await service.prepareAwaitSet({ workspaceId: "workspace-1" });
  const prepared = calls.find(([name]) => name === "prepare-candidate")[1];
  assert.equal(prepared.approvedBaseCommit, ADOPTED);
  assert.deepEqual(prepared.baseProvenance, envelope);

  let validated = null;
  service.releaseGitWorkspaces.validateCandidate = async (options) => {
    validated = options;
    return { status: "validated", tree: "tree", baseCommit: options.approvedBaseCommit };
  };
  await service.prepareAwaitSet({ workspaceId: "workspace-1", validateOnly: true });
  assert.deepEqual(validated.baseProvenance, envelope);
  assert.equal(derivations, 2);

  // Equality with published main still keeps explicit native provenance.
  service.taskGitWorkspaces.releaseBaseEvidence = async ({ publishedBaseCommit }) => ({
    publishedBaseCommit, baseCommit: publishedBaseCommit, adoptions: [],
  });
  calls.length = 0;
  await service.prepareAwaitSet({ workspaceId: "workspace-1" });
  assert.deepEqual(calls.find(([name]) => name === "prepare-candidate")[1].baseProvenance,
    { schemaVersion: 1, kind: "agreed-main-native-git-v1", publishedBaseCommit: PUBLISHED, agreedMainCommit: PUBLISHED });
  assert.equal(derivations, 2);
  assert.equal(projectRoot, path.resolve("D:/repo"));
});
