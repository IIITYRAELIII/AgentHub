import { readHistoricalRetentionGeneration } from "../infrastructure/persistence/task-publication-history.mjs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { StorageRetentionService, STORAGE_RETENTION_OPERATION_ID } from "../application/storage-retention-service.mjs";
import { withInterprocessLocks } from "../infrastructure/process/interprocess-lock.mjs";
import { defaultRuntimeRoot } from "../infrastructure/filesystem/runtime-layout.mjs";
import { RuntimeReleaseRetention } from "../infrastructure/filesystem/runtime-release-retention.mjs";
import { RuntimeUpdateBackupRetention } from "../infrastructure/persistence/runtime-update-backup-retention.mjs";
import { withBackupDiscoveryReader } from "../infrastructure/persistence/backup-discovery-reader.mjs";
import { withSealedRuntimeExecutor } from "../infrastructure/filesystem/sealed-runtime-executor.mjs";

// Foreground finite series and background passes use the SAME real lease.
// Passing its token to runApproved must not shorten the native producer lifetime
// to the nested per-unit installation lease. No child survives this callback.
export function withStorageRetentionLease(dataDir, operation) {
  return withInterprocessLocks([path.join(dataDir, "storage-retention")],
    lease => withSealedRuntimeExecutor(() => operation(lease)), { timeoutMs: 250 });
}

export function storageRetentionEnabled({ environment = process.env } = {}) {
  return Boolean(environment.AGENT_HUB_RELEASE_ID) && environment.AGENT_HUB_ISOLATED_ACCEPTANCE !== "1";
}

export async function runApprovedInstallerStorageCleanup({ runtimeRoot, store, approved, readHealth, isStopping }) {
  const owner = new RuntimeUpdateBackupRetention({ runtimeRoot, store, isStopping });
  const service = new StorageRetentionService({ store, owners: [owner], isStopping,
    readContext: async () => {
      const health = await readHealth();
      const pointer = JSON.parse(await readFile(path.join(runtimeRoot, "current.json"), "utf8"));
      return { ready: health.live === true && health.ready === true && health.process?.releaseId === pointer.current,
        busy: health.diagnostics?.storageRetention?.busy !== false, releaseId: pointer.current, isolated: false };
    }, withLease: fn => withStorageRetentionLease(store.dataDir, fn) });
  return { result: await service.runApproved(approved), status: service.status() };
}

export function createStorageRetentionComposition({ config, store, taskBoard, taskGitWorkspaces, releaseGitWorkspaces,
  timers, readReady, readBusy, isStopping, isCutoverBlocked = () => false, health, trace = null, environment = process.env } = {}) {
  if (!storageRetentionEnabled({ environment })) return null;
  const runtimeRoot = environment.AGENT_HUB_RUNTIME_ROOT ?? defaultRuntimeRoot({ environment });
  const readGeneration = (operationId, generation) => readHistoricalRetentionGeneration({ dataDir: config.dataDir, operationId, generation });
  const effectBlocked = () => isStopping() || isCutoverBlocked();
  const service = new StorageRetentionService({ store, timers, isStopping, trace,
    owners: [new RuntimeUpdateBackupRetention({ runtimeRoot, store,
      isStopping: effectBlocked, readBusy, trace,
      withDiscoveryReader: discover => withBackupDiscoveryReader({ dataDir: store.dataDir, trace,
        commandId: STORAGE_RETENTION_OPERATION_ID }, discover) }),
      taskGitWorkspaces.storageRetentionOwner({ taskBoard, readGeneration,
        isStopping: () => effectBlocked() || readBusy() }),
      new RuntimeReleaseRetention({ runtimeRoot, pythonExe: config.pythonExe,
        isStopping: effectBlocked, readOperation: id => store.get(id), trace }),
      releaseGitWorkspaces.storageRetentionOwner({
        readGeneration: readGeneration,
        isStopping: () => effectBlocked() || readBusy(),
      }),
      releaseGitWorkspaces.selectedRepositoryRetentionOwner({ taskBoard, store,
        recordTiming: taskGitWorkspaces.recordTiming,
        readGeneration: readGeneration,
        isStopping: () => effectBlocked() || readBusy(),
      }),
      taskGitWorkspaces.artifactRetentionOwner({ taskBoard, store,
        readGeneration: readGeneration,
        isStopping: () => effectBlocked() || readBusy(),
      })],
    readContext: () => ({ ready: readReady(), busy: readBusy(), cutoverBlocked: isCutoverBlocked(),
      releaseId: environment.AGENT_HUB_RELEASE_ID, isolated: false }),
    withLease: fn => withStorageRetentionLease(config.dataDir, fn),
  });
  // Health reads only cached bounded status, never the maintenance DB or files.
  health.setDiagnosticSource("storageRetention", () => ({ ...service.status(), busy: readBusy() }));
  return service;
}
