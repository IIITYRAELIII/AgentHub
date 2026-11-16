import { normalizeTestSelection, verifyTestPlan } from "./test-selection.mjs";
import { createHash } from "node:crypto";
import path from "node:path";
import { selectedCompositionFields } from "./task-selected-composition.mjs";
import { semanticVersion } from "./agent-hub-version.mjs";
import { normalizedRuntimeInstallation, PUBLIC_RUNTIME_INSTALLATION } from "./legacy-release-authorization.mjs";
import { normalizedRecipeAuthorization, normalizedRecipeExecutor } from "./release-recipe-authorization.mjs";


export const RELEASE_OPERATION_STATES = Object.freeze({
  COMPOSE: "compose",
  VALIDATE: "validate",
  PUBLISH: "publish",
  FINALIZE: "finalize",
  WAITING: "waiting",
  DONE: "done",
  FAILED: "failed",
});

export const RELEASE_OPERATION_STEPS = Object.freeze([
  RELEASE_OPERATION_STATES.COMPOSE,
  RELEASE_OPERATION_STATES.VALIDATE,
  RELEASE_OPERATION_STATES.PUBLISH,
  RELEASE_OPERATION_STATES.FINALIZE,
]);

const TERMINAL_STATES = new Set([
  RELEASE_OPERATION_STATES.DONE,
  RELEASE_OPERATION_STATES.FAILED,
]);
const STATE_TRANSITIONS = new Map([
  [RELEASE_OPERATION_STATES.COMPOSE, new Set(["validate", "waiting", "failed"])],
  [RELEASE_OPERATION_STATES.VALIDATE, new Set(["compose", "publish", "waiting", "failed"])],
  [RELEASE_OPERATION_STATES.PUBLISH, new Set(["compose", "finalize", "waiting", "failed"])],
  [RELEASE_OPERATION_STATES.FINALIZE, new Set(["done", "waiting", "failed"])],
  [RELEASE_OPERATION_STATES.WAITING, new Set(["compose", "validate", "publish", "finalize", "failed"])],
]);

function requiredText(value, name) {
  const normalized = String(value ?? "").trim();
  if (!normalized) throw new TypeError(`${name} is required`);
  return normalized;
}

function optionalText(value) {
  return String(value ?? "").trim() || null;
}

function timestamp(value, fallback = new Date().toISOString()) {
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stable(item)]),
  );
  return value;
}

export function releaseIdentitySha256(value) {
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

export function releaseSelectionSha256(results) {
  return releaseIdentitySha256(normalizedResults(results).map(({ tree, ...result }) => result));
}

function uniqueTextList(value, name) {
  const values = [...new Set((Array.isArray(value) ? value : [])
    .map((item) => String(item ?? "").trim()).filter(Boolean))].sort();
  if (!values.length) throw new TypeError(`${name} requires at least one value`);
  return values;
}

function normalizedTargets(value) {
  const targets = (Array.isArray(value) ? value : []).map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new TypeError("approved target must be an object");
    }
    const retainedReview = entry.nativeResolutionReview;
    if (retainedReview != null && (typeof retainedReview !== "object"
      || ![Object.prototype, null].includes(Object.getPrototypeOf(retainedReview)))) {
      throw new TypeError("Invalid exact native resolution bundle");
    }
    return {
      targetId: requiredText(entry.targetId ?? entry.id, "approved target id"),
      kind: requiredText(entry.kind, "approved target kind"),
      ...(optionalText(entry.repositoryRoot) ? { repositoryRoot: optionalText(entry.repositoryRoot) } : {}),
      ...(optionalText(entry.environment) ? { environment: optionalText(entry.environment) } : {}),
      ...(optionalText(entry.approvedLocalMainCommit)
        ? { approvedLocalMainCommit: optionalText(entry.approvedLocalMainCommit) } : {}),
      ...(optionalText(entry.approvedOriginMainCommit)
        ? { approvedOriginMainCommit: optionalText(entry.approvedOriginMainCommit) } : {}),
      // Preserve immutable historical authorization bytes, without treating
      // their obsolete native-review field as an execution capability.
      ...(entry.nativeResolutionReview != null
        ? { nativeResolutionReview: structuredClone(entry.nativeResolutionReview) } : {}),
    };
  }).sort((left, right) => left.targetId.localeCompare(right.targetId));
  if (!targets.length) throw new TypeError("approvedTargets requires at least one target");
  if (new Set(targets.map((entry) => entry.targetId)).size !== targets.length) {
    throw new TypeError("approved target ids must be unique");
  }
  return targets;
}

export function normalizeReleaseVersion(value) {
  const version = semanticVersion(value);
  if (version.prerelease.length || version.metadata) throw new TypeError("Release version must be a complete X.Y.Z public version");
  return value;
}

