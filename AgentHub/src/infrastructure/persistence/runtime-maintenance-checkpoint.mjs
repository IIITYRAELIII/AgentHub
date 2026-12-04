import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";

import { callDesktopControl } from "../process/desktop-control.mjs";
import { readInstanceLockOwner, SingleInstanceGuard } from "../process/instance-lock.mjs";

const dataKey = directory => process.platform === "win32" ? directory.toLowerCase() : directory;

async function readRuntimeLock(dataDir) {
  try { return JSON.parse(await readFile(path.join(dataDir, "bot.lock"), "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return null;
  }
}

function externalScope(record) {
  const { kind, streamId, threadId } = record ?? {};
  if (kind === "restart") return ["agent-hub-installer", "agent-hub-runtime"].includes(streamId);
  return kind === "storage-retention" && streamId === "agent-hub-runtime"
    && ["runtime-update-backup-provenance", "storage-retention"].includes(threadId);
}

export async function runRuntimeMaintenanceCheckpoint(store, owner, request) {
  const { action, operationId, record, changes, revision, requestId, approved, dataDir, instanceId } = request ?? {};
  if (!owner.instanceId || owner.instanceId !== instanceId
    || typeof dataDir !== "string" || dataKey(await realpath(dataDir)) !== dataKey(await realpath(owner.dataDir))
    || typeof operationId !== "string" || !operationId || operationId.length > 200) {
    throw new Error("Runtime maintenance checkpoint owner changed");
  }
  if (action === "cancel-installer-wait") {
    const { cancelInstallerWaitingAdmission } = await import("../../application/installer-cutover.mjs");
    return cancelInstallerWaitingAdmission({ store, dataDir: owner.dataDir }, { operationId, revision, requestId });
  }
  if (action === "installer-storage-cleanup" && owner.cleanupInstallerStorage) {
    return owner.cleanupInstallerStorage(approved);
  }
  return store.runMaintenanceMutation(() => {
    if (action === "create" && externalScope(record) && record.operationId === operationId) {
      return store.create(record);
    }
    const original = store.get(operationId);
    if (action === "transition" && externalScope(original) && Number.isSafeInteger(revision)
      && changes && typeof changes === "object" && !Array.isArray(changes)) {
      return store.transition(operationId, changes, { expectedRevision: revision });
    }
    throw new Error("Invalid external runtime maintenance checkpoint");
  }, { requestId: operationId, timeoutMs: 5000 });
}

export async function externalRuntimeMaintenanceCheckpoint(store, runtimeRoot, request, {
  control = callDesktopControl,
  requireLive = false,
  readyOwner = null,
  timeoutMs = 15_000,
  write = () => store.runMaintenanceMutation(() => request.action === "create"
    ? store.create(request.record)
    : store.transition(request.operationId, request.changes, { expectedRevision: request.revision }),
  { requestId: request.operationId, timeoutMs: 5000 }),
} = {}) {
  const dataDir = await realpath(store.dataDir);
  const dispatch = instanceId => {
    const commandId = "runtime-checkpoint:" + createHash("sha256")
      .update(JSON.stringify([request.operationId, request.action, request.revision, request.requestId])).digest("hex");
    return control("runtime-maintenance-checkpoint", { ...request, dataDir, instanceId },
      { runtimeRoot, commandId, timeoutMs });
  };
  if (readyOwner) {
    // The installer observed Ready over signed Desktop control and checked the
    // native launch. The record addresses that owner; the signed receiver
    // proves the token. A second token round trip would wait on the same loop.
    const lock = await readRuntimeLock(dataDir);
    const { pid, releaseId, instanceToken } = readyOwner;
    if (!Number.isSafeInteger(pid) || pid <= 0 || typeof releaseId !== "string" || !releaseId
      || typeof instanceToken !== "string" || !instanceToken
      || lock?.ready !== true || lock.pid !== pid || lock.releaseId !== releaseId
      || lock.instanceToken !== instanceToken || lock.runtimeWriterProtocol !== readyOwner.runtimeWriterProtocol) {
      throw new Error("Runtime maintenance checkpoint owner changed");
    }
    if (lock.runtimeWriterProtocol === 1) {
      try { return await dispatch(instanceToken); }
      catch (error) {
        if (error.desktopControlRejected === true) throw error;
        // Loss of the signed reply can happen on either side of the CAS.
        throw Object.assign(new Error("Ready checkpoint reply is unconfirmed", { cause: error }),
          { code: "HUB_READY_CHECKPOINT_UNCONFIRMED" });
      }
    }
    // Published older owners still require the original live socket proof.
    if (await readInstanceLockOwner(dataDir) !== instanceToken) {
      throw new Error("Runtime maintenance checkpoint owner changed");
    }
    return write();
  }
  const deadline = performance.now() + 5_000;
  for (;;) {
    const instanceId = await readInstanceLockOwner(dataDir);
    if (instanceId) {
      const lock = await readRuntimeLock(dataDir);
      if (lock?.instanceToken === instanceId) {
        if (lock.runtimeWriterProtocol !== 1) {
          // A previously released running Hub cannot dispatch the new request.
          return write();
        }
        // An ambiguous response is resolved by the original read/CAS, never
        // by issuing a direct write against the still-running owner.
        return dispatch(instanceId);
      }
    } else {
      if (requireLive) throw new Error("Installer storage cleanup requires a running Hub");
      const offline = new SingleInstanceGuard({ dataDir });
      let reserved = false;
      try {
        await offline.acquire({ writeRecord: false });
        reserved = true;
      } catch (error) { if (error.code !== "HUB_INSTANCE_OCCUPIED") throw error; }
      if (reserved) {
        try { return await write(); }
        finally { await offline.release(); }
      }
    }
    // A stopped helper has no instance record. Another helper waits for its
    // short write, or switches to the live endpoint if Hub starts in between.
    if (performance.now() >= deadline) throw new Error("Runtime maintenance checkpoint owner did not become available");
    await wait(25);
  }
}
