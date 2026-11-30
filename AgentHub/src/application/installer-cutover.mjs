import path from "node:path";
import { taskRunIsActive } from "../domain/task-runs.mjs";

function installerScope(dataDir) {
  const root = path.resolve(dataDir, "..");
  return { kind: "restart", streamId: "agent-hub-installer", threadId: runtimeKey(root) };
}

const runtimeKey = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);

function matchesInstaller(operation, scope) {
  const binding = operation?.metadata?.autonomousInstaller;
  return binding && operation.kind === scope.kind && operation.streamId === scope.streamId
    && operation.threadId === scope.threadId && runtimeKey(binding.runtimeRoot) === scope.threadId
    && ["wait", "force"].includes(binding.mode);
}

// The maintenance original owns the fence. This adapter creates no operation,
// timer, run state or provider effect. Every admission reads the current row.
export function installerCutoverOperation(store, dataDir) {
  const scope = installerScope(dataDir);
  const operation = store.activeForReadonly({ ...scope, allowMissingTable: true });
  return matchesInstaller(operation, scope) ? operation : null;
}

function observesOpenWait(operation) {
  const binding = operation?.metadata?.autonomousInstaller;
  return operation?.phase === "installer-waiting" && binding?.mode === "wait" && binding.waitAdmissionProtocol === 2;
}

export function installerAdmissionClosed(operation) {
  return Boolean(operation) && !observesOpenWait(operation);
}

export function installerCutoverSnapshot({ operation, runs, pendingAdmission, maintenanceCount = 0 }) {
  const active = runs.filter(taskRunIsActive);
  return {
    protocol: 1,
    waitAdmissionProtocol: 2,
    operationId: operation?.operationId ?? null,
    revision: operation?.revision ?? null,
    mode: operation?.metadata?.autonomousInstaller?.mode ?? null,
    admissionClosed: installerAdmissionClosed(operation),
    activeCount: active.length + maintenanceCount,
    unknownCount: active.filter(run => run.activityUnknown === true).length,
    pendingAdmission: pendingAdmission === true,
  };
}

// Executed on the owning runtime. Every SQLite retry repeats idle inspection
// inside the synchronous callback immediately before the original's CAS.
export function claimInstallerWaitCutover({ store, dataDir, observe, isStopping },
  { operationId, process: expectedProcess, oldProcesses } = {}) {
  return store.runMaintenanceMutation(() => {
    const health = observe();
    const state = health.installerCutover;
    const sameProcess = expectedProcess && health.process.pid === expectedProcess.pid
      && health.process.instanceId === expectedProcess.instanceId
      && health.process.releaseId === expectedProcess.releaseId
      && oldProcesses?.[1]?.pid === health.process.pid;
    const operation = installerCutoverOperation(store, dataDir);
    if (!health.live || !health.ready || isStopping() || !sameProcess
      || !operationId || operation?.operationId !== operationId || operation.status !== "running"
      || state.operationId !== operationId || state.revision !== operation.revision
      || operation.metadata.autonomousInstaller.waitAdmissionProtocol !== 2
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

export function wakeRefusedInstallerWait({ store, dataDir, wake }, operationId) {
  const operation = store.getReadonly(operationId);
  if (!matchesInstaller(operation, installerScope(dataDir)) || operation.status !== "failed"
    || operation.phase !== "installer-wait-refused"
    || operation.metadata.autonomousInstaller.waitAdmissionProtocol !== 2) return false;
  wake();
  return true;
}