export function normalizedReleaseMetadata(value) {
  if (value == null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("releaseMetadata must be an object");
  const sourcePath = requiredText(value.sourcePath, "release metadata source path");
  const byteLength = Number(value.byteLength);
  if (!Number.isSafeInteger(byteLength) || byteLength < 1) {
    throw new TypeError("release metadata size is invalid or too large");
  }
  const rawSha256 = requiredText(value.rawSha256, "release metadata raw digest");
  const canonicalSha256 = requiredText(value.canonicalSha256, "release metadata canonical digest");
  if (!/^[a-f0-9]{64}$/u.test(rawSha256) || !/^[a-f0-9]{64}$/u.test(canonicalSha256)) {
    throw new TypeError("release metadata digest is invalid");
  }
  return { sourcePath, byteLength, rawSha256, canonicalSha256 };
}

export function normalizeReleaseTaskScope(value) {
  if (value !== "all_await") throw new TypeError("taskScope must be all_await");
  return value;
}

export function effectiveReleaseTaskScope(operation) {
  for (const amendment of [...(operation.testSelectionAmendments ?? [])].reverse()) {
    if (amendment.taskScope != null) return amendment.taskScope;
  }
  return operation.authorization.taskScope ?? null;
}

function normalizedAuthorization(value = {}) {
  const approvedTargets = normalizedTargets(value.approvedTargets);
  const authorization = {
    taskIds: uniqueTextList(value.taskIds, "authorization taskIds"),
    ...(value.taskScope == null ? {} : { taskScope: normalizeReleaseTaskScope(value.taskScope) }),
    approvedTargets,
    validationMode: requiredText(value.validationMode, "validationMode"),
    ...(value.testSelection != null ? { testSelection: normalizeTestSelection(value.testSelection) } : {}),
    ...(value.releaseMetadata ? { releaseMetadata: normalizedReleaseMetadata(value.releaseMetadata) } : {}),
    ...(value.releaseVersion !== undefined ? { releaseVersion: normalizeReleaseVersion(value.releaseVersion) } : {}),
    ...normalizedRuntimeInstallation(value.runtimeInstallation, approvedTargets),
    ...normalizedRecipeAuthorization(value.recipe, approvedTargets),
  };
  return { ...authorization, fingerprint: releaseIdentitySha256(authorization) };
}

function normalizedResults(value) {
  return (Array.isArray(value) ? value : []).map((entry) => ({
    taskId: requiredText(entry?.taskId, "selected result taskId"),
    resultCommit: requiredText(entry?.resultCommit, "selected result commit"),
    ...selectedCompositionFields(entry),
    ...(optionalText(entry?.tree) ? { tree: optionalText(entry.tree) } : {}),
    acceptanceRevision: Number.isSafeInteger(Number(entry?.acceptanceRevision))
      ? Number(entry.acceptanceRevision)
      : null,
  })).sort((left, right) => left.taskId.localeCompare(right.taskId));
}

function normalizedEffects(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return structuredClone(value);
}

function normalizedWaitReason(value) {
  if (value == null) return null;
  if (typeof value === "string") return { code: requiredText(value, "wait reason") };
  if (typeof value !== "object" || Array.isArray(value)) throw new TypeError("waitReason must be an object");
  return {
    code: requiredText(value.code, "wait reason code"),
    ...(optionalText(value.message) ? { message: optionalText(value.message) } : {}),
    ...(value.details && typeof value.details === "object" && !Array.isArray(value.details)
      ? { details: structuredClone(value.details) } : {}),
    ...(value.retryAt ? { retryAt: timestamp(value.retryAt) } : {}),
  };
}

function normalizedError(value) {
  if (value == null) return null;
  if (typeof value === "string") return { message: value };
  if (typeof value !== "object" || Array.isArray(value)) return { message: String(value) };
  return {
    message: requiredText(value.message ?? value.error ?? "release operation failed", "error message"),
    ...(optionalText(value.code) ? { code: optionalText(value.code) } : {}),
    ...(optionalText(value.step) ? { step: optionalText(value.step) } : {}),
  };
}

function normalizedOwner(value) {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new TypeError("owner must be an object");
  return {
    ownerId: requiredText(value.ownerId, "owner id"),
    epoch: Number.isSafeInteger(Number(value.epoch)) && Number(value.epoch) > 0 ? Number(value.epoch) : 1,
    processId: Number.isSafeInteger(Number(value.processId)) && Number(value.processId) > 0
      ? Number(value.processId) : null,
    heartbeatAt: timestamp(value.heartbeatAt),
    leaseExpiresAt: timestamp(value.leaseExpiresAt),
  };
}

export function releaseOperationIsTerminal(operation) {
  return TERMINAL_STATES.has(String(operation?.state ?? ""));
}

const repositoryKey = value => {
  const resolved = path.resolve(value).replaceAll("\\", "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

export function reviewedMainBinding(operation, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 1
      || !Array.isArray(value.approvedRepositories) || !value.approvedRepositories.length) throw new TypeError("Invalid reviewed-main binding");
  const roots = new Set(operation.authorization.approvedTargets.map(target => {
    if (!target.repositoryRoot) {
      throw new Error("Reviewed-main binding requires original repository publication targets");
    }
    return repositoryKey(target.repositoryRoot);
  }));
  const seen = new Set();
  const approvedRepositories = value.approvedRepositories.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
        || typeof entry.projectRoot !== "string" || !entry.projectRoot.trim()) {
      throw new TypeError("Reviewed-main repository must be a primitive string");
    }
    const key = repositoryKey(entry.projectRoot);
    if (!roots.has(key) || seen.has(key)) throw new Error("Reviewed-main repository binding is foreign or duplicated");
    seen.add(key);
    for (const field of ["approvedLocalMainCommit", "approvedOriginMainCommit"]) {
      if (typeof entry[field] !== "string" || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(entry[field])) {
        throw new TypeError("Reviewed-main commit must be a primitive exact Git commit string");
      }
    }
    return { projectRoot: entry.projectRoot, approvedLocalMainCommit: entry.approvedLocalMainCommit,
      approvedOriginMainCommit: entry.approvedOriginMainCommit };
  }).sort((a, b) => repositoryKey(a.projectRoot).localeCompare(repositoryKey(b.projectRoot)));
  if (seen.size !== roots.size) throw new Error("Reviewed-main binding must cover every original repository");
  return { expectedRevision: value.expectedRevision, approvedRepositories };
}

export function failedComposeRecoveryEligible(operation) {
  return operation?.state === "failed" && operation.owner == null
    && operation.currentGeneration > 0 && operation.lastError?.step === "compose";
}

export function failedFirstComposeRecovery({ operation, receipts = [], generations = [] }) {
  if (operation?.state !== "failed" || operation.owner != null || operation.currentGeneration !== 0
      || operation.lastError?.step !== "compose" || operation.selectedResults.length
      || Object.keys(operation.publicationEffects).length || generations.length || !receipts.length) return null;
  const inputSha256 = releaseIdentitySha256(releaseCompositionInput(operation));
  const ordered = [...receipts].sort((left, right) => left.attempt - right.attempt);
  const amendments = operation.testSelectionAmendments ?? [];
  const boundaries = amendments.map((amendment, index) => ({ amendment, index }))
    .filter(({ amendment }) => amendment.priorGeneration === 0);
  for (const [index, { amendment, index: amendmentIndex }] of boundaries.entries()) {
    const recovery = amendment.firstComposeRecovery;
    const prior = releaseCompositionInput({ ...operation, testSelectionAmendments: amendments.slice(0, amendmentIndex) });
    if (!recovery || recovery.inputSha256 !== releaseIdentitySha256(prior)
        || recovery.attempt <= (boundaries[index - 1]?.amendment.firstComposeRecovery.attempt ?? 0)
        || releaseIdentitySha256(ordered[recovery.attempt - 1]) !== recovery.receiptSha256) return null;
  }
  if (ordered.some((receipt, index) => receipt.operationId !== operation.operationId
      || receipt.stepId !== "compose" || receipt.generation !== 1 || receipt.attempt !== index + 1
      || receipt.status !== "failed" || receipt.effect != null || !receipt.error
      || receipt.inputSha256 !== (boundaries.find(({ amendment }) => receipt.attempt <= amendment.firstComposeRecovery.attempt)
        ?.amendment.firstComposeRecovery.inputSha256 ?? inputSha256)
      || releaseIdentitySha256(receipt.input) !== receipt.inputSha256)
      || ordered.at(-1).inputSha256 !== inputSha256
      || ordered.at(-1).error !== operation.lastError.message) return null;
  return { generation: 1, attempt: ordered.at(-1).attempt, inputSha256,
    receiptSha256: releaseIdentitySha256(ordered.at(-1)) };
}

