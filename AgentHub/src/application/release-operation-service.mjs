import { normalizeTestSelection } from "../domain/test-selection.mjs";
import { normalizedRecipeExecutor } from "../domain/release-recipe-authorization.mjs";
import { randomUUID } from "node:crypto";

import {
  createCandidateGeneration,
  completedReleaseGenerationEvidence,
  RELEASE_OPERATION_STATES,
  releaseIdentitySha256,
  releaseOperationIsTerminal,
  reviewedMainBinding,
  failedComposeRecoveryEligible,
  failedCompositionRecovery,
  failedFirstComposeRecovery,
  retainedGenerationRecovery,
  failedPublicationRecovery,
  failedValidationAmendmentBoundary,
  releaseCompositionInput,
  releaseApprovedTargets,
  effectiveTestSelection,
  effectiveReleaseMetadata,
  effectiveReleaseTaskIds,
  effectiveReleaseTaskScope,
  normalizeReleaseTaskScope,
  normalizeReleaseTaskIds,
  normalizedReleaseMetadata,
} from "../domain/release-operation.mjs";

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_RETRY_MS = 30_000;

function requiredMethod(value, name) {
  if (typeof value?.[name] !== "function") throw new TypeError(`${name} is required`);
}

function requiredText(value, name) {
  const normalized = String(value ?? "").trim();
  if (!normalized) throw new TypeError(`${name} is required`);
  return normalized;
}

function releaseError(error) {
  return {
    message: String(error?.message ?? error ?? "release operation failed"),
    ...(String(error?.code ?? "").trim() ? { code: String(error.code).trim() } : {}),
    ...(String(error?.taskId ?? "").trim() ? { taskId: String(error.taskId).trim() } : {}),
    ...(String(error?.priorResultCommit ?? "").trim()
      ? { priorResultCommit: String(error.priorResultCommit).trim() } : {}),
    ...(String(error?.resultCommit ?? "").trim() ? { resultCommit: String(error.resultCommit).trim() } : {}),
    ...(String(error?.correctionOperationId ?? "").trim()
      ? { correctionOperationId: String(error.correctionOperationId).trim() } : {}),
  };
}

function retryAt(now, delayMs) {
  return new Date(Date.parse(now()) + Math.max(1_000, Number(delayMs) || DEFAULT_RETRY_MS)).toISOString();
}

function targetEffects(operation) {
  return operation.publicationEffects?.targets && typeof operation.publicationEffects.targets === "object"
    ? { ...operation.publicationEffects.targets }
    : {};
}

function publishedTarget(effect) {
  return effect?.status === "applied" || effect?.status === "already_applied";
}

function ownsRelease(operation, owner) {
  return operation?.owner?.ownerId === owner?.ownerId
    && operation?.owner?.epoch === owner?.epoch;
}

function waitingForExplicitAmendment(operation) {
  return operation.state === "waiting"
    && ["validation_failed", "release_inputs_changed"].includes(operation.waitReason?.code);
}

function changedAmendedInputs(operation) {
  return operation.testSelectionAmendments?.length > 0;
}

function waitingForChangedInputs(operation) {
  return operation.state === "waiting" && operation.waitReason?.code === "release_inputs_changed";
}

function amendedInputsWait() {
  return {
    state: "waiting", currentStep: "compose", resumeState: "compose",
    waitReason: { code: "release_inputs_changed", message: "Accepted release inputs changed after an explicit amendment" },
    nextAction: "amend this original release with fresh whole Task membership, test selection and current release metadata",
    lastError: null,
  };
}

function normalizeReadback(value) {
  const status = String(value?.status ?? "unknown").trim();
  if (!["applied", "already_applied", "partial", "not_applied", "unknown"].includes(status)) {
    throw new Error(`unsupported publication readback status: ${status || "missing"}`);
  }
  return { ...value, status };
}

function classifiedFailure(error, state, now, retryDelayMs) {
  const details = releaseError(error);
  switch (details.code) {
    case "RELEASE_PREPARATION_REJECTED":
    case "RELEASE_NATIVE_MERGE_CONFLICT":
      return {
        state: "waiting", currentStep: "compose", resumeState: "compose",
        waitReason: { code: "preparation_refused", message: details.message, details },
        nextAction: "correct the owned preparation boundary, then continue this same release",
        lastError: { ...details, step: "compose" },
      };
    case "AWAIT_PREPARATION_UNKNOWN":
    case "AWAIT_ACCEPTANCE_UNKNOWN":
      return {
        state: "waiting", currentStep: state,
        waitReason: { code: "preparation_effect_unknown", message: details.message, details },
        nextAction: "read back this original candidate effect before continuation",
        lastError: { ...details, step: state },
      };
    case "RELEASE_MAIN_APPROVAL_STALE":
    case "RELEASE_PREPARED_CANDIDATE_STALE":
      return {
        state: "waiting", currentStep: state, resumeState: "compose",
        waitReason: { code: "prepared_candidate_stale", message: details.message, details },
        nextAction: "prepare and verify the current selected PreRelease candidate through its normal owner, then continue this operation",
        lastError: { ...details, step: state },
      };
    case "RELEASE_VALIDATION_FAILED":
      return {
        state: "waiting", currentStep: "validate", resumeState: "compose",
        waitReason: { code: "validation_failed", message: details.message, details },
        nextAction: "amend this original release with the exact failed and affected test selection and current release metadata",
        lastError: { ...details, step: "validate" },
      };
    case "RELEASE_CORRECTION_REQUIRED":
    case "RELEASE_RESULT_LINEAGE_MISMATCH":
      return {
        state: "waiting", currentStep: state, resumeState: "compose",
        waitReason: { code: "correction_required", message: details.message, details },
        nextAction: "prepare and review the selected Task correction, then continue automatically",
        lastError: { ...details, step: state },
      };
    case "RELEASE_EXTERNAL_CONDITION":
      return {
        state: "waiting", currentStep: state, resumeState: state,
        waitReason: {
          code: "external_condition", message: details.message, details,
          retryAt: retryAt(now, error?.retryAfterMs ?? retryDelayMs),
        },
        nextAction: "retry the same authorized stage after the external condition recovers",
        lastError: { ...details, step: state },
      };
    case "RELEASE_EXTERNAL_EFFECT_UNKNOWN":
      return {
        state: "waiting", currentStep: state, resumeState: state,
        waitReason: {
          code: "external_effect_readback", message: details.message, details,
          retryAt: retryAt(now, error?.retryAfterMs ?? retryDelayMs),
        },
        nextAction: "read back the exact external effect before any retry",
        lastError: { ...details, step: state },
      };
    default:
      return {
        state: "failed", currentStep: state,
        nextAction: null,
        lastError: { ...details, step: state },
      };
  }
}

export class ReleaseOperationService {
  #scheduled = new Set();
  #running = new Set();
  #retryTimers = new Map();
  #ownedRetries = new Set();
  #deliveryTimer = null;
  #deliveryRunning = false;
  #deliveryRerun = false;

  constructor({
    store,
    compose,
    validate,
    publishTarget,
    readTarget,
    finalize,
    synchronizePublishedDev = null,
    publishPreparedAssets = null,
    reservePublication = ({ reserve }) => reserve(),
    deliverEvent = null,
    schedule = (operation) => setImmediate(operation),
    ownerId = `release-worker-${process.pid}-${randomUUID()}`,
    runnerVersion = "release-operation-v1",
    now = () => new Date().toISOString(),
    leaseMs = DEFAULT_LEASE_MS,
    retryDelayMs = DEFAULT_RETRY_MS,
    processAlive,
    processId = process.pid,
    deliveryRetryMs = 1_000,
    requestCorrection = null,
    cleanupGeneration = null,
    withReviewedMainRecovery = null,
    observeOperation = null,
    resolveTestPlans = null,
    withTaskSelection = null,
    inspectFirstCompose = null,
    recoverFirstCompose = null,
    withRetainedGeneration = null,
    withPublicationRecovery = null,
    loadAuthorizationPolicy = null,
    verifyRecipeExecutor = null,
  } = {}) {
    for (const name of [
      "create", "get", "snapshot", "transition", "acquire", "heartbeat", "release",
      "putGeneration", "generation", "beginStep", "finishStep", "latestStep",
      "runnable", "active", "forTask", "pendingEvents", "settleEvent",
      "runOperationMutation", "isContentionError",
    ]) requiredMethod(store, name);
    for (const [value, name] of [
      [compose, "compose"], [validate, "validate"], [publishTarget, "publishTarget"],
      [readTarget, "readTarget"], [finalize, "finalize"],
    ]) {
      if (typeof value !== "function") throw new TypeError(`${name} is required`);
    }
    if (deliverEvent != null && typeof deliverEvent !== "function") throw new TypeError("deliverEvent must be a function");
    if (typeof reservePublication !== "function") throw new TypeError("reservePublication must be a function");
    if (requestCorrection != null && typeof requestCorrection !== "function") {
      throw new TypeError("requestCorrection must be a function");
    }
    if (cleanupGeneration != null && typeof cleanupGeneration !== "function") {
      throw new TypeError("cleanupGeneration must be a function");
    }
    for (const port of [inspectFirstCompose, recoverFirstCompose]) {
      if (port != null && typeof port !== "function") throw new TypeError("First compose recovery port must be a function");
    }
    if (typeof processAlive !== "function") throw new TypeError("processAlive is required");
    if (loadAuthorizationPolicy != null && typeof loadAuthorizationPolicy !== "function") {
      throw new TypeError("loadAuthorizationPolicy must be a function");
    }
    if (typeof schedule !== "function") throw new TypeError("schedule is required");
    this.store = store;
    this.compose = compose;
    this.validate = validate;
    this.publishTarget = publishTarget;
    this.readTarget = readTarget;
    this.finalize = finalize;
    this.synchronizePublishedDevEffect = synchronizePublishedDev;
    this.publishPreparedAssets = publishPreparedAssets;
    this.reservePublication = reservePublication;
    this.deliverEvent = deliverEvent;
    this.scheduleTask = schedule;
    this.ownerId = requiredText(ownerId, "ownerId");
    this.runnerVersion = requiredText(runnerVersion, "runnerVersion");
    this.now = now;
    this.leaseMs = Math.max(100, Number(leaseMs) || DEFAULT_LEASE_MS);
    this.retryDelayMs = Math.max(1_000, Number(retryDelayMs) || DEFAULT_RETRY_MS);
    this.processAlive = processAlive;
    this.processId = processId;
    this.deliveryRetryMs = Math.max(100, Number(deliveryRetryMs) || 1_000);
    this.requestCorrection = requestCorrection;
    this.cleanupGeneration = cleanupGeneration;
    this.withReviewedMainRecovery = withReviewedMainRecovery;
    this.observeOperation = observeOperation;
    this.resolveTestPlans = resolveTestPlans;
    this.withTaskSelection = withTaskSelection;
    this.inspectFirstCompose = inspectFirstCompose;
    this.recoverFirstCompose = recoverFirstCompose;
    this.withRetainedGeneration = withRetainedGeneration;
    this.withPublicationRecovery = withPublicationRecovery;
    this.loadAuthorizationPolicy = loadAuthorizationPolicy;
    this.verifyRecipeExecutor = verifyRecipeExecutor;
  }

