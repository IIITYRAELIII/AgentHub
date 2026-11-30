import { randomUUID } from "node:crypto";
import { maintenanceOperationIsTerminal } from "../domain/maintenance-operation.mjs";

// Restart has one runtime-wide identity. Only synchronous persistence enters
// this lane; draining turns, notifications and process launch remain outside.
export function mutateRestartOperation(store, operation, requestId = null) {
  if (typeof store?.runRestartMutation !== "function") {
    throw new TypeError("Restart operation mutation capability is required");
  }
  return store.runRestartMutation(operation, { requestId });
}

export function restartOperationId(store) {
  return typeof store.idFactory === "function" ? store.idFactory() : randomUUID();
}

export function retainedRestartRequest(store, request) {
  return request && !request.operationId
    ? { ...request, operationId: restartOperationId(store) }
    : request;
}

export async function recoverRestartOperation(store, request, target, launch) {
  const retained = retainedRestartRequest(store, request);
  const originalId = launch?.operationId;
  return mutateRestartOperation(store, () => {
    const operation = originalId || request?.operationId
      ? store.get(originalId || request.operationId)
      : store.migrateLegacyRestart(retained, target) ?? store.latestRestart(target);
    if (originalId && (operation?.kind !== "restart"
      || (operation.metadata?.expectedReleaseId ?? "") !== launch.releaseId)) {
      throw new Error("Replacement launch does not match the persisted restart intent");
    }
    if (operation?.kind !== "restart" || maintenanceOperationIsTerminal(operation)) return null;
    store.recoverInterrupted({ operationIds: [operation.operationId] });
    // Cold boot can record an interruption, but only the exact launched Host can settle it.
    return launch && !originalId ? null : store.get(operation.operationId);
  }, originalId || retained?.operationId);
}