function normalizedFirstComposeRecovery(value, operation) {
  const { identitySha256, ...contents } = value;
  if (identitySha256 !== releaseIdentitySha256(contents) || !contents.requestId
      || contents.operationId !== operation.operationId || contents.priorGeneration !== 0
      || !Number.isSafeInteger(contents.priorRevision) || contents.priorRevision < 1
      || contents.authorizationFingerprint !== operation.authorization.fingerprint
      || contents.inputSha256 !== releaseIdentitySha256(contents.input)
      || contents.input?.priorGeneration !== 0
      || releaseIdentitySha256(contents.input?.authorization) !== releaseIdentitySha256(operation.authorization)
      || !/^[a-f0-9]{64}$/u.test(contents.receiptSha256 ?? "")
      || !Number.isSafeInteger(contents.attempt) || contents.attempt < 1
      || !Array.isArray(contents.candidates) || !contents.candidates.length) {
    throw new Error("First compose recovery does not bind its original frozen input");
  }
  return structuredClone(value);
}

// Reserve a fresh generation only from positive terminal compose receipts. The
// amendment captures this proof; old partial directories and receipts stay put.
export function failedCompositionRecovery({ operation, receipts = [], generations = [] }) {
  if (!operation || operation.owner != null || !["failed", "waiting"].includes(operation.state)
      || operation.currentGeneration < 1 || operation.lastError?.step !== "compose") return null;
  const tail = receipts.filter(item => item.stepId === "compose" && item.generation > operation.currentGeneration)
    .sort((a, b) => a.generation - b.generation || a.attempt - b.attempt);
  if (!tail.length || tail.at(-1).error !== operation.lastError.message) return null;
  const numbers = [...new Set(tail.map(item => item.generation))];
  if (numbers.some((number, index) => number !== operation.currentGeneration + index + 1)
      || generations.some(item => item.generation > operation.currentGeneration)) return null;
  if (tail.some(item => item.operationId !== operation.operationId || item.status !== "failed"
      || !Number.isSafeInteger(item.attempt) || item.attempt < 1 || !item.error
      || item.effect != null && item.effect.status !== "not_applied"
      || item.input?.priorGeneration !== operation.currentGeneration
      || releaseIdentitySha256(item.input?.authorization) !== releaseIdentitySha256(operation.authorization)
      || releaseIdentitySha256(item.input) !== item.inputSha256)) return null;
  return { priorGeneration: operation.currentGeneration, nextGeneration: numbers.at(-1) + 1,
    receipts: tail.map(item => ({ generation: item.generation, attempt: item.attempt,
      receiptSha256: releaseIdentitySha256(item) })) };
}

export function releaseCompositionInput(operation) {
  return {
    authorization: operation.authorization,
    ...(operation.testSelectionAmendments?.length ? { authorizedTaskIds: effectiveReleaseTaskIds(operation) } : {}),
    priorGeneration: operation.currentGeneration,
    ...(effectiveTestSelection(operation) ? { testSelection: effectiveTestSelection(operation), amendment: operation.testSelectionAmendments?.at(-1)?.identitySha256 ?? null } : {}),
    ...(operation.reviewedMain ? { reviewedMain: operation.reviewedMain.identitySha256 } : {}),
  };
}

// A failed later freeze must not strand the SAME already prepared allocation.
// Only the exact original generation and unchanged effective inputs qualify.
export function retainedGenerationRecovery({ operation, receipts = [], generations = [] }) {
  const failed = failedCompositionRecovery({ operation, receipts, generations });
  if (!failed || operation.state !== "failed"
      || operation.lastError?.message !== "Original frozen runtime version is no longer available"
      || effectiveReleaseTaskScope(operation) !== "all_await"
      || releaseIdentitySha256(effectiveTestSelection(operation)) !== releaseIdentitySha256({ mode: "none", ids: [] })) return null;
  const generation = generations.find(item => item.generation === operation.currentGeneration);
  if (!generation || generation.operationId !== operation.operationId) return null;
  const { identitySha256, ...contents } = generation;
  if (releaseIdentitySha256(contents) !== identitySha256
      || releaseIdentitySha256(generation.selectedResults) !== releaseIdentitySha256(operation.selectedResults)
      || releaseIdentitySha256(generation.authorizedTaskIds ?? null) !== releaseIdentitySha256(effectiveReleaseTaskIds(operation))) return null;
  const amendmentIndex = operation.testSelectionAmendments?.findIndex(item => item.identitySha256 === generation.testSelectionAmendmentId) ?? -1;
  if (amendmentIndex < 0) return null;
  if (!generation.testPlans?.length || generation.testPlans.some(item => item.plan.selection.mode !== "none")
      || generation.candidates.some(candidate => candidate.manifest?.publication?.releaseVersion !== operation.authorization.releaseVersion
        || candidate.manifest.publication.changelogContentHash !== effectiveReleaseMetadata(operation)?.rawSha256)) return null;
  const frozenInput = { ...operation, testSelectionAmendments: operation.testSelectionAmendments.slice(0, amendmentIndex + 1) };
  if (releaseIdentitySha256(effectiveReleaseMetadata(frozenInput)) !== releaseIdentitySha256(effectiveReleaseMetadata(operation))
      || releaseIdentitySha256(effectiveTestSelection(frozenInput)) !== releaseIdentitySha256(effectiveTestSelection(operation))
      || releaseIdentitySha256(effectiveReleaseTaskIds(frozenInput)) !== releaseIdentitySha256(effectiveReleaseTaskIds(operation))) return null;
  const latest = step => receipts.filter(item => item.generation === generation.generation && item.stepId === step)
    .sort((a, b) => a.attempt - b.attempt).at(-1);
  if (latest("compose")?.status !== "applied" || latest("compose").effect?.identitySha256 !== identitySha256
      || releaseIdentitySha256(latest("compose").input?.authorization ?? null) !== releaseIdentitySha256(operation.authorization)
      || latest("compose").input?.amendment !== generation.testSelectionAmendmentId
      || latest("compose").input?.priorGeneration !== generation.supersedesGeneration
      || latest("validate")?.status !== "applied" || latest("validate").input?.candidate !== identitySha256
      || releaseApprovedTargets(operation).some(target => {
        const receipt = latest(`publish:${target.targetId}`);
        return receipt?.status !== "failed" || receipt.effect?.status !== "not_applied"
          || receipt.input?.candidate !== identitySha256 || releaseIdentitySha256(receipt.input?.target ?? null) !== releaseIdentitySha256(target);
      })) return null;
  return { generation: generation.generation, candidate: identitySha256, failedComposition: failed,
    receiptsSha256: releaseIdentitySha256(receipts), inputSha256: releaseIdentitySha256(releaseCompositionInput(operation)) };
}