  start(input = {}) {
    if (!this.loadAuthorizationPolicy) return this.#start(input);
    const start = policy => {
      const resolve = input.resolveAuthorization;
      return this.#start({ ...input, resolveAuthorization: original => {
        const authorization = resolve ? resolve(original) : input.authorization;
        if (original) {
          if (authorization?.recipe !== undefined
              && releaseIdentitySha256(authorization.recipe) !== releaseIdentitySha256(original.authorization.recipe)) {
            throw new Error("Original recipe authorization differs");
          }
          // Recipe policy is derived at admission, not a new caller option.
          // Preserve only that original derivation; ordinary authority/hash
          // checks still compare every requested target and membership field.
          return { ...authorization, ...(original.authorization.recipe === undefined ? {}
            : { recipe: structuredClone(original.authorization.recipe) }) };
        }
        if (typeof policy !== "function") throw new TypeError("Recipe authorization policy is required");
        const prepared = policy(structuredClone(authorization));
        if (!prepared || Object.keys(prepared).join() !== "recipe") {
          throw new TypeError("Recipe policy may derive configuration, never grant release authority");
        }
        return { ...authorization, recipe: prepared.recipe };
      } });
    };
    if (this.store.getByRequest(input.workspaceId, input.requestId)) return start(null);
    return Promise.resolve(this.loadAuthorizationPolicy()).then(start);
  }

  #start({ requestId, workspaceId, streamId, threadId, authorization, resolveAuthorization = null } = {}) {
    const created = this.store.create({
      requestId, workspaceId, streamId, threadId, authorization,
      runnerVersion: this.runnerVersion,
    }, { resolveAuthorization });
    this.#observe(created.operation.operationId);
    this.#schedule(created.operation.operationId);
    return {
      accepted: true,
      created: created.created,
      operationId: created.operation.operationId,
      state: created.operation.state,
      revision: created.operation.revision,
    };
  }

  setEventDelivery(deliverEvent) {
    if (typeof deliverEvent !== "function") throw new TypeError("deliverEvent is required");
    this.deliverEvent = deliverEvent;
    this.#scheduleDelivery(0);
  }

  get(operationId) {
    const snapshot = this.store.snapshot(requiredText(operationId, "operationId"));
    if (!snapshot) throw new Error("release operation was not found");
    return snapshot;
  }

  getByRequest(workspaceId, requestId) {
    const operation = this.store.getByRequest(requiredText(workspaceId, "workspaceId"), requiredText(requestId, "requestId"));
    return operation ? this.get(operation.operationId) : null;
  }

  hasLocalWork(operationId) {
    return this.#scheduled.has(operationId) || this.#running.has(operationId) || this.#ownedRetries.has(operationId);
  }

  // Read-only eligibility from this original release owner. Directory age or a
  // local Git head is never evidence that a release finished publication.
  retentionGeneration(operationId, number) {
    const operation = this.store.get(operationId);
    const generation = this.store.generation(operationId, number);
    if (!generation || generation.operationId !== operationId || generation.generation !== number) return null;
    const completedNumber = operation?.currentGeneration;
    const completedGeneration = completedNumber === number ? generation : this.store.generation(operationId, completedNumber);
    const completed = completedReleaseGenerationEvidence({ operation, generation: completedGeneration,
      validation: this.store.latestStep(operationId, completedNumber, "validate"),
      finalization: this.store.latestStep(operationId, completedNumber, "finalize") });
    if (!completed || completedNumber === number) return completed;
    if (!Number.isSafeInteger(number) || number < 1 || number >= completedNumber) return null;
    // Retention only: an exact immutable predecessor is obsolete after this
    // SAME original completed its verified successor. It was not itself
    // published; preserve its own candidate/manifest identity, never latest's.
    const chain = [];
    let current = completedGeneration;
    for (;;) {
      if (current?.operationId !== operationId || !Number.isSafeInteger(current.generation)
          || !current.candidates?.length || current.candidates.length > 32) return null;
      const { identitySha256, ...contents } = current;
      if (releaseIdentitySha256(contents) !== identitySha256) return null;
      chain.push({ generation: current.generation, identitySha256 });
      if (current.generation === number) break;
      const predecessor = current.supersedesGeneration;
      if (!Number.isSafeInteger(predecessor) || predecessor < number || predecessor >= current.generation) return null;
      current = this.store.generation(operationId, predecessor);
      if (current?.generation !== predecessor) return null;
    }
    if (current.identitySha256 !== generation.identitySha256) return null;
    return { kind: "superseded-release-generation-retention-v1", operationId, generation: number,
      operationRevision: operation.revision, completedAt: completed.completedAt,
      identitySha256: generation.identitySha256, completedGeneration: completedNumber,
      completedIdentitySha256: completed.identitySha256, supersedesChain: chain,
      candidates: generation.candidates.map(({ repositoryRoot, releaseRoot, generationRoot, commit, tree, manifestHash }) =>
        ({ repositoryRoot, releaseRoot, generationRoot, commit, tree, manifestHash })) };
  }

  continue(operationId, options = {}) {
    const current = this.store.get(requiredText(operationId, "operationId"));
    if (!current) throw new Error("release operation was not found");
    if (options.assetsPublication != null) return this.#publishAssets(operationId, options);
    if (options.publishedDevSync != null) return this.#synchronizePublishedDev(operationId, options);
    // A captured amendment remains an amendment even when a replay omits all
    // optional fields. Check its identity before ordinary resume or recovery.
    if (current.testSelectionAmendments?.some(item => item.requestId === options.requestId)
        || options.testSelection != null || options.taskIds != null || options.taskScope != null || options.releaseMetadata != null || options.recipeExecutor != null) return this.#amendTestSelection(operationId, options);
    if (options.reviewedMain != null) return this.#recoverReviewedMain(operationId, options);
    const previousPublication = current.publicationRecoveries?.find(item => item.requestId === options.requestId);
    if (previousPublication) {
      return this.reconcilePublicationContinuation(operationId, options);
    }
    if (this.withPublicationRecovery && failedPublicationRecovery(this.store.snapshot(operationId))) {
      return this.#recoverPublication(operationId, options);
    }
    const previousRecovery = current.retainedGenerationRecoveries?.find(item => item.requestId === options.requestId);
    if (previousRecovery) {
      if (previousRecovery.priorRevision !== options.expectedRevision || previousRecovery.generation !== options.expectedGeneration) {
        throw new Error("Retained generation recovery request changed");
      }
      return { accepted: true, duplicate: true, operationId, recovery: previousRecovery.identitySha256 };
    }
    if (retainedGenerationRecovery(this.store.snapshot(operationId))) return this.#recoverRetainedGeneration(operationId, options);
    if (current.state === "failed" && current.currentGeneration === 0 && this.inspectFirstCompose) {
      return this.#recoverFirstCompose(operationId, options);
    }
    // Addressed observation also works while the original is waiting on an
    // external condition. It neither resumes nor publishes that condition.
    this.#observe(current.operationId);
    if (releaseOperationIsTerminal(current)) return { accepted: false, operation: current, reason: "terminal" };
    if (waitingForExplicitAmendment(current)) {
      return { accepted: false, operation: current, reason: "test-selection-required" };
    }
    if (current.state === "waiting" && current.waitReason?.code === "release_inputs_changed" && current.firstComposeRecovery) {
      return { accepted: false, reason: "test-selection-required", operation: current };
    }
    let operation = current;
    if (current.state === RELEASE_OPERATION_STATES.WAITING) {
      const resumeState = String(current.resumeState ?? "").trim();
      if (!resumeState) {
        return { accepted: false, operation: current, reason: "external-condition" };
      }
      const resumed = this.store.transition(current.operationId, {
        state: resumeState,
        currentStep: resumeState,
        nextAction: `continue ${resumeState}`,
        lastError: null,
      }, {
        expectedRevision: current.revision,
        eventKind: "operation.resumed",
      });
      operation = resumed.operation;
      if (!resumed.applied && resumed.reason !== "stale-revision") {
        return { accepted: false, operation, reason: resumed.reason };
      }
    }
    this.#schedule(operation.operationId);
    return { accepted: true, operationId: operation.operationId, state: operation.state, revision: operation.revision };
  }

  async #publishAssets(operationId, options) {
    const { assetsPublication: requested, assetsPublicationActor: actor, requestId,
      expectedRevision, expectedGeneration } = options;
    requiredText(requestId, "assets publication requestId");
    const keys = ["target", "inputIdentity", "preparedReceiptSha256", "packageResultSha256", "toolSha256"];
    if (!requested || typeof requested !== "object" || Array.isArray(requested)
        || Object.keys(requested).sort().join() !== [...keys].sort().join()
        || keys.slice(1).some(key => !/^[a-f0-9]{64}$/u.test(requested[key] ?? ""))
        || !actor?.streamId || !actor?.threadId || !actor?.provider
        || ["publishedDevSync", "reviewedMain", "testSelection", "taskIds", "taskScope", "releaseMetadata"]
          .some(key => options[key] != null)
        || typeof this.publishPreparedAssets !== "function") {
      throw new Error("Assets publication requires an exclusive addressed RM admission");
    }
    const target = structuredClone(requested.target);
    if (!target || typeof target !== "object" || Array.isArray(target)
        || Object.keys(target).sort().join() !== "environment,kind,repositoryRoot,targetId"
        || [target.kind, target.environment, target.targetId].some(value => typeof value !== "string" || !value.trim())
        || typeof target.repositoryRoot !== "string" || !target.repositoryRoot.trim() || !Number.isSafeInteger(expectedRevision)
        || !Number.isSafeInteger(expectedGeneration)) throw new Error("Invalid assets-only publication target");
    const operation = this.store.get(operationId);
    const generation = this.store.generation(operationId, expectedGeneration);
    const validate = async () => {
      const current = this.store.get(operationId);
      const frozen = this.store.generation(operationId, expectedGeneration);
      if (current?.state !== "done" || current.owner || current.revision !== expectedRevision
          || current.currentGeneration !== expectedGeneration || current.workspaceId !== actor.workspaceId
          || !completedReleaseGenerationEvidence({ operation: current, generation: frozen,
            validation: this.store.latestStep(operationId, expectedGeneration, "validate"),
            finalization: this.store.latestStep(operationId, expectedGeneration, "finalize") })
          || current.authorization.approvedTargets.some(item => item.targetId === target.targetId)
          || releaseIdentitySha256(current) !== releaseIdentitySha256(operation)
          || !frozen || releaseIdentitySha256(frozen) !== releaseIdentitySha256(generation)) {
        throw new Error("Assets publication completed original, authority or CAS changed");
      }
    };
    await validate();
    let receipt;
    const stepId = `publish-assets:${target.targetId}`;
    const authorize = async binding => this.store.runOperationMutation(operationId, () => {
      const current = this.store.get(operationId);
      if (releaseIdentitySha256(current) !== releaseIdentitySha256(operation)) throw new Error("Assets publication admission CAS changed");
      const previous = this.store.latestStep(operationId, expectedGeneration, stepId);
      const input = { authorization: previous?.input?.authorization ?? { requestId, actor: structuredClone(actor) },
        target, requested: structuredClone(requested), binding };
      if (previous && previous.inputSha256 !== releaseIdentitySha256(input)) {
        throw new Error("Original assets publication input or target changed");
      }
      receipt = this.store.beginStep({ operationId, generation: expectedGeneration, stepId, input,
        expectedCompletedGeneration: { operationSha256: releaseIdentitySha256(operation), identitySha256: generation.identitySha256 } }).receipt;
      return receipt;
    });
    try {
      const result = await this.publishPreparedAssets({ operation, generation, target, requested, requestId, validate, authorize });
      await validate();
      if (!receipt || result?.status !== "applied") throw new Error("Assets publication has no verified target result");
      this.store.finishStep(receipt, { status: "applied", effect: result });
      return { accepted: true, operationId, generation: expectedGeneration, assetsPublication: result };
    } catch (error) {
      if (receipt && ["intent", "unknown"].includes(receipt.status)) {
        this.store.finishStep(receipt, { status: "unknown", error });
      }
      throw error;
    }
  }

  async #synchronizePublishedDev(operationId, { publishedDevSync, expectedRevision, expectedGeneration,
    requestId, reviewedMain, testSelection, taskIds, taskScope, releaseMetadata }) {
    requiredText(requestId, "published dev sync requestId");
    if (reviewedMain != null || testSelection != null || taskIds != null || taskScope != null || releaseMetadata != null
        || this.#running.has(operationId) || this.#scheduled.has(operationId)
        || typeof this.synchronizePublishedDevEffect !== "function") throw new Error("Published dev sync requires an exclusive addressed finalization request");
    let operation;
    let generation;
    const assertOriginal = current => {
      if (!current || current.currentGeneration !== expectedGeneration || current.state !== "waiting"
          || current.resumeState !== "finalize" || current.publicationEffects?.generation !== expectedGeneration
          || !current.authorization.approvedTargets.every(target => publishedTarget(current.publicationEffects.targets?.[target.targetId]))) {
        throw new Error("Published dev sync requires the applied original waiting at finalize");
      }
      if (operation && releaseIdentitySha256({ workspaceId: current.workspaceId, authorization: current.authorization,
        publicationEffects: current.publicationEffects, selectedResults: current.selectedResults }) !== releaseIdentitySha256({
        workspaceId: operation.workspaceId, authorization: operation.authorization,
        publicationEffects: operation.publicationEffects, selectedResults: operation.selectedResults })) {
        throw new Error("Published dev sync original authority changed");
      }
      const frozen = this.store.generation(operationId, expectedGeneration);
      if (!frozen || frozen.operationId !== operationId || frozen.generation !== expectedGeneration) throw new Error("Published dev sync generation changed");
      const { identitySha256, ...contents } = frozen;
      if (releaseIdentitySha256(contents) !== identitySha256
          || current.publicationEffects.publishStarted?.candidate !== identitySha256
          || generation && releaseIdentitySha256(generation) !== releaseIdentitySha256(frozen)) throw new Error("Published dev sync frozen authority changed");
      return frozen;
    };
    const acquired = await this.store.runOperationMutation(operationId, () => {
      const current = this.store.get(operationId);
      if (!Number.isSafeInteger(expectedRevision) || !Number.isSafeInteger(expectedGeneration)
          || current?.revision !== expectedRevision) throw new Error("Published dev sync original CAS or owner changed");
      generation = assertOriginal(current);
      operation = current;
      const takeoverAllowed = Boolean(current.owner?.processId && this.processAlive(current.owner.processId) === false);
      return this.store.acquire(operationId, `${this.ownerId}:published-dev-sync`, {
        leaseMs: this.leaseMs, processId: this.processId, takeoverAllowed,
      });
    });
    if (!acquired.acquired) throw new Error(`Published dev sync owner refused: ${acquired.reason}`);
    const owner = acquired.operation.owner;
    const validate = async () => {
      this.#assertOwner(operationId, owner);
      assertOriginal(this.store.get(operationId));
    };
    const heartbeat = setInterval(() => {
      try { this.store.heartbeat(operationId, owner.ownerId, { leaseMs: this.leaseMs, epoch: owner.epoch }); } catch {}
    }, Math.max(50, Math.floor(this.leaseMs / 3)));
    heartbeat.unref?.();
    this.#running.add(operationId);
    try {
      const effect = await this.synchronizePublishedDevEffect({ operation, generation,
        projectRoot: publishedDevSync.projectRoot, expectedDevCommit: publishedDevSync.expectedDevCommit,
        validate });
      await validate();
      return { operationId, generation: expectedGeneration, devSynchronization: effect };
    } finally {
      clearInterval(heartbeat);
      try { await this.store.runOperationMutation(operationId, () => this.store.release(operationId, owner)); }
      finally { this.#running.delete(operationId); }
    }
  }

  #observe(operationId) {
    try {
      Promise.resolve(this.observeOperation?.(operationId)).catch(() => {
        console.warn('Release progress monitor unavailable: MONITOR_OBSERVATION_FAILED');
      });
    } catch {
      console.warn('Release progress monitor unavailable: MONITOR_OBSERVATION_FAILED');
    }
  }

  async reconcilePublicationContinuation(operationId, { requestId, expectedRevision, expectedGeneration }) {
    requiredText(operationId, "operationId");
    requiredText(requestId, "publication recovery requestId");
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1
      || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1) {
      throw new Error("Publication continuation requires its original revision and generation");
    }
    let current = this.store.get(operationId);
    let recovery = current?.publicationRecoveries?.find(item => item.requestId === requestId);
    if (!recovery && !current?.publicationRecoveries?.length) {
      await this.#recoverPublication(operationId, { requestId, expectedRevision, expectedGeneration, uncapturedOnly: true });
      current = this.store.get(operationId);
      recovery = current?.publicationRecoveries?.find(item => item.requestId === requestId);
    }
    const { identitySha256, ...contents } = recovery ?? {};
    if (!recovery || recovery.operationId !== operationId || recovery.priorRevision !== expectedRevision
      || recovery.generation !== expectedGeneration || recovery.authorizationFingerprint !== current.authorization.fingerprint
      || releaseIdentitySha256(contents) !== identitySha256) throw new Error("No durable publication recovery admission matches this request");
    if (current.currentGeneration === expectedGeneration && current.state === "publish") {
      this.#observe(operationId); this.#schedule(operationId);
    }
    return { accepted: true, duplicate: true, operationId, recovery: identitySha256 };
  }

  async #recoverPublication(operationId, { requestId, expectedRevision, expectedGeneration, uncapturedOnly = false }) {
    const snapshot = this.store.snapshot(operationId), current = snapshot.operation;
    if (current.revision !== expectedRevision || current.currentGeneration !== expectedGeneration) {
      return { accepted: false, reason: "stale-revision", operation: current };
    }
    requiredText(requestId, "publication recovery requestId");
    const boundary = failedPublicationRecovery(snapshot);
    if (!boundary || this.#running.has(operationId) || this.#scheduled.has(operationId)
      || typeof this.withPublicationRecovery !== "function"
      || uncapturedOnly && current.publicationRecoveries?.length) {
      return { accepted: false, reason: "ineligible", operation: current };
    }
    const generation = this.store.generation(operationId, expectedGeneration);
    return this.withPublicationRecovery({ operation: current, generation, boundary, commit: async (evidence, validate) => {
      if (!evidence || typeof validate !== "function") throw new Error("Publication recovery requires owning evidence");
      const notApplied = boundary.kind === "not-applied-publication-recovery-v1";
      if (notApplied && generation.testPlans && (typeof this.resolveTestPlans !== "function"
        || releaseIdentitySha256(await this.resolveTestPlans(generation.candidates, effectiveTestSelection(current), current, generation.generation))
          !== releaseIdentitySha256(generation.testPlans))) throw new Error("Publication recovery test inventory changed");
      await validate();
      const contents = { requestId, operationId, priorRevision: expectedRevision, generation: expectedGeneration,
        authorizationFingerprint: current.authorization.fingerprint, boundary, evidence,
        ...(notApplied ? { readbacks: evidence.readbacks } : {}),
        ...(uncapturedOnly ? { admission: { kind: "uncaptured-publication-recovery-v1",
          priorRevision: expectedRevision, generation: expectedGeneration,
          recoveriesSha256: releaseIdentitySha256(current.publicationRecoveries ?? []) } } : {}) };
      const recovery = { ...contents, identitySha256: releaseIdentitySha256(contents) };
      const result = await this.store.runOperationMutation(operationId, () => this.store.transition(operationId, {
        state: "publish", currentStep: "publish", lastError: null,
        nextAction: "resume exact remaining publication checkpoints",
      }, { expectedRevision, publicationRecovery: recovery, eventKind: "operation.publication-recovery",
        event: { operationId, recovery } }));
      if (result.applied) { this.#observe(operationId); this.#schedule(operationId); }
      return { accepted: result.applied, reason: result.reason, operationId, revision: result.operation.revision,
        recovery: recovery.identitySha256 };
    } });
  }

  async #recoverRetainedGeneration(operationId, { requestId, expectedRevision, expectedGeneration }) {
    const snapshot = this.store.snapshot(operationId);
    const current = snapshot.operation;
    if (current.revision !== expectedRevision || current.currentGeneration !== expectedGeneration) {
      return { accepted: false, reason: "stale-revision", operation: current };
    }
    const boundary = retainedGenerationRecovery(snapshot);
    if (!boundary || this.#running.has(operationId) || this.#scheduled.has(operationId)
        || typeof this.withRetainedGeneration !== "function") return { accepted: false, reason: "ineligible", operation: current };
    requiredText(requestId, "retained generation recovery requestId");
    const generation = this.store.generation(operationId, expectedGeneration);
    return this.withRetainedGeneration({ operation: current, generation, commit: async (evidence, validate) => {
      if (typeof this.resolveTestPlans !== "function"
          || releaseIdentitySha256(await this.resolveTestPlans(generation.candidates, effectiveTestSelection(current), current, generation.generation)) !== releaseIdentitySha256(generation.testPlans)) {
        throw new Error("Retained generation test inventory changed");
      }
      const readbacks = [];
      for (const target of releaseApprovedTargets(current)) {
        const readback = normalizeReadback(await this.readTarget({ operation: current, generation, target }));
        if (readback.status !== "not_applied") throw new Error(`Retained publication effect is ${readback.status}`);
        readbacks.push({ targetId: target.targetId, generation: expectedGeneration, evidence: readback });
      }
      await validate();
      const contents = { requestId, operationId, priorRevision: expectedRevision, generation: expectedGeneration,
        authorizationFingerprint: current.authorization.fingerprint, boundary, evidence, readbacks,
        priorFailure: { completedAt: current.completedAt, error: current.lastError } };
      const recovery = { ...contents, identitySha256: releaseIdentitySha256(contents) };
      const result = await this.store.runOperationMutation(operationId, () => this.store.transition(operationId, {
        state: "publish", currentStep: "publish", lastError: null, publicationEffects: {},
        nextAction: "resume the exact retained frozen generation",
      }, { expectedRevision, retainedRecovery: recovery, eventKind: "operation.retained-generation-recovery",
        event: { operationId, recovery } }));
      if (result.applied) { this.#observe(operationId); this.#schedule(operationId); }
      return { accepted: result.applied, reason: result.reason, operationId, revision: result.operation.revision,
        recovery: recovery.identitySha256 };
    } });
  }

  async reconcileFirstComposeContinuation(operationId, options) {
    const { requestId, expectedRevision, expectedGeneration } = options;
    requiredText(operationId, "operationId");
    requiredText(requestId, "first compose recovery requestId");
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || expectedGeneration !== 0) {
      throw new Error("First compose continuation requires its original revision and generation zero");
    }
    if (options.testSelection != null || options.taskIds != null || options.taskScope != null || options.releaseMetadata != null) {
      const current = this.store.get(operationId);
      if (!current?.testSelectionAmendments?.some(item => item.requestId === requestId)
          && !failedFirstComposeRecovery(this.store.snapshot(operationId))) {
        throw new Error("First compose amendment has no exact failed boundary");
      }
      const result = await this.#amendTestSelection(operationId, options);
      if (!result.accepted) throw new Error("First compose amendment has no durable same-request admission");
      return result;
    }
    const admitted = () => {
      const current = this.store.get(operationId);
      const recovery = current?.firstComposeRecovery;
      if (!recovery || recovery.operationId !== operationId || recovery.requestId !== requestId || recovery.priorRevision !== expectedRevision
          || recovery.priorGeneration !== 0 || recovery.authorizationFingerprint !== current.authorization.fingerprint
          || !recovery.candidates?.length || recovery.candidates.some(candidate => candidate.kind !== "uncaptured-first-generation-v1")) return null;
      const { identitySha256, ...contents } = recovery;
      if (releaseIdentitySha256(contents) !== identitySha256
          || releaseIdentitySha256(recovery.input?.authorization) !== releaseIdentitySha256(current.authorization)) return null;
      return { accepted: true, duplicate: true, operationId, revision: current.revision, recovery: identitySha256 };
    };
    const previous = admitted();
    if (previous) {
      const current = this.store.get(operationId);
      if (!["failed", "done", "waiting"].includes(current.state)) {
        this.#observe(operationId); this.#schedule(operationId);
      }
      return previous;
    }
    await this.#recoverFirstCompose(operationId, { requestId, expectedRevision, expectedGeneration, uncapturedOnly: true });
    const durable = admitted();
    if (!durable) throw new Error("First compose continuation lacks exact durable recovery admission");
    return durable;
  }

  async #recoverFirstCompose(operationId, { requestId, expectedRevision, expectedGeneration, uncapturedOnly = false }) {
    const snapshot = this.store.snapshot(operationId);
    const current = snapshot.operation;
    if (expectedRevision !== current.revision || expectedGeneration !== 0) {
      return { accepted: false, reason: "stale-revision", operation: current };
    }
    const failed = failedFirstComposeRecovery(snapshot);
    if (!failed || this.#running.has(operationId) || this.#scheduled.has(operationId)
        || typeof this.recoverFirstCompose !== "function") return { accepted: false, reason: "ineligible", operation: current };
    requiredText(requestId, "first compose recovery requestId");
    const frozen = await this.inspectFirstCompose({ operation: current, generation: 1 });
    if (uncapturedOnly && (!frozen?.length || frozen.some(candidate => candidate.kind !== "uncaptured-first-generation-v1"))) {
      throw new Error("First compose admission reconciliation requires positively uncaptured custody");
    }
    const contents = { ...failed, requestId, operationId, priorGeneration: 0, priorRevision: current.revision,
      authorizationFingerprint: current.authorization.fingerprint,
      input: releaseCompositionInput(current), candidates: frozen,
      priorFailure: { completedAt: current.completedAt, error: current.lastError } };
    const recovery = { ...contents, identitySha256: releaseIdentitySha256(contents) };
    const result = await this.store.runOperationMutation(operationId, () => this.store.transition(operationId, {
      state: "compose", currentStep: "compose", lastError: null, nextAction: "recover exact frozen first generation",
    }, { expectedRevision, firstComposeRecovery: recovery, eventKind: "operation.first-compose-recovery",
      event: { operationId, recovery } }));
    if (result.applied) { this.#observe(operationId); this.#schedule(operationId); }
    return { accepted: result.applied, reason: result.reason, operationId,
      revision: result.operation.revision, recovery: recovery.identitySha256 };
  }

  async reconcileTestSelectionContinuation(operationId, options) {
    const current = this.store.get(requiredText(operationId, "operationId"));
    const previous = current?.testSelectionAmendments?.find(item => item.requestId === options.requestId);
    if (!previous && (!failedValidationAmendmentBoundary(this.store.snapshot(operationId))
        || this.#running.has(operationId) || this.#scheduled.has(operationId))) {
      throw new Error("Test selection continuation has no exact unadmitted failed-validation boundary");
    }
    const result = await this.#amendTestSelection(operationId, { ...options, reconcileUnknown: !previous });
    if (!result.accepted) throw new Error("Test selection continuation has no durable same-request amendment");
    if (previous && current.state === "compose" && current.currentGeneration === options.expectedGeneration) {
      this.#observe(operationId); this.#schedule(operationId);
    }
    return result;
  }

  async #amendTestSelection(operationId, { requestId, testSelection, taskIds, taskScope, releaseMetadata, recipeExecutor, expectedRevision, expectedGeneration, reviewedMain, reconcileUnknown = false }) {
    if (reviewedMain != null) throw new Error("Use separate original amendments for reviewed main and test selection");
    const current = this.store.get(requiredText(operationId, "operationId"));
    if (!current) throw new Error("release operation was not found");
    const requestArguments = { expectedRevision, expectedGeneration,
      ...(testSelection == null ? {} : { testSelection: normalizeTestSelection(testSelection) }),
      ...(taskIds == null ? {} : { taskIds: normalizeReleaseTaskIds(taskIds) }),
      ...(taskScope == null ? {} : { taskScope: normalizeReleaseTaskScope(taskScope) }),
      ...(releaseMetadata == null ? {} : { releaseMetadata: normalizedReleaseMetadata(releaseMetadata) }),
      ...(recipeExecutor == null ? {} : { recipeExecutor: normalizedRecipeExecutor(recipeExecutor) }),
    };
    requiredText(requestId, "amendment requestId");
    const previous = current.testSelectionAmendments?.find(item => item.requestId === requestId);
    if (previous) {
      // Omitted arguments belong to this original request, never to a later
      // effective selection. Old records without explicit argument capture
      // retain their saved outcome as that original boundary.
      const selection = testSelection == null ? previous.selection : requestArguments.testSelection;
      const selectedTaskIds = taskIds == null ? previous.taskIds : requestArguments.taskIds;
      if (previous.priorRevision !== expectedRevision || previous.priorGeneration !== expectedGeneration
          || previous.requestArguments != null && releaseIdentitySha256(previous.requestArguments) !== releaseIdentitySha256(requestArguments)
          || releaseIdentitySha256(previous.selection) !== releaseIdentitySha256(selection)
          || JSON.stringify(previous.taskIds) !== JSON.stringify(selectedTaskIds)
          || releaseMetadata != null && (previous.releaseMetadata == null || releaseIdentitySha256(previous.releaseMetadata) !== releaseIdentitySha256(requestArguments.releaseMetadata))) throw new Error("Amendment request identity changed");
      return { accepted: true, duplicate: true, operationId, amendment: previous, revision: previous.priorRevision + 1 };
    }
    const selection = testSelection == null ? effectiveTestSelection(current) : requestArguments.testSelection;
    const selectedTaskIds = taskIds == null ? effectiveReleaseTaskIds(current) : requestArguments.taskIds;
    if (expectedRevision !== current.revision || expectedGeneration !== current.currentGeneration) {
      return { accepted: false, reason: "stale-revision", operation: current };
    }
    const firstCompose = current.currentGeneration === 0
      ? failedFirstComposeRecovery(this.store.snapshot(operationId)) : null;
    if (current.owner || !["waiting", "failed"].includes(current.state)
        || current.currentGeneration === 0 && (!firstCompose || this.#running.has(operationId) || this.#scheduled.has(operationId)
          || typeof this.recoverFirstCompose !== "function")) {
      return { accepted: false, reason: "ineligible", operation: current };
    }
    if (firstCompose && (taskScope !== "all_await" || taskIds == null || testSelection == null
        || effectiveReleaseMetadata(current) != null && releaseMetadata == null)) {
      return { accepted: false, reason: "release-inputs-required", operation: current };
    }
    if (current.waitReason?.code === "release_inputs_changed"
        && (taskIds == null || testSelection == null || effectiveReleaseMetadata(current) != null && releaseMetadata == null)) {
      return { accepted: false, reason: "release-inputs-required", operation: current };
    }
    if (waitingForChangedInputs(current)) {
      const future = this.store.latestStep(operationId, current.currentGeneration + 1, "compose");
      if (future && future.status !== "failed"
          || this.store.generation(operationId, current.currentGeneration + 1)) {
        return { accepted: false, reason: "preparation-effect-unknown", operation: current };
      }
    }
    const generation = this.store.generation(operationId, current.currentGeneration);
    if (!generation && !firstCompose) throw new Error("Original generation is missing");
    const executorBoundary = recipeExecutor == null ? null : failedValidationAmendmentBoundary(this.store.snapshot(operationId));
    if (recipeExecutor != null && (!executorBoundary || this.#running.has(operationId) || this.#scheduled.has(operationId)
        || typeof this.verifyRecipeExecutor !== "function")) return { accepted: false, reason: "recipe-executor-update-ineligible", operation: current };
    if (recipeExecutor != null && (taskScope !== "all_await" || taskIds == null || testSelection == null || releaseMetadata == null)) {
      return { accepted: false, reason: "release-inputs-required", operation: current };
    }
    const verifiedExecutor = recipeExecutor == null ? null
      : await this.verifyRecipeExecutor({ operation: current, generation, executor: requestArguments.recipeExecutor });
    const boundary = reconcileUnknown ? failedValidationAmendmentBoundary(this.store.snapshot(operationId)) : null;
    if (reconcileUnknown && !boundary) throw new Error("Test selection failed-validation proof changed");
    const scope = taskScope == null ? effectiveReleaseTaskScope(current) : requestArguments.taskScope;
    const commit = async (taskSelection = null, validateBeforeCommit = async () => {}, candidates = null) => {
    if (firstCompose && (!taskSelection?.length || !candidates?.length
        || candidates.some(item => item.kind !== "uncaptured-first-generation-v1" || !item.preparedSource))) {
      throw new Error("First compose amendment requires positively uncaptured prepared custody");
    }
    const readbacks = [];
    for (const target of firstCompose ? [] : releaseApprovedTargets(current)) {
      const evidence = normalizeReadback(await this.readTarget({ operation: current, generation, target }));
      if (evidence.status !== "not_applied") throw new Error(`Original publication effect is ${evidence.status}`);
      readbacks.push({ targetId: target.targetId, generation: current.currentGeneration, evidence });
    }
    await validateBeforeCommit();
    if (reconcileUnknown || verifiedExecutor) {
      for (const target of releaseApprovedTargets(current)) {
        const fresh = normalizeReadback(await this.readTarget({ operation: current, generation, target }));
        if (releaseIdentitySha256(fresh) !== releaseIdentitySha256(readbacks.find(item => item.targetId === target.targetId).evidence)) {
          throw new Error("Test selection publication absence changed before admission");
        }
      }
    }
    if (verifiedExecutor) await verifiedExecutor.validate();
    const firstContents = firstCompose ? { ...firstCompose, requestId, operationId, priorGeneration: 0,
      priorRevision: current.revision, authorizationFingerprint: current.authorization.fingerprint,
      input: releaseCompositionInput(current), candidates,
      priorFailure: { completedAt: current.completedAt, error: current.lastError } } : null;
    const composeRecovery = failedCompositionRecovery(this.store.snapshot(operationId));
    const capturedTaskIds = taskSelection ? [...new Set(taskSelection.map(item => item.taskId))].sort() : selectedTaskIds;
    const contents = { requestId, requestArguments, selection, taskIds: capturedTaskIds, taskSelection,
      ...(verifiedExecutor ? { recipeExecutorUpdate: { executor: verifiedExecutor.executor,
        previousExecutor: verifiedExecutor.previousExecutor, generation: verifiedExecutor.generation,
        releaseVersion: verifiedExecutor.releaseVersion, boundary: executorBoundary } } : {}),
      ...(reconcileUnknown ? { admission: { kind: "uncaptured-test-selection-amendment-v1", boundary,
        amendmentsSha256: releaseIdentitySha256(current.testSelectionAmendments ?? []) } } : {}),
      ...(scope == null ? {} : { taskScope: scope }),
      ...(composeRecovery ? { composeRecovery } : {}),
      ...(firstContents ? { firstComposeRecovery: { ...firstContents, identitySha256: releaseIdentitySha256(firstContents) } } : {}),
      ...(releaseMetadata == null ? {} : { releaseMetadata: requestArguments.releaseMetadata }), priorRevision: current.revision, priorGeneration: current.currentGeneration,
      authorizationFingerprint: current.authorization.fingerprint,
      priorFailure: { state: current.state, completedAt: current.completedAt, error: current.lastError },
      priorPublicationEffects: current.publicationEffects, priorWaitReason: current.waitReason, priorResumeState: current.resumeState, readbacks };
    const amendment = { ...contents, identitySha256: releaseIdentitySha256(contents) };
    const result = this.store.transition(operationId, { state: "compose", currentStep: "compose", lastError: null,
      ...(verifiedExecutor ? {} : { publicationEffects: {} }), nextAction: "compose the original release with explicit test selection" }, {
      expectedRevision, testSelectionAmendment: amendment, eventKind: "operation.test-selection-amended",
      event: { operationId, amendment },
    });
    if (result.applied) { this.#observe(operationId); this.#schedule(operationId); }
    return { accepted: result.applied, reason: result.reason, operationId, revision: result.operation.revision, amendment };
    };
    if (taskIds != null || scope === "all_await") {
      if (typeof this.withTaskSelection !== "function") throw new Error("Accepted Task selection owner is unavailable");
      const selectedOperation = firstCompose ? { ...current, testSelectionAmendments: [...(current.testSelectionAmendments ?? []),
        { selection, taskIds: selectedTaskIds, taskScope: scope,
          ...(releaseMetadata == null ? {} : { releaseMetadata: requestArguments.releaseMetadata }) }] } : current;
      return this.withTaskSelection({ operation: selectedOperation, requestId, firstCompose: Boolean(firstCompose), taskIds: taskIds == null && scope === "all_await" ? null : selectedTaskIds,
        taskScope: scope, commit });
    }
    return commit();
  }

  async #recoverReviewedMain(operationId, { requestId, reviewedMain }) {
    const current = this.store.get(requiredText(operationId, "operationId"));
    if (!current) throw new Error("release operation was not found");
    this.#observe(current.operationId);
    const binding = reviewedMainBinding(current, reviewedMain);
    if (binding.expectedRevision !== current.revision) return { accepted: false, reason: "stale-revision", operation: current };
    if (!failedComposeRecoveryEligible(current)) return { accepted: false, reason: "ineligible", operation: current };
    if (typeof requestId !== "string" || !requestId.trim()) throw new TypeError("Recovery requestId must be a primitive string");
    if (typeof this.withReviewedMainRecovery !== "function") throw new Error("Reviewed-main recovery verification is unavailable");
    return this.withReviewedMainRecovery({ workspaceId: current.workspaceId,
      taskIds: effectiveReleaseTaskIds(current), approvedRepositories: binding.approvedRepositories,
      commit: async (authority, validateBeforeCommit) => {
        if (releaseIdentitySha256(authority.approvedRepositories) !== releaseIdentitySha256(binding.approvedRepositories)) {
          throw new Error("Reviewed-main verified repository binding changed");
        }
        const generation = this.store.generation(current.operationId, current.currentGeneration);
        if (!generation) throw new Error("Original publication generation is missing");
        const readbacks = [];
        for (const target of current.authorization.approvedTargets) {
          const readback = normalizeReadback(await this.readTarget({ operation: current, generation, target, reviewedMain: authority }));
          if (readback.status !== "not_applied") throw new Error(`Original publication effect readback is ${readback.status}`);
          readbacks.push({ targetId: target.targetId, generation: generation.generation, evidence: readback });
        }
        await validateBeforeCommit();
        const contents = { ...authority, requestId, priorRevision: current.revision, priorGeneration: current.currentGeneration,
          previousBinding: current.reviewedMain?.identitySha256 ?? null,
          priorFailure: { completedAt: current.completedAt, error: current.lastError },
          authorizationFingerprint: current.authorization.fingerprint, readbacks };
        const recovery = { ...contents, identitySha256: releaseIdentitySha256(contents) };
        const result = this.store.transition(current.operationId, { state: "compose", currentStep: "compose",
          lastError: null, nextAction: "compose current reviewed main with the original selected set" }, {
          expectedRevision: binding.expectedRevision, reviewedMainRecovery: recovery, eventKind: "operation.reviewed-main-rebound",
          event: { operationId: current.operationId, state: "compose", reviewedMain: recovery },
        });
        if (result.applied) this.#schedule(current.operationId);
        return { accepted: result.applied, reason: result.reason, operationId: current.operationId,
          state: result.operation.state, revision: result.operation.revision };
      } });
  }

  wakeForTask(taskId, { workspaceId = null } = {}) {
    const selectedTaskId = requiredText(taskId, "taskId");
    const accepted = this.prepareForTaskAcceptance(selectedTaskId, { workspaceId }).map((item) => item.operationId);
    const operations = this.store.forTask(selectedTaskId, { workspaceId });
    for (const operation of operations) {
      if (releaseOperationIsTerminal(operation)) continue;
      if (operation.state === "waiting" && operation.waitReason?.code === "correction_required") {
        const resumed = this.continue(operation.operationId);
        if (resumed.accepted && !accepted.includes(operation.operationId)) accepted.push(operation.operationId);
      }
    }
    return accepted;
  }

  prepareForTaskAcceptance(taskId, { workspaceId = null } = {}) {
    const operations = this.store.forTask(requiredText(taskId, "taskId"), { workspaceId });
    const prepared = [];
    for (const operation of operations) {
      if (releaseOperationIsTerminal(operation)) continue;
      let current = operation;
      for (;;) {
        // Acceptance proves neither a failed test's correction nor its affected
        // inputs. Preserve the idle original for its existing RM amendment.
        if (waitingForExplicitAmendment(current)) break;
        if (current.publicationEffects?.publishStarted) {
          prepared.push({ operationId: current.operationId, generation: current.currentGeneration, preserved: true });
          break;
        }
        if (!["validate", "publish", "waiting", "compose"].includes(current.state)) break;
        if (current.state === "waiting"
            && current.waitReason?.code !== "correction_required") break;
        const requiresAmendment = changedAmendedInputs(current);
        const revokedOwner = current.owner ? {
          ...current.owner,
          epoch: current.owner.epoch + 1,
          heartbeatAt: this.now(),
          leaseExpiresAt: this.now(),
        } : null;
        // Fence progression while the existing owner settles its original local
        // receipt and releases normally. No replacement owner or epoch is needed.
        const transitioned = this.store.transition(current.operationId, requiresAmendment ? amendedInputsWait() : {
          state: "compose",
          currentStep: "compose",
          owner: revokedOwner,
          nextAction: "compose corrected accepted results before publication",
          lastError: null,
        }, {
          expectedRevision: current.revision,
          eventKind: "operation.selection-changed",
          event: { operationId: current.operationId, taskId: String(taskId), priorGeneration: current.currentGeneration },
        });
        if (transitioned.applied) {
          if (!requiresAmendment) this.#schedule(current.operationId);
          prepared.push(requiresAmendment
            ? { operationId: current.operationId, generation: current.currentGeneration, amendmentRequired: true }
            : { operationId: current.operationId, generation: current.currentGeneration + 1, recomposed: true });
          break;
        }
        if (transitioned.reason !== "stale-revision") {
          throw new Error(`release selection CAS failed: ${transitioned.reason}`);
        }
        current = this.store.get(current.operationId);
        if (!current || releaseOperationIsTerminal(current)) break;
      }
    }
    return prepared;
  }

  recover() {
    const operations = this.store.active();
    for (const operation of operations) {
      if (operation.state === "waiting") this.#scheduleRetry(operation);
      else this.#schedule(operation.operationId);
    }
    this.#scheduleDelivery(0);
    return { scheduled: operations.map((operation) => operation.operationId) };
  }

  async deliverPendingEvents({ limit = 100 } = {}) {
    if (!this.deliverEvent) return { delivered: 0, failed: 0, skipped: true };
    if (this.#deliveryRunning) {
      this.#deliveryRerun = true;
      return { delivered: 0, failed: 0, skipped: true };
    }
    this.#deliveryRunning = true;
    let delivered = 0;
    let failed = 0;
    let read = 0;
    let retryAttempt = 0;
    try {
      do {
        this.#deliveryRerun = false;
        const events = this.store.pendingEvents({ limit });
        read = Math.max(read, events.length);
        for (const event of events) {
          try {
            await this.deliverEvent(event);
            this.store.settleEvent(event, { delivered: true });
            delivered += 1;
          } catch (error) {
            this.store.settleEvent(event, { delivered: false, error });
            failed += 1;
            retryAttempt = Math.max(retryAttempt, Number(event.attempts) + 1);
          }
        }
      } while (this.#deliveryRerun);
    } finally {
      this.#deliveryRunning = false;
    }
    if (failed || read >= limit) {
      const delay = failed
        ? Math.min(60_000, this.deliveryRetryMs * (2 ** Math.min(Math.max(0, retryAttempt - 1), 6)))
        : 0;
      this.#scheduleDelivery(delay);
    }
    return { delivered, failed };
  }

  #scheduleDelivery(delayMs) {
    if (!this.deliverEvent || this.#deliveryTimer) return;
    this.#deliveryTimer = setTimeout(() => {
      this.#deliveryTimer = null;
      void this.deliverPendingEvents().catch(() => this.#scheduleDelivery(this.deliveryRetryMs));
    }, Math.max(0, delayMs));
    this.#deliveryTimer.unref?.();
  }

  async drain(operationId) {
    const id = requiredText(operationId, "operationId");
    while (this.#scheduled.has(id) || this.#running.has(id) || this.#ownedRetries.has(id)) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return this.get(id);
  }

  async drainAddressed({ requestId, operationId, taskId } = {}) {
    // Local lifetime bookkeeping is not recovery/admission. Read the durable
    // identity of work already scheduled by this consumer and never wake it.
    const pending = new Set([...this.#scheduled, ...this.#running, ...this.#ownedRetries]);
    for (const id of pending) {
      const original = this.store.get(id);
      if (original && (operationId ? original.operationId === operationId
        : taskId ? effectiveReleaseTaskIds(original).includes(taskId)
        : typeof requestId === "string" && original.requestId === requestId)) {
        await this.drain(id);
      }
    }
  }

  #schedule(operationId) {
    // A wake cannot discard a continuation still awaited by this exact worker.
    if (this.#scheduled.has(operationId) || this.#running.has(operationId)) return;
    const timer = this.#retryTimers.get(operationId);
    if (timer) clearTimeout(timer);
    this.#retryTimers.delete(operationId);
    this.#ownedRetries.delete(operationId);
    this.#scheduled.add(operationId);
    this.scheduleTask(() => {
      this.#scheduled.delete(operationId);
      return this.#run(operationId).catch(error => this.#backgroundFailure(operationId, error));
    });
  }

  async #run(operationId) {
    if (this.#running.has(operationId)) return;
    this.#running.add(operationId);
    let owned = false;
    let acquisitionDenied = null;
    let owner = null;
    let heartbeat = null;
    let persistenceUnavailable = false;
    let runFailed = false;
    let runError = null;
    let heartbeatPending = false;
    try {
      const acquired = await this.store.runOperationMutation(operationId, () => {
        const prior = this.store.get(operationId);
        const takeoverAllowed = Boolean(prior?.owner?.processId && !this.processAlive(prior.owner.processId));
        return this.store.acquire(operationId, this.ownerId, {
          leaseMs: this.leaseMs, processId: this.processId, takeoverAllowed,
        });
      });
      if (!acquired.acquired) {
        acquisitionDenied = acquired.reason;
        return;
      }
      owned = true;
      owner = acquired.operation.owner;
      heartbeat = setInterval(() => {
        if (heartbeatPending) return;
        heartbeatPending = true;
        void this.store.runOperationMutation(operationId, () =>
          this.store.heartbeat(operationId, this.ownerId, { leaseMs: this.leaseMs, epoch: owner.epoch }),
          { persistence: { method: "heartbeat", ownerEpoch: owner.epoch } })
          .catch(() => {}).finally(() => { heartbeatPending = false; });
      }, Math.max(50, Math.floor(this.leaseMs / 3)));
      heartbeat.unref?.();
      let operation = acquired.operation;
      while (operation && !releaseOperationIsTerminal(operation) && operation.state !== "waiting") {
        const beat = await this.#persist(operationId, owner, "heartbeat", () =>
          this.store.heartbeat(operationId, this.ownerId, { leaseMs: this.leaseMs, epoch: owner.epoch }));
        if (!beat.applied) break;
        try {
          if (operation.state === "compose") operation = await this.#compose(operation, owner);
          else if (operation.state === "validate") operation = await this.#validate(operation, owner);
          else if (operation.state === "publish") operation = await this.#publish(operation, owner);
          else if (operation.state === "finalize") operation = await this.#finalize(operation, owner);
          else throw new Error(`unsupported release operation state: ${operation.state}`);
        } catch (error) {
          if (this.store.isContentionError(error)) throw error;
          const latest = await this.#persist(operationId, null, "failure-owner-read", () => this.store.get(operationId)) ?? operation;
          if (!ownsRelease(latest, owner) || waitingForChangedInputs(latest)) break;
          if (error?.code === "RELEASE_RESULT_LINEAGE_MISMATCH" && this.requestCorrection) {
            try {
              const correction = await this.requestCorrection({ operation: latest, error });
              error.correctionOperationId = correction?.operationId ?? null;
            } catch (correctionError) {
              const unavailable = new Error(`Automatic correction request failed: ${correctionError.message}`, {
                cause: correctionError,
              });
              unavailable.code = "RELEASE_EXTERNAL_CONDITION";
              unavailable.retryAfterMs = this.retryDelayMs;
              error = unavailable;
            }
          }
          const patch = classifiedFailure(error, latest.state, this.now, this.retryDelayMs);
          const failed = await this.#persist(operationId, owner, "record-failure", () => {
            const current = this.store.get(operationId);
            return this.store.transition(operationId, patch, {
              expectedRevision: current.revision, expectedOwner: owner,
              eventKind: patch.state === "waiting" ? "operation.waiting" : "operation.failed",
            });
          });
          operation = failed.operation;
        }
      }
    } catch (error) {
      runFailed = true;
      runError = error;
      persistenceUnavailable = this.store.isContentionError(error);
      throw error;
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      let current = null;
      try {
        current = await this.store.runOperationMutation(operationId, () =>
          owned ? this.store.release(operationId, owner) : this.store.get(operationId),
          { persistence: { method: owned ? "release-owner" : "read-owner", ownerEpoch: owner?.epoch } });
      } catch (error) {
        if (runError) runError.settlementError = error;
        this.#backgroundFailure(operationId, runError ?? error, owner);
        persistenceUnavailable = this.store.isContentionError(error);
        runFailed = true;
      } finally {
        this.#running.delete(operationId);
      }
      if (current?.state === RELEASE_OPERATION_STATES.DONE && current.currentGeneration > 0) {
        const generation = this.store.generation(current.operationId, current.currentGeneration);
        if (generation) await this.cleanupGeneration?.({ operation: current, generation }).catch(() => {});
      }
      if (persistenceUnavailable) this.#scheduleOwnedRetry(operationId);
      else if (acquisitionDenied === "owned") this.#scheduleOwnedRetry(operationId, null, false);
      else if (owned && !runFailed) {
        if (current?.state === "waiting") this.#scheduleRetry(current);
        else if (current && !releaseOperationIsTerminal(current)) this.#schedule(operationId);
      }
      await this.deliverPendingEvents().catch(() => {});
    }
  }

  #backgroundFailure(operationId, error, ownerToRelease = null) {
    console.warn("Release background operation unavailable", {
      operationId,
      code: String(error?.code ?? "RELEASE_BACKGROUND_ERROR").slice(0, 64),
      sqliteCode: Number(error?.errcode) || null,
    });
    if (this.store.isContentionError(error)) this.#scheduleOwnedRetry(operationId, ownerToRelease);
  }

  #scheduleOwnedRetry(operationId, ownerToRelease = null, retainLifetime = true) {
    if (this.#retryTimers.has(operationId)) return;
    if (retainLifetime) this.#ownedRetries.add(operationId);
    const timer = setTimeout(() => {
      this.#retryTimers.delete(operationId);
      this.#ownedRetries.delete(operationId);
      void this.store.runOperationMutation(operationId, () => {
        if (ownerToRelease) this.store.release(operationId, ownerToRelease);
        const current = this.store.get(operationId);
        if (current?.state === "waiting") this.#scheduleRetry(current);
        else if (current && !releaseOperationIsTerminal(current)) this.#schedule(operationId);
      }).catch(error => this.#backgroundFailure(operationId, error, ownerToRelease));
    }, this.retryDelayMs);
    timer.unref?.();
    this.#retryTimers.set(operationId, timer);
  }

  #scheduleRetry(operation) {
    const retryAtMs = Date.parse(String(operation?.waitReason?.retryAt ?? ""));
    if (!Number.isFinite(retryAtMs)) return;
    const delay = Math.max(0, retryAtMs - Date.parse(this.now()));
    const existing = this.#retryTimers.get(operation.operationId);
    if (existing) clearTimeout(existing);
    this.#ownedRetries.delete(operation.operationId);
    const timer = setTimeout(() => {
      this.#retryTimers.delete(operation.operationId);
      void this.store.runOperationMutation(operation.operationId, () => {
        const current = this.store.get(operation.operationId);
        if (current?.state !== "waiting" || current.revision !== operation.revision) return;
        this.continue(operation.operationId);
      }).catch(error => this.#backgroundFailure(operation.operationId, error));
    }, Math.min(delay, 2_147_000_000));
    timer.unref?.();
    this.#retryTimers.set(operation.operationId, timer);
  }

  async #discardSupersededFailedValidation(operation) {
    if (!this.cleanupGeneration || operation.currentGeneration < 1
        || operation.publicationEffects?.publishStarted) return;
    try {
      const receipt = this.store.latestStep(operation.operationId, operation.currentGeneration, "validate");
      if (receipt?.status !== "failed") return;
      const prior = this.store.generation(operation.operationId, operation.currentGeneration);
      if (!prior) return;
      const warnings = await this.cleanupGeneration({ operation, generation: prior });
      if (warnings?.length) console.warn("Release generation cleanup retained evidence after error", warnings);
    } catch (error) {
      console.warn("Release generation cleanup retained the prior candidate", error);
    }
  }

  async #compose(operation, owner) {
    const amendment = operation.testSelectionAmendments?.at(-1);
    const recovery = amendment?.priorGeneration === operation.currentGeneration ? amendment.composeRecovery : null;
    const generationNumber = recovery?.nextGeneration ?? operation.currentGeneration + 1;
    if (recovery) {
      const original = await this.#persist(operation.operationId, owner, "generation-read", () => this.store.generation(operation.operationId, operation.currentGeneration));
      if (!original) throw new Error("Original generation is missing");
      for (const target of releaseApprovedTargets(operation)) {
        const evidence = normalizeReadback(await this.readTarget({ operation, generation: original, target }));
        if (evidence.status !== "not_applied") {
          const error = new Error(`Original publication effect is ${evidence.status}`);
          error.code = "RELEASE_EXTERNAL_EFFECT_UNKNOWN";
          throw error;
        }
      }
    }
    const input = releaseCompositionInput(operation);
    const started = await this.#beginStep({
      operationId: operation.operationId,
      generation: generationNumber,
      stepId: "compose",
      input,
      expectedOwner: owner,
    });
    const existingGeneration = await this.#persist(operation.operationId, owner, "generation-read", () => this.store.generation(operation.operationId, generationNumber));
    if (!started.created && ["intent", "unknown"].includes(started.receipt.status) && existingGeneration) {
      await this.#finishStep(started.receipt, {
        status: "applied",
        effect: { identitySha256: existingGeneration.identitySha256 },
        expectedOwner: owner,
      });
      const advanced = await this.#advanceComposed(operation, existingGeneration, owner);
      await this.#discardSupersededFailedValidation(operation);
      return advanced;
    }
    if (!started.created && started.receipt.status === "unknown") {
      const error = new Error("composition intent has no authoritative local outcome");
      error.code = "RELEASE_CORRECTION_REQUIRED";
      throw error;
    }
    if (!started.created && started.receipt.status === "applied") {
      const generation = this.store.generation(operation.operationId, generationNumber);
      const recordedIdentity = String(started.receipt.effect?.identitySha256 ?? "").trim();
      if (!generation || (recordedIdentity && generation.identitySha256 !== recordedIdentity)) {
        throw new Error("composed generation receipt does not match immutable candidate evidence");
      }
      const advanced = await this.#advanceComposed(operation, generation, owner);
      await this.#discardSupersededFailedValidation(operation);
      return advanced;
    }
    let composedGeneration = null;
    try {
      const firstRecovery = operation.currentGeneration === 0
        ? [operation.testSelectionAmendments?.at(-1)?.firstComposeRecovery, operation.firstComposeRecovery]
          .filter(Boolean).sort((a, b) => b.priorRevision - a.priorRevision)[0] : null;
      const composed = firstRecovery
        ? await this.recoverFirstCompose({ operation, generation: 1, recovery: firstRecovery,
          validateBeforeCommit: async () => this.#assertOwner(operation.operationId, owner) })
        : await this.compose({ operation, generation: generationNumber });
      if (effectiveTestSelection(operation) && typeof this.resolveTestPlans !== "function") throw new Error("Release test inventory owner is unavailable");
      const generation = createCandidateGeneration({
        ...composed,
        ...(effectiveReleaseTaskScope(operation) === "all_await"
          ? { authorizedTaskIds: composed.authorizedTaskIds }
          : operation.testSelectionAmendments?.length ? { authorizedTaskIds: effectiveReleaseTaskIds(operation) } : {}),
        ...(effectiveTestSelection(operation) ? { testPlans: await this.resolveTestPlans(composed.candidates, effectiveTestSelection(operation), operation, generationNumber),
          testSelectionAmendmentId: operation.testSelectionAmendments?.at(-1)?.identitySha256 ?? null } : {}),
        operationId: operation.operationId,
        generation: generationNumber,
        supersedesGeneration: operation.currentGeneration || null,
        runnerVersion: operation.runnerVersion,
        createdAt: started.receipt.createdAt,
      });
      composedGeneration = generation;
      await this.#persist(operation.operationId, owner, "put-generation", () =>
        this.store.putGeneration(generation, { expectedOwner: owner }), { generation: generationNumber });
      await this.#finishStep(started.receipt, {
        status: "applied",
        effect: { identitySha256: generation.identitySha256 }, expectedOwner: owner,
      });
      const advanced = await this.#advanceComposed(operation, generation, owner);
      await this.#discardSupersededFailedValidation(operation);
      return advanced;
    } catch (error) {
      const saved = composedGeneration && await this.#persist(operation.operationId, owner, "generation-read", () => this.store.generation(operation.operationId, generationNumber));
      if (saved?.identitySha256 === composedGeneration?.identitySha256 && saved) {
        await this.#persist(operation.operationId, owner, "owner-read", () => this.#assertOwner(operation.operationId, owner));
        await this.#finishStep(started.receipt, { status: "applied",
          effect: { identitySha256: saved.identitySha256 }, expectedOwner: owner });
        return this.#advanceComposed(operation, saved, owner);
      }
      await this.#finishStep(started.receipt, {
        status: ["AWAIT_PREPARATION_UNKNOWN", "AWAIT_ACCEPTANCE_UNKNOWN"].includes(error?.code) ? "unknown" : "failed",
        error, expectedOwner: owner });
      throw error;
    }
  }

  async #advanceComposed(operation, generation, owner) {
    const candidate = { currentGeneration: generation.generation, selectedResults: generation.selectedResults };
    const advance = () => this.#advance(operation.operationId, "validate", {
      ...candidate, nextAction: "validate immutable candidate generation",
    }, owner);
    if (!(operation.testSelectionAmendments?.at(-1)?.firstComposeRecovery ?? operation.firstComposeRecovery)
        || operation.currentGeneration !== 0) return advance();
    return this.reservePublication({ operation, generation, reserve: advance,
      recompose: () => this.#advance(operation.operationId, "waiting", { ...candidate,
        resumeState: "compose", waitReason: { code: "release_inputs_changed",
          message: "Accepted inputs changed after the recovered frozen first generation" },
        nextAction: "amend this original release with the corrected whole accepted set and metadata",
      }, owner) });
  }

  async #validate(operation, owner) {
    const generation = await this.#persist(operation.operationId, owner, "generation-read", () => this.#generation(operation));
    const started = await this.#beginStep({
      operationId: operation.operationId,
      generation: generation.generation,
      stepId: "validate",
      input: { candidate: generation.identitySha256, mode: operation.authorization.validationMode,
        ...(generation.testPlans ? { testPlans: generation.testPlans } : {}) },
      expectedOwner: owner,
    });
    if (!started.created && started.receipt.status === "applied") {
      return this.#advance(operation.operationId, "publish", { nextAction: "publish authorized targets" }, owner);
    }
    let evidence;
    try {
      evidence = await this.validate({ operation, generation });
    } catch (cause) {
      await this.#finishStep(started.receipt, { status: "failed", error: cause, expectedOwner: owner });
      const error = cause instanceof Error ? cause : new Error(String(cause));
      if (!error.code) error.code = "RELEASE_VALIDATION_FAILED";
      throw error;
    }
    await this.#finishStep(started.receipt, { status: "applied", effect: evidence ?? { status: "passed" }, expectedOwner: owner });
    return this.#advance(operation.operationId, "publish", { nextAction: "publish authorized targets" }, owner);
  }

  async #publish(operation, owner) {
    const generation = await this.#persist(operation.operationId, owner, "generation-read", () => this.#generation(operation));
    let latest = await this.#persist(operation.operationId, owner, "owner-read", () => this.store.get(operation.operationId));
    if (!latest.publicationEffects?.publishStarted
        || latest.publicationEffects.generation !== generation.generation) {
      // Selection is awaited under the adapter's Await boundary. A heartbeat may
      // advance the revision there; it cannot authorize a different publication.
      const transitionBoundary = (patch, options) => this.#persist(operation.operationId, owner, "reserve-publication", () => {
        const current = this.store.get(latest.operationId);
        if (!ownsRelease(current, owner)) return { applied: false, reason: "owner-fenced" };
        const sameGeneration = current.currentGeneration === generation.generation
          && this.#generation(current).identitySha256 === generation.identitySha256
          && releaseIdentitySha256(current.selectedResults) === releaseIdentitySha256(latest.selectedResults);
        if (sameGeneration && (patch.publicationEffects
          && releaseIdentitySha256(current.publicationEffects) === releaseIdentitySha256(patch.publicationEffects)
          || patch.state === "compose" && current.state === "compose")) {
          return { applied: true, operation: current };
        }
        if (current.state !== "publish" || current.currentGeneration !== generation.generation
            || this.#generation(current).identitySha256 !== generation.identitySha256
            || releaseIdentitySha256(current.selectedResults) !== releaseIdentitySha256(latest.selectedResults)
            || releaseIdentitySha256(current.publicationEffects) !== releaseIdentitySha256(latest.publicationEffects)) {
          return { applied: false, reason: "publication-boundary-changed" };
        }
        return this.store.transition(current.operationId, patch, {
          ...options, expectedRevision: current.revision, expectedOwner: owner,
        });
      });
      const boundary = await this.reservePublication({
        operation: latest,
        generation,
        reserve: () => transitionBoundary({
          publicationEffects: {
            ...latest.publicationEffects,
            generation: generation.generation,
            publishStarted: {
              generation: generation.generation,
              candidate: generation.identitySha256,
              at: this.now(),
            },
          },
          nextAction: "publish exact reserved generation",
        }, {
          emitEvent: false,
        }),
        recompose: () => transitionBoundary(changedAmendedInputs(latest) ? amendedInputsWait() : {
          state: "compose",
          currentStep: "compose",
          nextAction: "compose the accepted selection before publication",
          lastError: null,
        }, {
          eventKind: "operation.selection-changed",
        }),
      });
      if (!boundary.applied) throw new Error(`release publication reservation failed: ${boundary.reason}`);
      latest = boundary.operation;
      if (["compose", "waiting"].includes(latest.state)) return latest;
    }
    let effects = targetEffects(latest);
    for (const target of releaseApprovedTargets(latest)) {
      if (publishedTarget(effects[target.targetId])) continue;
      const stepId = `publish:${target.targetId}`;
      const input = { candidate: generation.identitySha256, target };
      const started = await this.#beginStep({
        operationId: latest.operationId,
        generation: generation.generation,
        stepId,
        input,
        expectedOwner: owner,
      });
      let effect = null;
      if (!started.created && started.receipt.status === "applied") effect = started.receipt.effect;
      if (!started.created && ["intent", "unknown"].includes(started.receipt.status)) {
        const readback = normalizeReadback(await this.readTarget({
          operation: latest, generation, target, receipt: started.receipt,
        }));
        if (publishedTarget(readback)) effect = readback;
        else if (readback.status === "unknown") {
          await this.#finishStep(started.receipt, { status: "unknown", effect: readback, reconcileCursor: readback.cursor ?? null, expectedOwner: owner });
          const error = new Error(`publication effect for ${target.targetId} is unknown`);
          error.code = "RELEASE_EXTERNAL_EFFECT_UNKNOWN";
          throw error;
        }
      }
      if (!effect) {
        try {
          await this.#persist(operation.operationId, owner, "owner-read", () => this.#assertOwner(operation.operationId, owner));
          effect = normalizeReadback(await this.publishTarget({
            operation: latest, generation, target, receipt: started.receipt,
          }));
        } catch (cause) {
          const readback = normalizeReadback(await this.readTarget({
            operation: latest, generation, target, receipt: started.receipt, cause,
          }));
          if (publishedTarget(readback)) effect = readback;
          else {
            await this.#finishStep(started.receipt, {
              status: ["not_applied", "partial"].includes(readback.status) ? "failed" : "unknown",
              effect: readback,
              error: cause,
              reconcileCursor: readback.cursor ?? null,
              expectedOwner: owner,
            });
            if (readback.status === "not_applied") throw cause;
            if (readback.status === "partial") {
              const error = new Error(`publication target ${target.targetId} has a resumable partial effect`);
              error.code = "RELEASE_EXTERNAL_CONDITION";
              throw error;
            }
            const error = new Error(`publication effect for ${target.targetId} requires readback`);
            error.code = "RELEASE_EXTERNAL_EFFECT_UNKNOWN";
            throw error;
          }
        }
      }
      if (!publishedTarget(effect)) {
        const error = new Error(`publication target ${target.targetId} did not confirm its effect`);
        error.code = ["not_applied", "partial"].includes(effect.status)
          ? "RELEASE_EXTERNAL_CONDITION"
          : "RELEASE_EXTERNAL_EFFECT_UNKNOWN";
        await this.#finishStep(started.receipt, {
          status: ["not_applied", "partial"].includes(effect.status) ? "failed" : "unknown",
          effect,
          expectedOwner: owner,
        });
        throw error;
      }
      await this.#persist(operation.operationId, owner, "owner-read", () => this.#assertOwner(operation.operationId, owner));
      await this.#finishStep(started.receipt, { status: "applied", effect, expectedOwner: owner });
      effects = { ...effects, [target.targetId]: effect };
      const saved = await this.#persist(operation.operationId, owner, "save-publication", () => {
      const beforeSave = this.store.get(latest.operationId);
      if (beforeSave.publicationEffects.generation === generation.generation
          && releaseIdentitySha256(beforeSave.publicationEffects.targets?.[target.targetId] ?? null) === releaseIdentitySha256(effect)) {
        return { applied: true, operation: beforeSave };
      }
      return this.store.transition(beforeSave.operationId, {
        publicationEffects: { ...beforeSave.publicationEffects, generation: generation.generation, targets: effects },
        nextAction: "publish remaining authorized targets",
      }, {
        expectedRevision: beforeSave.revision,
        expectedOwner: owner,
        eventKind: "operation.target-published",
        event: { operationId: beforeSave.operationId, generation: generation.generation, targetId: target.targetId, effect },
      });
      });
      if (!saved.applied) throw new Error("release operation changed while recording target publication");
      latest = saved.operation;
    }
    return this.#advance(operation.operationId, "finalize", { nextAction: "finalize exact published results" }, owner);
  }

  async #finalize(operation, owner) {
    const generation = await this.#persist(operation.operationId, owner, "generation-read", () => this.#generation(operation));
    const started = await this.#beginStep({
      operationId: operation.operationId,
      generation: generation.generation,
      stepId: "finalize",
      input: {
        candidate: generation.identitySha256,
        effects: operation.publicationEffects,
        selectedResults: generation.selectedResults,
      },
      expectedOwner: owner,
    });
    if (!started.created && started.receipt.status === "applied") {
      return this.#advance(operation.operationId, "done", { lastError: null }, owner);
    }
    let effect;
    try {
      effect = await this.finalize({ operation, generation });
    } catch (error) {
      await this.#finishStep(started.receipt, { status: "failed", error,
        ...(error?.finalization ? { effect: error.finalization } : {}), expectedOwner: owner });
      const wrapped = error instanceof Error ? error : new Error(String(error));
      if (!wrapped.code) wrapped.code = "RELEASE_EXTERNAL_CONDITION";
      throw wrapped;
    }
    await this.#finishStep(started.receipt, { status: "applied", effect: effect ?? { status: "completed" }, expectedOwner: owner });
    return this.#advance(operation.operationId, "done", { lastError: null }, owner);
  }

  #generation(operation) {
    const generation = this.store.generation(operation.operationId, operation.currentGeneration);
    if (!generation) throw new Error("release operation has no immutable current generation");
    return generation;
  }

  #assertOwner(operationId, owner) {
    if (!ownsRelease(this.store.get(operationId), owner)) {
      const error = new Error("release operation owner epoch changed");
      error.code = "RELEASE_OWNER_FENCED";
      throw error;
    }
  }

  async #advance(operationId, state, patch = {}, owner = null) {
    // Read an already committed identical transition after a lost SQL reply.
    // Every write still uses the original owner epoch and a fresh row CAS.
    return this.#persist(operationId, null, "advance", () => {
    const current = this.store.get(operationId);
    if (waitingForChangedInputs(current)) {
      if (state !== "validate" || patch.currentGeneration == null || patch.currentGeneration <= current.currentGeneration) return current;
      // A compose already in flight may freeze its original outcome, but never
      // validate/publish it. Join that immutable evidence before idle amendment.
      const settled = this.store.transition(operationId, {
        currentGeneration: patch.currentGeneration, selectedResults: patch.selectedResults,
      }, { expectedRevision: current.revision, expectedOwner: owner, emitEvent: false });
      if (!settled.applied) throw new Error(`release composition could not settle: ${settled.reason}`);
      return settled.operation;
    }
    if (current.state === state && Object.entries(patch).every(([key, value]) =>
      value === undefined || releaseIdentitySha256(current[key]) === releaseIdentitySha256(value))) return current;
    const result = this.store.transition(operationId, {
      ...patch,
      state,
      currentStep: state === "done" ? null : state,
      attempt: current.attempt + 1,
      lastError: patch.lastError === undefined ? null : patch.lastError,
    }, {
      expectedRevision: current.revision,
      expectedOwner: owner,
      eventKind: state === "done" ? "operation.completed" : "operation.progress",
    }, { ownerEpoch: owner?.epoch });
    if (!result.applied) throw new Error(`release operation could not advance: ${result.reason}`);
    return result.operation;
    });
  }

  #beginStep(input) {
    return this.#persist(input.operationId, input.expectedOwner, "begin-step", () => this.store.beginStep(input),
      { generation: input.generation, step: input.stepId });
  }

  async #finishStep(receipt, options) {
    try {
      return await this.#persist(receipt.operationId, options.expectedOwner, "finish-step", () =>
        this.store.finishStep(receipt, options), { generation: receipt.generation, step: receipt.stepId,
          attempt: receipt.attempt, causeCode: options.error?.code });
    } catch (settlement) {
      if (options.error && options.error !== settlement) {
        const cause = options.error instanceof Error ? options.error : new Error(String(options.error));
        const error = new AggregateError([cause, settlement],
          `${cause.message}; release receipt settlement failed: ${settlement.message}`, { cause });
        error.code = settlement.code ?? cause.code;
        error.errcode = settlement.errcode;
        throw error;
      }
      throw settlement;
    }
  }

  async #persist(operationId, owner, method, mutation, metadata = {}) {
    for (;;) {
      try {
        return await this.store.runOperationMutation(operationId, () => {
          if (owner) this.#assertOwner(operationId, owner);
          return mutation();
        }, { persistence: { method, ownerEpoch: owner?.epoch, ...metadata } });
      } catch (error) {
        if (!this.store.isContentionError(error)) throw error;
        // Retain this exact closure and the already returned effect result.
        // Exhaustion never restarts validation, Git or publication execution.
        await new Promise(resolve => {
          this.#ownedRetries.add(operationId);
          const timer = setTimeout(() => {
            this.#retryTimers.delete(operationId);
            this.#ownedRetries.delete(operationId);
            resolve();
          }, this.retryDelayMs);
          this.#retryTimers.set(operationId, timer);
        });
      }
    }
  }
}
