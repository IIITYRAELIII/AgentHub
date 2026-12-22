import path from "node:path";
import { taskRunIsActive } from "../domain/task-runs.mjs";
import { runtimePointerSelects, withRuntimeInstallationLease } from "../infrastructure/filesystem/runtime-installation-custody.mjs";
import { installerWorkerRetired } from "../infrastructure/persistence/autonomous-installer-storage.mjs";

export function installerScope(dataDir) {
  const root = path.resolve(dataDir, "..");
  return { kind: "restart", streamId: "agent-hub-installer", threadId: runtimeKey(root) };
}

const runtimeKey = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);

function matchesInstaller(operation, scope) {
  const binding = operation?.metadata?.autonomousInstaller;
  return typeof binding?.runtimeRoot === "string" && operation.kind === scope.kind && operation.streamId === scope.streamId
    && operation.threadId === scope.threadId && runtimeKey(binding.runtimeRoot) === scope.threadId
    && ["wait", "force"].includes(binding.mode);
}

export function installerCutoverOperation(store, dataDir) {
  const scope = installerScope(dataDir);
  const operation = store.activeForReadonly({ ...scope, allowMissingTable: true });
  return matchesInstaller(operation, scope) ? operation : null;
}

export function createRuntimeInstallerCutover({ store, dataDir, runtimeReady }) {
  // Capture before the new instance exposes admission. Later revisions of a
  // retained original still belong to its installer, not to this instance.
  const retainedId = installerCutoverOperation(store, dataDir)?.operationId;
  const operation = () => {
    const active = installerCutoverOperation(store, dataDir);
    return active?.operationId === retainedId ? null : active;
  };
  return {
    operation,
    admissionClosed: () => {
      const active = operation();
      return active ? installerAdmissionClosed(active, runtimeReady()) : false;
    },
  };
}

function observesOpenWait(operation) {
  const binding = operation?.metadata?.autonomousInstaller;
  return operation?.phase === "installer-waiting" && binding?.mode === "wait" && binding.waitAdmissionProtocol === 2;
}

export function cancelInstallerWaitingAdmission({ store, dataDir }, { operationId, revision, requestId }) {
  if (!operationId || !requestId || !Number.isSafeInteger(revision)) {
    throw new TypeError("Exact waiting installer selection is required");
  }
  return store.runMaintenanceMutation(() => {
    const operation = store.getReadonly(operationId);
    if (!matchesInstaller(operation, installerScope(dataDir))) return { state: "selection-changed" };
    const originalCancellation = operation.metadata.manualWaitCancellation;
    if (originalCancellation?.requestId === requestId && originalCancellation.revision === revision) {
      return { state: "wait-cancelled", operationId, revision: operation.revision };
    }
    if (operation.revision !== revision || operation.status !== "running" || !observesOpenWait(operation)) {
      return { state: "selection-changed", operationId, revision: operation.revision, phase: operation.phase };
    }
    const result = store.transition(operationId, {
      status: "failed", outcome: "wait-refused", phase: "installer-wait-refused",
      metadata: {
        autonomousWaitError: { code: "MANUAL_WAIT_CANCELLATION" },
        manualWaitCancellation: { requestId, revision },
      },
    }, { expectedRevision: revision });
    return { state: result.applied ? "wait-cancelled" : "selection-changed", operationId,
      revision: result.operation?.revision ?? revision };
  }, { requestId });
}

const STOPPING_PHASES = new Set(["installer-stopping", "installer-retiring", "installer-backed-up", "installer-applying"]);

function preApplyWorker(operation) {
  const binding = operation?.metadata?.autonomousInstaller;
  if (operation?.status !== "running" || binding?.nativeStopFence !== 1
    || operation.phase === "installer-applying" || !STOPPING_PHASES.has(operation.phase)
    || !Number.isSafeInteger(binding.workerPid) || binding.workerPid <= 0) return null;
  return binding.storageScope?.worker?.pid === binding.workerPid
    ? binding.storageScope.worker : { pid: binding.workerPid };
}

function processDefinitelyGone(pid) {
  try { process.kill(pid, 0); }
  catch (error) { return error.code === "ESRCH"; }
  return false;
}

export function installerAdmissionClosed(operation, runtimeReady = false) {
  if (operation?.status !== "running" || !STOPPING_PHASES.has(operation.phase)) return false;
  const binding = operation.metadata?.autonomousInstaller;
  if (operation.phase === "installer-stopping" && binding?.nativeStopFence === 1 && binding.mode === "force") return false;
  // A Ready runtime can admit messages when no installer is left to retire
  // it. This is not evidence that the old installer made no native effects.
  // Once applying begins, a joined package child or its owner must settle.
  const worker = preApplyWorker(operation);
  return !(runtimeReady && worker && processDefinitelyGone(worker.pid));
}