export function failedPublicationRecovery({ operation, generations = [], receipts = [] }) {
  if (operation?.state !== "failed" || operation.owner || operation.currentGeneration < 1
    || operation.lastError?.step !== "publish" || !operation.completedAt) return null;
  const generation = generations.find(item => item.generation === operation.currentGeneration);
  if (!generation || generation.operationId !== operation.operationId) return null;
  const { identitySha256, ...contents } = generation;
  if (releaseIdentitySha256(contents) !== identitySha256
    || releaseIdentitySha256(generation.selectedResults) !== releaseIdentitySha256(operation.selectedResults)
    || releaseIdentitySha256(generation.authorizedTaskIds ?? null) !== releaseIdentitySha256(effectiveReleaseTaskIds(operation))
    || operation.publicationEffects?.generation !== generation.generation
    || operation.publicationEffects?.publishStarted?.candidate !== identitySha256) return null;
  const latest = step => receipts.filter(item => item.generation === generation.generation && item.stepId === step)
    .sort((a, b) => a.attempt - b.attempt).at(-1);
  if (latest("compose")?.status !== "applied" || latest("compose").effect?.identitySha256 !== identitySha256
    || releaseIdentitySha256(latest("compose").input?.authorization ?? null) !== releaseIdentitySha256(operation.authorization)
    || latest("validate")?.status !== "applied" || latest("validate").input?.candidate !== identitySha256) return null;
  const targets = releaseApprovedTargets(operation);
  if (Object.keys(operation.publicationEffects.targets ?? {}).some(id => !targets.some(target => target.targetId === id))) return null;
  const applied = targets.some(target => latest(`publish:${target.targetId}`)?.status === "applied");
  if (!applied) {
    // A definite first-target failure before any publisher ran is a different
    // boundary from partial publication. Absence of other receipts alone is not
    // effect proof: the adapter must additionally prove every target not applied.
    const first = targets[0], failed = first && latest(`publish:${first.targetId}`);
    const publications = receipts.filter(item => item.generation === generation.generation && item.stepId.startsWith("publish:"));
    if (!failed || Object.keys(operation.publicationEffects.targets ?? {}).length
      || generations.some(item => item.generation > generation.generation)
      || publications.some(item => item.operationId !== operation.operationId
        || item.stepId !== `publish:${first.targetId}` || item.status !== "failed"
        || item.effect?.status !== "not_applied" || item.input?.candidate !== identitySha256
        || releaseIdentitySha256(item.input?.target ?? null) !== releaseIdentitySha256(first)
        || releaseIdentitySha256(item.input) !== item.inputSha256)
      || failed.error !== operation.lastError.message
      || targets.slice(1).some(target => latest(`publish:${target.targetId}`))) return null;
    const ordered = [...receipts].sort((a, b) => a.generation - b.generation || a.stepId.localeCompare(b.stepId) || a.attempt - b.attempt);
    return { kind: "not-applied-publication-recovery-v1", generation: generation.generation, candidate: identitySha256,
      failedTargetId: first.targetId, receiptsSha256: releaseIdentitySha256(ordered),
      inputSha256: releaseIdentitySha256(releaseCompositionInput(operation)),
      effectsSha256: releaseIdentitySha256(operation.publicationEffects),
      priorFailure: { completedAt: operation.completedAt, error: operation.lastError } };
  }
  for (const target of targets) {
    const step = `publish:${target.targetId}`, receipt = latest(step);
    if (!receipt || !["applied", "intent"].includes(receipt.status) || receipt.input?.candidate !== identitySha256
      || releaseIdentitySha256(receipt.input.target) !== releaseIdentitySha256(target)) return null;
    if (receipt.status === "applied" && releaseIdentitySha256(receipt.effect ?? null)
      !== releaseIdentitySha256(operation.publicationEffects.targets?.[target.targetId] ?? null)) return null;
    if (receipt.status === "intent" && !receipts.some(item => item.generation === generation.generation
      && item.stepId === step && item.attempt < receipt.attempt && item.status === "failed"
      && item.effect?.status === "partial" && releaseIdentitySha256(item.input) === releaseIdentitySha256(receipt.input))) return null;
  }
  const ordered = [...receipts].sort((a, b) => a.generation - b.generation || a.stepId.localeCompare(b.stepId) || a.attempt - b.attempt);
  return { generation: generation.generation, candidate: identitySha256, receiptsSha256: releaseIdentitySha256(ordered),
    inputSha256: releaseIdentitySha256(releaseCompositionInput(operation)),
    effectsSha256: releaseIdentitySha256(operation.publicationEffects),
    priorFailure: { completedAt: operation.completedAt, error: operation.lastError } };
}

function normalizedPublicationRecovery(value, operation) {
  const { identitySha256, ...contents } = value ?? {};
  if (!contents.requestId || contents.operationId !== operation.operationId
    || contents.authorizationFingerprint !== operation.authorization.fingerprint
    || !Number.isSafeInteger(contents.priorRevision) || contents.priorRevision < 1
    || contents.generation !== operation.currentGeneration || !contents.boundary || !contents.evidence
    || releaseIdentitySha256(contents) !== identitySha256) throw new Error("Invalid publication recovery");
  if (contents.boundary.kind === "not-applied-publication-recovery-v1"
    && (!Array.isArray(contents.readbacks) || contents.readbacks.length !== releaseApprovedTargets(operation).length
      || releaseApprovedTargets(operation).some(target => contents.readbacks.filter(item =>
        item.targetId === target.targetId && item.generation === contents.generation
        && item.evidence?.status === "not_applied").length !== 1))) {
    throw new Error("Not-applied publication recovery requires every exact target readback");
  }
  return structuredClone(value);
}

function normalizedRetainedGenerationRecovery(value, operation) {
  const { identitySha256, ...contents } = value ?? {};
  if (!contents.requestId || contents.operationId !== operation.operationId
      || contents.authorizationFingerprint !== operation.authorization.fingerprint
      || !Number.isSafeInteger(contents.priorRevision) || contents.priorRevision < 1
      || contents.generation !== operation.currentGeneration
      || !contents.boundary || !Array.isArray(contents.evidence)
      || !Array.isArray(contents.readbacks) || contents.readbacks.length !== releaseApprovedTargets(operation).length
      || releaseApprovedTargets(operation).some(target => contents.readbacks.filter(item => item.targetId === target.targetId
        && item.generation === contents.generation && item.evidence?.status === "not_applied").length !== 1)
      || releaseIdentitySha256(contents) !== identitySha256) throw new Error("Invalid retained generation recovery");
  return structuredClone(value);
}

function normalizedReviewedMain(value, operation) {
  if (value == null) return null;
  const { identitySha256, ...contents } = value;
  const binding = reviewedMainBinding(operation, { expectedRevision: value.priorRevision,
    approvedRepositories: value.approvedRepositories });
  if (typeof value.requestId !== "string" || !value.requestId.trim()
      || value.authorizationFingerprint !== operation.authorization.fingerprint
      || releaseIdentitySha256(contents) !== identitySha256
      || releaseIdentitySha256(binding.approvedRepositories) !== releaseIdentitySha256(value.approvedRepositories)
      || !value.priorFailure?.completedAt || !value.planRevision
      || !Number.isSafeInteger(value.priorGeneration) || value.priorGeneration < 1 || value.priorGeneration > operation.currentGeneration
      || !Array.isArray(value.selectedResults) || !Array.isArray(value.preparedCandidates)
      || JSON.stringify(value.selectedResults.map(item => item.taskId).sort())
        !== JSON.stringify(releaseTaskIdsAtBoundary(operation, value.priorRevision, value.priorGeneration))
      || !Array.isArray(value.readbacks) || value.readbacks.length !== operation.authorization.approvedTargets.length
      || operation.authorization.approvedTargets.some(target => value.readbacks.filter(item =>
        item.targetId === target.targetId && item.generation === value.priorGeneration && item.evidence?.status === "not_applied").length !== 1)) {
    throw new Error("Reviewed-main recovery identity changed");
  }
  return structuredClone(value);
}

export function releaseApprovedTargets(operation) {
  const targets = operation.authorization.approvedTargets.map(target => {
    const approval = operation.reviewedMain?.approvedRepositories.find(entry =>
      repositoryKey(entry.projectRoot) === repositoryKey(target.repositoryRoot));
    return approval ? { ...target, approvedLocalMainCommit: approval.approvedLocalMainCommit,
      approvedOriginMainCommit: approval.approvedOriginMainCommit } : target;
  });
  if (operation.authorization.recipe) {
    return operation.authorization.recipe.targetOrder.map(id => targets.find(target => target.targetId === id));
  }
  return operation.authorization.runtimeInstallation === PUBLIC_RUNTIME_INSTALLATION
    ? [...targets.filter(target => target.environment === "github-release"),
      ...targets.filter(target => target.environment !== "github-release")]
    : targets;
}

export function createReleaseOperation({
  operationId,
  requestId,
  workspaceId,
  streamId,
  threadId,
  authorization,
  runnerVersion,
  createdAt,
  updatedAt = createdAt,
  state = RELEASE_OPERATION_STATES.COMPOSE,
  currentGeneration = 0,
  currentStep = RELEASE_OPERATION_STATES.COMPOSE,
  attempt = 0,
  resumeState = null,
  waitReason = null,
  selectedResults = [],
  publicationEffects = {},
  owner = null,
  nextAction = "compose authorized candidate",
  lastError = null,
  migration = null,
  reviewedMain = null,
  testSelectionAmendments = [],
  firstComposeRecovery = null,
  retainedGenerationRecoveries = [],
  publicationRecoveries = [],
} = {}) {
  const normalizedState = requiredText(state, "release operation state");
  if (!Object.values(RELEASE_OPERATION_STATES).includes(normalizedState)) {
    throw new TypeError(`unsupported release operation state: ${normalizedState}`);
  }
  const created = timestamp(createdAt);
  const operation = {
    entityType: "release-operation",
    schemaVersion: 1,
    operationId: requiredText(operationId, "operationId"),
    requestId: requiredText(requestId, "requestId"),
    workspaceId: requiredText(workspaceId, "workspaceId"),
    streamId: requiredText(streamId, "streamId"),
    threadId: requiredText(threadId, "threadId"),
    authorization: normalizedAuthorization(authorization),
    runnerVersion: requiredText(runnerVersion, "runnerVersion"),
    state: normalizedState,
    currentGeneration: Math.max(0, Number(currentGeneration) || 0),
    currentStep: optionalText(currentStep),
    attempt: Math.max(0, Number(attempt) || 0),
    resumeState: optionalText(resumeState),
    waitReason: normalizedWaitReason(waitReason),
    selectedResults: normalizedResults(selectedResults),
    publicationEffects: normalizedEffects(publicationEffects),
    owner: normalizedOwner(owner),
    nextAction: optionalText(nextAction),
    lastError: normalizedError(lastError),
    revision: 1,
    createdAt: created,
    updatedAt: timestamp(updatedAt, created),
    completedAt: null,
    ...(migration && typeof migration === "object" && !Array.isArray(migration)
      ? { migration: structuredClone(migration) } : {}),
  };
  if (testSelectionAmendments.length) operation.testSelectionAmendments = testSelectionAmendments.map(item => normalizeTestSelectionAmendment(item, operation));
  if (reviewedMain != null) operation.reviewedMain = normalizedReviewedMain(reviewedMain, operation);
  if (firstComposeRecovery != null) operation.firstComposeRecovery = normalizedFirstComposeRecovery(firstComposeRecovery, operation);
  if (retainedGenerationRecoveries.length) operation.retainedGenerationRecoveries = retainedGenerationRecoveries.map(item => normalizedRetainedGenerationRecovery(item, { ...operation, currentGeneration: item.generation }));
  if (publicationRecoveries.length) operation.publicationRecoveries = publicationRecoveries.map(item => normalizedPublicationRecovery(item, { ...operation, currentGeneration: item.generation }));
  if (releaseOperationIsTerminal(operation)) operation.completedAt = operation.updatedAt;
  return operation;
}

export function restoreReleaseOperation(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  try {
    const operation = createReleaseOperation(value);
    if (value.authorization?.fingerprint !== operation.authorization.fingerprint) return null;
    const revision = Number(value.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) return null;
    operation.revision = revision;
    operation.completedAt = releaseOperationIsTerminal(operation)
      ? timestamp(value.completedAt, operation.updatedAt)
      : null;
    return operation;
  } catch {
    return null;
  }
}