export async function settlePreApplyInstallerRecovery({ store, dataDir, runtimeRoot, health, observe = () => health, operationId }) {
  const original = installerCutoverOperation(store, dataDir);
  const process = health?.process;
  const proof = original?.metadata?.autonomousPreApplyFailure;
  const binding = original?.metadata?.autonomousInstaller;
  if (!original || (operationId && operationId !== original.operationId)
    || !health?.live || !health.ready || health.degraded
    || !Number.isSafeInteger(process?.pid) || process.pid <= 0
    || !process.instanceId || !process.releaseId || process.releaseId === binding.releaseId) return false;
  const knownPreApplyFailure = original.status === "reconciling" && original.phase === "installer-recovery-required"
    && original.outcome === "unknown" && proof?.schema === 1 && proof.previousReleaseId === binding.previous?.releaseId
    && Number.isSafeInteger(proof.previousNodePid) && proof.previousNodePid > 0 && process.pid !== proof.previousNodePid;
  const worker = preApplyWorker(original);
  const abandonedWorker = !knownPreApplyFailure && worker?.created && worker.image
    && await installerWorkerRetired({ worker, workerBirthBound: true });
  if (!knownPreApplyFailure && !abandonedWorker) return false;

  const root = runtimeRoot ?? path.resolve(dataDir, "..");
  return withRuntimeInstallationLease(root, lease => store.runMaintenanceMutation(() => {
    const current = observe();
    if (!current?.live || !current.ready || current.degraded || current.process?.pid !== process.pid
      || current.process.instanceId !== process.instanceId || current.process.releaseId !== process.releaseId
      || !runtimePointerSelects(root, process.releaseId)) return false;
    const metadata = { autonomousExternalRecovery: { ...process, originalRevision: original.revision } };
    const patch = knownPreApplyFailure
      ? { status: "failed", outcome: "recovered-before-apply", phase: "installer-recovered-before-apply", metadata }
      : { status: "reconciling", outcome: "unknown", phase: "installer-recovery-required", metadata };
    return store.transition(original.operationId, patch, { expectedRevision: original.revision }).applied;
  }, { requestId: original.operationId, prepare: () => lease.assertOwned() }));
}

export function installerCutoverSnapshot({
  operation, runs, pendingAdmission, maintenanceCount = 0, maintenanceAdmissionProtected = false, runtimeReady = false,
}) {
  const active = runs.filter(taskRunIsActive);
  return {
    protocol: 1,
    waitAdmissionProtocol: 2,
    ...(maintenanceAdmissionProtected ? { maintenanceAdmissionProtocol: 1 } : {}),
    operationId: operation?.operationId ?? null,
    revision: operation?.revision ?? null,
    mode: operation?.metadata?.autonomousInstaller?.mode ?? null,
    admissionClosed: installerAdmissionClosed(operation, runtimeReady),
    activeCount: active.length + maintenanceCount,
    unknownCount: active.filter(run => run.activityUnknown === true).length,
    pendingAdmission: pendingAdmission === true,
  };
}

// Executed on the owning runtime. Every SQLite retry repeats idle inspection
// inside the synchronous callback immediately before the original's CAS.
export function claimInstallerWaitCutover({ store, dataDir, observe, isStopping,
  readOperation = () => installerCutoverOperation(store, dataDir) },
  { operationId, process: expectedProcess, oldProcesses } = {}) {
  return store.runMaintenanceMutation(() => {
    const health = observe();
    const state = health.installerCutover;
    const operation = readOperation();
    const binding = operation?.metadata?.autonomousInstaller;
    const local = binding?.localWindowBranch;
    const sameProcess = expectedProcess && health.process.pid === expectedProcess.pid
      && health.process.instanceId === expectedProcess.instanceId
      && health.process.releaseId === expectedProcess.releaseId
      && (local ? local.process.pid === health.process.pid
        && local.process.instanceId === health.process.instanceId
        && local.process.releaseId === health.process.releaseId : oldProcesses?.[1]?.pid === health.process.pid);
    if (!health.live || !health.ready || isStopping() || !sameProcess
      || !operationId || operation?.operationId !== operationId || operation.status !== "running"
      || state.operationId !== operationId || state.revision !== operation.revision
      || binding.waitAdmissionProtocol !== 2
      || (binding.maintenanceAdmissionProtocol !== undefined
        && (binding.maintenanceAdmissionProtocol !== 1 || state.maintenanceAdmissionProtocol !== 1))
      || operation.metadata.autonomousInstaller.mode !== "wait") {
      throw new Error("Waiting installation identity or runtime changed");
    }
    if (operation.phase === "installer-stopping") return health;
    if (!observesOpenWait(operation)) throw new Error("Not a waiting installer original");
    if (state.unknownCount) throw new Error("Current turn activity is unknown");
    if (state.activeCount || state.pendingAdmission) return health;

    const closed = { ...state, admissionClosed: true, revision: operation.revision + 1 };
    const result = store.transition(operationId, {
      phase: "installer-stopping", metadata: { autonomousWait: { process: health.process, state: closed, oldProcesses } },
    }, { expectedRevision: operation.revision });
    if (!result.applied) throw new Error("Waiting checkpoint changed");
    return { ...health, installerCutover: closed };
  }, { requestId: operationId });
}

export function wakeRefusedInstallerWait({ store, dataDir, wake,
  admissionClosed = () => installerAdmissionClosed(installerCutoverOperation(store, dataDir)) }, operationId) {
  const operation = store.getReadonly(operationId);
  if (!matchesInstaller(operation, installerScope(dataDir))) return false;
  const released = (operation.status === "failed" && (
    operation.phase === "previous-ready" || operation.phase === "installer-force-refused-before-stop"
    || operation.phase === "installer-recovered-before-apply"
    || (operation.phase === "installer-wait-refused"
      && operation.metadata.autonomousInstaller.waitAdmissionProtocol === 2)
  )) || (operation.status === "succeeded" && operation.phase === "ready")
    || (operation.status === "reconciling" && operation.phase === "installer-recovery-required");
  if (!released || admissionClosed()) return false;
  wake();
  return true;
}