export function transitionReleaseOperation(current, patch = {}, {
  expectedRevision = current?.revision,
  updatedAt = new Date().toISOString(),
  reviewedMainRecovery = null,
  testSelectionAmendment = null,
  firstComposeRecovery = null,
  retainedRecovery = null,
  publicationRecovery = null,
} = {}) {
  const operation = restoreReleaseOperation(current);
  if (!operation) throw new TypeError("valid current release operation is required");
  if (expectedRevision !== operation.revision) return { operation, applied: false, reason: "stale-revision" };
  const recovery = reviewedMainRecovery == null ? null : normalizedReviewedMain(reviewedMainRecovery, operation);
  const firstRecovery = firstComposeRecovery == null ? null : normalizedFirstComposeRecovery(firstComposeRecovery, operation);
  const retained = retainedRecovery == null ? null : normalizedRetainedGenerationRecovery(retainedRecovery, operation);
  const publication = publicationRecovery == null ? null : normalizedPublicationRecovery(publicationRecovery, operation);
  if (publication && (operation.state !== "failed" || operation.owner || operation.lastError?.step !== "publish"
    || publication.priorRevision !== operation.revision || patch.state !== "publish"
    || Object.keys(patch).some(key => !["state", "currentStep", "lastError", "nextAction"].includes(key))
    || releaseIdentitySha256(publication.boundary.priorFailure) !== releaseIdentitySha256({ completedAt: operation.completedAt, error: operation.lastError })
    || publication.boundary.inputSha256 !== releaseIdentitySha256(releaseCompositionInput(operation))
    || publication.boundary.effectsSha256 !== releaseIdentitySha256(operation.publicationEffects))) throw new Error("Publication recovery changed its failed boundary");
  if (retained && (operation.state !== "failed" || operation.owner != null || operation.lastError?.step !== "compose"
      || retained.priorRevision !== operation.revision || patch.state !== "publish"
      || patch.currentGeneration !== undefined || patch.selectedResults !== undefined
      || releaseIdentitySha256(retained.priorFailure) !== releaseIdentitySha256({ completedAt: operation.completedAt, error: operation.lastError }))) {
    throw new Error("Retained generation recovery changed its failed boundary");
  }
  if (firstRecovery && (operation.state !== "failed" || operation.owner != null || operation.currentGeneration !== 0
      || operation.lastError?.step !== "compose" || patch.state !== "compose"
      || firstRecovery.priorRevision !== operation.revision
      || firstRecovery.inputSha256 !== releaseIdentitySha256(releaseCompositionInput(operation))
      || releaseIdentitySha256(firstRecovery.priorFailure) !== releaseIdentitySha256({ completedAt: operation.completedAt, error: operation.lastError }))) {
    throw new Error("First compose recovery changed its original failed boundary");
  }
  if (recovery && (!failedComposeRecoveryEligible(operation) || recovery.priorRevision !== operation.revision
      || recovery.priorGeneration !== operation.currentGeneration
      || releaseIdentitySha256(recovery.priorFailure) !== releaseIdentitySha256({ completedAt: operation.completedAt, error: operation.lastError })
      || patch.state !== "compose")) throw new Error("Reviewed-main recovery does not match original failed operation");
  const amendment = testSelectionAmendment == null ? null : normalizeTestSelectionAmendment(testSelectionAmendment, operation);
  if (amendment && (operation.owner || operation.state === "done" || !["waiting", "failed"].includes(operation.state)
      || amendment.priorRevision !== operation.revision || amendment.priorGeneration !== operation.currentGeneration
      || patch.state !== "compose" || releaseIdentitySha256(amendment.priorPublicationEffects) !== releaseIdentitySha256(operation.publicationEffects)
      || releaseIdentitySha256(amendment.priorWaitReason) !== releaseIdentitySha256(operation.waitReason)
      || amendment.priorResumeState !== operation.resumeState || releaseIdentitySha256(amendment.priorFailure) !== releaseIdentitySha256({ state: operation.state, completedAt: operation.completedAt, error: operation.lastError }))) throw new Error("Test selection amendment changed its original boundary");
  if (patch.testSelectionAmendments !== undefined) throw new Error("testSelectionAmendments requires its amendment boundary");
  if (patch.firstComposeRecovery !== undefined) throw new Error("firstComposeRecovery requires its recovery boundary");
  if (patch.retainedGenerationRecoveries !== undefined) throw new Error("retainedGenerationRecoveries requires its recovery boundary");
  if (patch.publicationRecoveries !== undefined) throw new Error("publicationRecoveries requires its recovery boundary");
  if (releaseOperationIsTerminal(operation) && !recovery && !amendment && !firstRecovery && !retained && !publication) return { operation, applied: false, reason: "terminal" };
  if (patch.reviewedMain !== undefined) throw new Error("reviewedMain requires its recovery boundary");
  for (const name of ["operationId", "requestId", "workspaceId", "streamId", "threadId", "authorization", "runnerVersion"]) {
    if (patch[name] !== undefined && releaseIdentitySha256(patch[name]) !== releaseIdentitySha256(operation[name])) {
      throw new Error(`${name} is immutable`);
    }
  }
  const state = requiredText(patch.state ?? operation.state, "release operation state");
  if (!Object.values(RELEASE_OPERATION_STATES).includes(state)) throw new TypeError(`unsupported release operation state: ${state}`);
  if (state !== operation.state && !recovery && !amendment && !firstRecovery && !retained && !publication && !STATE_TRANSITIONS.get(operation.state)?.has(state)) {
    return { operation, applied: false, reason: "invalid-transition" };
  }
  const next = {
    ...operation,
    state,
    currentGeneration: patch.currentGeneration === undefined
      ? operation.currentGeneration : Math.max(0, Number(patch.currentGeneration) || 0),
    currentStep: patch.currentStep === undefined ? operation.currentStep : optionalText(patch.currentStep),
    attempt: patch.attempt === undefined ? operation.attempt : Math.max(0, Number(patch.attempt) || 0),
    resumeState: patch.resumeState === undefined ? operation.resumeState : optionalText(patch.resumeState),
    waitReason: patch.waitReason === undefined ? operation.waitReason : normalizedWaitReason(patch.waitReason),
    selectedResults: patch.selectedResults === undefined ? operation.selectedResults : normalizedResults(patch.selectedResults),
    publicationEffects: patch.publicationEffects === undefined
      ? operation.publicationEffects : normalizedEffects(patch.publicationEffects),
    owner: patch.owner === undefined ? operation.owner : normalizedOwner(patch.owner),
    nextAction: patch.nextAction === undefined ? operation.nextAction : optionalText(patch.nextAction),
    lastError: patch.lastError === undefined ? operation.lastError : normalizedError(patch.lastError),
    revision: operation.revision + 1,
    updatedAt: timestamp(updatedAt),
    ...(recovery ? { reviewedMain: recovery, completedAt: null } : {}),
    ...(firstRecovery ? { firstComposeRecovery: firstRecovery, completedAt: null } : {}),
    ...(retained ? { retainedGenerationRecoveries: [...(operation.retainedGenerationRecoveries ?? []), retained], completedAt: null } : {}),
    ...(publication ? { publicationRecoveries: [...(operation.publicationRecoveries ?? []), publication], completedAt: null } : {}),
    ...(amendment ? { testSelectionAmendments: [...(operation.testSelectionAmendments ?? []), amendment], completedAt: null } : {}),
  };
  if (state !== RELEASE_OPERATION_STATES.WAITING) {
    next.resumeState = null;
    next.waitReason = null;
  }
  if (releaseOperationIsTerminal(next)) {
    next.owner = null;
    next.currentStep = null;
    next.nextAction = null;
    next.completedAt = next.updatedAt;
  }
  return { operation: next, applied: true, reason: null };
}

function normalizedRepositoryBase(value) {
  return {
    repositoryRoot: requiredText(value?.repositoryRoot, "repository base root"),
    baseCommit: requiredText(value?.baseCommit, "repository base commit"),
  };
}

// The release owner and retrospective readers share the same completed-generation
// proof. This is read-only evidence, never permission to replay publication.
export function completedReleaseGenerationEvidence({ operation, generation, validation, finalization } = {}) {
  const number = generation?.generation;
  if (operation?.state !== "done" || !operation.completedAt || operation.currentGeneration !== number
      || generation?.operationId !== operation.operationId || generation.candidates?.length > 32) return null;
  const { identitySha256, ...contents } = generation;
  if (releaseIdentitySha256(contents) !== identitySha256) return null;
  const effects = operation.publicationEffects;
  if (effects?.generation !== number || effects.publishStarted?.candidate !== identitySha256
      || !operation.authorization.approvedTargets.every(target =>
        ["applied", "already_applied"].includes(effects.targets?.[target.targetId]?.status))) return null;
  for (const receipt of [validation, finalization]) {
    if (receipt?.status !== "applied" || receipt.operationId !== operation.operationId || receipt.generation !== number
        || receipt.input?.candidate !== identitySha256 || releaseIdentitySha256(receipt.input) !== receipt.inputSha256) return null;
  }
  if (releaseIdentitySha256(finalization.input.effects) !== releaseIdentitySha256(effects)
      || releaseIdentitySha256(finalization.input.selectedResults) !== releaseIdentitySha256(generation.selectedResults)) return null;
  return { operationId: operation.operationId, generation: number, operationRevision: operation.revision,
    completedAt: operation.completedAt, identitySha256,
    candidates: generation.candidates.map(({ repositoryRoot, releaseRoot, generationRoot, commit, tree, manifestHash }) =>
      ({ repositoryRoot, releaseRoot, generationRoot, commit, tree, manifestHash })) };
}

function normalizedCandidate(value) {
  return {
    repositoryRoot: requiredText(value?.repositoryRoot, "candidate repository root"),
    releaseRoot: requiredText(value?.releaseRoot, "candidate release root"),
    commit: requiredText(value?.commit ?? value?.preReleaseHead, "candidate commit"),
    tree: requiredText(value?.tree, "candidate tree"),
    manifestHash: requiredText(value?.manifestHash, "candidate manifest hash"),
    ...(optionalText(value?.generationRoot) ? { generationRoot: optionalText(value.generationRoot) } : {}),
    ...(optionalText(value?.planRevision) ? { planRevision: optionalText(value.planRevision) } : {}),
    ...(optionalText(value?.baseCommit) ? { baseCommit: optionalText(value.baseCommit) } : {}),
    ...(Array.isArray(value?.frozenTasks) ? { frozenTasks: structuredClone(value.frozenTasks) } : {}),
    ...(value?.manifest && typeof value.manifest === "object" && !Array.isArray(value.manifest)
      ? { manifest: structuredClone(value.manifest) } : {}),
  };
}

export function createCandidateGeneration({
  operationId,
  generation,
  supersedesGeneration = null,
  repositoryBases,
  selectedResults,
  candidates,
  runnerVersion,
  createdAt,
  sourceFingerprint = null,
  testPlans = null,
  testSelectionAmendmentId = null,
  authorizedTaskIds = null,
} = {}) {
  const value = {
    entityType: "release-candidate-generation",
    schemaVersion: 1,
    operationId: requiredText(operationId, "operationId"),
    generation: Number(generation),
    supersedesGeneration: supersedesGeneration == null ? null : Number(supersedesGeneration),
    repositoryBases: (Array.isArray(repositoryBases) ? repositoryBases : []).map(normalizedRepositoryBase)
      .sort((left, right) => left.repositoryRoot.localeCompare(right.repositoryRoot)),
    selectedResults: normalizedResults(selectedResults),
    candidates: (Array.isArray(candidates) ? candidates : []).map(normalizedCandidate)
      .sort((left, right) => left.repositoryRoot.localeCompare(right.repositoryRoot)),
    runnerVersion: requiredText(runnerVersion, "runnerVersion"),
    createdAt: timestamp(createdAt),
    sourceFingerprint: optionalText(sourceFingerprint),
    ...(authorizedTaskIds != null ? { authorizedTaskIds: normalizeReleaseTaskIds(authorizedTaskIds) } : {}),
    ...(testPlans != null ? { testPlans: testPlans.map(item => ({ repositoryRoot: requiredText(item.repositoryRoot, "test plan repository"), plan: verifyTestPlan(item.plan) })),
      testSelectionAmendmentId: optionalText(testSelectionAmendmentId) } : {}),
  };
  if (!Number.isSafeInteger(value.generation) || value.generation < 1) throw new TypeError("generation must be positive");
  if (!value.repositoryBases.length || !value.selectedResults.length || !value.candidates.length) {
    throw new TypeError("candidate generation requires bases, results and candidates");
  }
  if (authorizedTaskIds != null && JSON.stringify(value.authorizedTaskIds) !== JSON.stringify([...new Set(value.selectedResults.map(item => item.taskId))].sort())) {
    throw new Error("Generation results differ from explicitly authorized Task membership");
  }
  if (testPlans != null && (testPlans.length !== value.candidates.length
      || value.candidates.some(candidate => testPlans.filter(item => repositoryKey(item.repositoryRoot) === repositoryKey(candidate.repositoryRoot)).length !== 1))) {
    throw new Error("Test plans must cover every immutable candidate exactly once");
  }
  value.identitySha256 = releaseIdentitySha256(value);
  return value;
}

export function failedValidationAmendmentBoundary({ operation, generations = [], receipts = [] }) {
  if (operation?.state !== "waiting" || operation.owner || operation.currentStep !== "validate"
      || operation.waitReason?.code !== "validation_failed" || operation.currentGeneration < 1) return null;
  const generation = generations.find(item => item.generation === operation.currentGeneration);
  if (!generation || generation.operationId !== operation.operationId
      || generations.some(item => item.generation > generation.generation)
      || receipts.some(item => item.generation > generation.generation)) return null;
  const { identitySha256, ...contents } = generation;
  if (releaseIdentitySha256(contents) !== identitySha256) return null;
  const current = receipts.filter(item => item.generation === generation.generation);
  const latest = step => current.filter(item => item.stepId === step).sort((a, b) => a.attempt - b.attempt).at(-1);
  if (latest("compose")?.status !== "applied" || latest("compose").effect?.identitySha256 !== identitySha256) return null;
  const targets = releaseApprovedTargets(operation);
  const publications = current.filter(item => item.stepId.startsWith("publish:"));
  if (publications.some(item => item.status !== "failed" || item.effect?.status !== "not_applied"
      || item.input?.candidate !== identitySha256 || releaseIdentitySha256(item.input) !== item.inputSha256
      || !targets.some(target => item.stepId === `publish:${target.targetId}`
        && releaseIdentitySha256(item.input.target) === releaseIdentitySha256(target)))) return null;
  if (Object.values(operation.publicationEffects?.targets ?? {}).some(effect => effect.status !== "not_applied")) return null;
  const deferredValidation = operation.lastError?.code === "RELEASE_VALIDATION_FAILED"
    && latest("validate")?.status === "applied" && latest("validate").effect?.pipelineValidationRequired === true;
  const failure = operation.lastError?.step === "publish" || deferredValidation
    ? publications.sort((a, b) => a.attempt - b.attempt).at(-1) : latest("validate");
  if (failure?.status !== "failed" || failure.error !== operation.lastError?.message) return null;
  return { operationId: operation.operationId, priorRevision: operation.revision, generation: generation.generation,
    candidate: identitySha256, inputSha256: releaseIdentitySha256(releaseCompositionInput(operation)),
    receiptsSha256: releaseIdentitySha256([...receipts].sort((a, b) => a.generation - b.generation
      || a.stepId.localeCompare(b.stepId) || a.attempt - b.attempt)) };
}

export function normalizeTestSelectionAmendment(value, operation) {
  const { identitySha256, ...contents } = value ?? {};
  const update = contents.recipeExecutorUpdate;
  if (update != null) {
    if (Object.keys(update).sort().join() !== "boundary,executor,generation,previousExecutor,releaseVersion"
        || contents.priorGeneration < 1 || update.generation !== contents.priorGeneration + 1
        || update.boundary?.operationId !== operation.operationId
        || update.boundary.priorRevision !== contents.priorRevision
        || update.boundary.generation !== contents.priorGeneration
        || contents.taskScope !== "all_await" || !contents.requestArguments?.taskIds
        || !contents.requestArguments?.testSelection || !contents.requestArguments?.releaseMetadata
        || !/^\d+\.\d+\.\d+$/u.test(update.releaseVersion ?? "")
        || releaseIdentitySha256(normalizedRecipeExecutor(update.executor)) !== releaseIdentitySha256(contents.requestArguments.recipeExecutor)
        || normalizedRecipeExecutor(update.previousExecutor).name !== operation.authorization.recipe?.executor?.name
        || update.executor.name !== update.previousExecutor.name) {
      throw new Error("Invalid compatible recipe executor amendment");
    }
  }
  const first = contents.firstComposeRecovery;
  if (first != null) {
    normalizedFirstComposeRecovery(first, operation);
    if (contents.priorGeneration !== 0 || first.requestId !== contents.requestId
        || first.priorRevision !== contents.priorRevision || contents.taskScope !== "all_await"
        || !contents.requestArguments?.taskIds || !contents.requestArguments?.testSelection
        || !contents.taskSelection?.length
        || first.candidates.some(candidate => candidate.kind !== "uncaptured-first-generation-v1" || !candidate.preparedSource)) {
      throw new Error("Invalid first compose amendment authority");
    }
  }
  if (typeof contents.requestId !== "string" || !contents.requestId.trim()
      || !Number.isSafeInteger(contents.priorRevision) || contents.priorRevision < 1
      || !Number.isSafeInteger(contents.priorGeneration) || contents.priorGeneration < 0
      || contents.priorGeneration === 0 && first == null
      || contents.authorizationFingerprint !== operation.authorization.fingerprint
      || releaseIdentitySha256(contents) !== identitySha256
      || contents.taskScope != null && normalizeReleaseTaskScope(contents.taskScope) !== contents.taskScope
      || contents.selection != null && releaseIdentitySha256(normalizeTestSelection(contents.selection)) !== releaseIdentitySha256(contents.selection)
      || releaseIdentitySha256(normalizeReleaseTaskIds(contents.taskIds)) !== releaseIdentitySha256(contents.taskIds)
      || contents.taskSelection != null && JSON.stringify([...new Set(contents.taskSelection.map(item => item.taskId))].sort()) !== JSON.stringify(contents.taskIds)
      || contents.releaseMetadata != null && releaseIdentitySha256(normalizedReleaseMetadata(contents.releaseMetadata)) !== releaseIdentitySha256(contents.releaseMetadata)
      || contents.requestArguments != null && !validAmendmentRequest(contents)
      || contents.admission != null && (contents.admission.kind !== "uncaptured-test-selection-amendment-v1"
        || contents.admission.boundary?.operationId !== operation.operationId
        || contents.admission.boundary.priorRevision !== contents.priorRevision
        || contents.admission.boundary.generation !== contents.priorGeneration
        || !/^[a-f0-9]{64}$/u.test(contents.admission.amendmentsSha256 ?? ""))
      || !Array.isArray(contents.readbacks)
      || (first ? contents.readbacks.length !== 0 : contents.readbacks.length !== operation.authorization.approvedTargets.length
        || operation.authorization.approvedTargets.some(target => contents.readbacks.filter(item => item.targetId === target.targetId
          && item.generation === contents.priorGeneration && item.evidence?.status === "not_applied").length !== 1))) {
    throw new Error("Invalid original test selection amendment");
  }
  return structuredClone(value);
}

export function effectiveReleaseMetadata(operation) {
  const amendments = operation.testSelectionAmendments ?? [];
  for (let index = amendments.length - 1; index >= 0; index -= 1) {
    if (amendments[index].releaseMetadata != null) return amendments[index].releaseMetadata;
  }
  return operation.authorization.releaseMetadata ?? null;
}

export function effectiveTestSelection(operation) {
  return operation.testSelectionAmendments?.at(-1)?.selection ?? operation.authorization.testSelection ?? null;
}

export function normalizeReleaseTaskIds(value) {
  if (!Array.isArray(value) || !value.length || value.some(id => typeof id !== "string" || !id.trim() || id !== id.trim())
      || new Set(value).size !== value.length) throw new TypeError("Explicit Task membership requires unique exact Task IDs");
  return [...value].sort();
}

export function effectiveReleaseTaskIds(operation) {
  const amendment = operation.testSelectionAmendments?.at(-1);
  if (effectiveReleaseTaskScope(operation) === "all_await" && operation.selectedResults?.length
      && (!amendment || operation.currentGeneration > amendment.priorGeneration)) {
    return [...new Set(operation.selectedResults.map(item => item.taskId))].sort();
  }
  return operation.testSelectionAmendments?.at(-1)?.taskIds ?? operation.authorization.taskIds;
}

function releaseTaskIdsAtBoundary(operation, revision, generation) {
  let taskIds = operation.authorization.taskIds;
  for (const amendment of operation.testSelectionAmendments ?? []) {
    // Its CAS changes revision r to r+1. A historical proof at revision r
    // therefore still belongs to the membership preceding that amendment.
    if (amendment.priorRevision >= revision) continue;
    if (amendment.priorGeneration > generation) throw new Error("Reviewed-main generation membership changed");
    taskIds = amendment.taskIds;
  }
  return taskIds;
}

function validAmendmentRequest(contents) {
  const args = contents.requestArguments;
  return args && typeof args === "object" && !Array.isArray(args)
    && Object.keys(args).every(key => ["expectedRevision", "expectedGeneration", "testSelection", "taskIds", "taskScope", "releaseMetadata", "recipeExecutor"].includes(key))
    && args.expectedRevision === contents.priorRevision && args.expectedGeneration === contents.priorGeneration
    && (args.testSelection === undefined || releaseIdentitySha256(normalizeTestSelection(args.testSelection)) === releaseIdentitySha256(contents.selection))
    && (args.taskScope === undefined || normalizeReleaseTaskScope(args.taskScope) === contents.taskScope)
    && (args.taskIds === undefined || releaseIdentitySha256(normalizeReleaseTaskIds(args.taskIds)) === releaseIdentitySha256(contents.taskIds))
    && (args.releaseMetadata === undefined || releaseIdentitySha256(normalizedReleaseMetadata(args.releaseMetadata)) === releaseIdentitySha256(contents.releaseMetadata))
    && (args.recipeExecutor === undefined ? contents.recipeExecutorUpdate == null
      : contents.recipeExecutorUpdate != null && releaseIdentitySha256(normalizedRecipeExecutor(args.recipeExecutor)) === releaseIdentitySha256(contents.recipeExecutorUpdate.executor));
}
