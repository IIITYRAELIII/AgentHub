import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { runtimeStatus, verifyInstalledRuntime, installPreparedRuntime } from "./src/runtime/runtime-manager.mjs";
import { MaintenanceOperationStore } from "./src/infrastructure/persistence/maintenance-operation-store.mjs";
import { externalRuntimeMaintenanceCheckpoint } from "./src/infrastructure/persistence/runtime-maintenance-checkpoint.mjs";
import { rewriteTerminalOutboxPayloadPage } from "./src/infrastructure/persistence/terminal-outbox-payload-maintenance.mjs";
import { canonicalPath, loadProjects, samePath } from "./src/infrastructure/filesystem/config.mjs";
import { installReadyPackage } from "./src/runtime/ready-package-installation.mjs";
import { registerInstallerStorageEvidence, registerLegacyInstallerCustody } from "./src/infrastructure/persistence/autonomous-installer-storage.mjs";
import { RuntimeUpdateBackupRetention } from "./src/infrastructure/persistence/runtime-update-backup-retention.mjs";
import { runApprovedInstallerStorageCleanup, withStorageRetentionLease } from "./src/composition/storage-retention-composition.mjs";
import { callDesktopControl } from "./src/infrastructure/process/desktop-control.mjs";
import { TaskIntegrationGitService } from "./src/infrastructure/filesystem/task-integration-git.mjs";
import { WorkspaceCatalogStore } from "./src/infrastructure/persistence/workspace-catalog-store.mjs";
import { TaskBoardStore } from "./src/infrastructure/persistence/task-board-store.mjs";
import { ManualLockControl } from "./src/runtime/manual-lock-control.mjs";

// Application maintenance protocol, separate from release orchestration. The
// application remains the sole owner of its pointer, installation and database.
export async function runtimeMaintenance(action, input) {
  if (!input || typeof input.runtimeRoot !== "string" || !path.isAbsolute(input.runtimeRoot)) {
    throw new TypeError("Maintenance requires an absolute runtimeRoot");
  }
  if (action === "status") return runtimeStatus({ runtimeRoot: input.runtimeRoot, requireProcessEvidence: true });
  if (action === "reconcile-terminal-commands") {
    if (typeof input.requestId !== "string" || !input.requestId.trim()) throw new TypeError("Recovery request ID is required");
    return callDesktopControl(action, {}, { runtimeRoot: input.runtimeRoot, commandId: input.requestId.trim(),
      timeoutMs: 120_000 });
  }
  if (action === "verify") return verifyInstalledRuntime(input);
  if (["manual-locks", "manual-lock-retire", "manual-lock-command"].includes(action)) {
    const locks = new ManualLockControl({ runtimeRoot: input.runtimeRoot });
    if (action === "manual-locks") return locks.inventory({
      commandId: input.requestId,
      desktopTimeoutMs: Number.isSafeInteger(input.timeoutMs) && input.timeoutMs > 0
        ? Math.min(input.timeoutMs, 75_000) : undefined,
    });
    return action === "manual-lock-retire" ? locks.release(input) : locks.command(input);
  }
  if (action === "install") return installPreparedRuntime(input);
  if (action === "package-install") return installReadyPackage(input);
  if (action === "terminal-outbox-payload") return rewriteTerminalOutboxPayloadPage(input.runtimeRoot, input);
  if (["dev-release-pin", "dev-build-pin", "dev-release-activate"].includes(action)) {
    if (typeof input.projectRoot !== "string" || !path.isAbsolute(input.projectRoot)) {
      throw new Error("Dev release maintenance requires an absolute registered project root");
    }
    const dataDir = path.join(input.runtimeRoot, "data");
    const databaseFile = path.join(dataDir, "journal.sqlite");
    const catalog = new WorkspaceCatalogStore({ databaseFile, readOnly: true });
    try {
      await catalog.load();
      const workspace = catalog.workspace(input.workspaceId);
      if (workspace?.archivedAtMs != null || workspace?.settings?.releaseWorkflowEnabled !== true) {
        throw new Error("Dev release maintenance requires the release-enabled Workspace for this project");
      }
      let configuredRoot = String(workspace.settings.workingDirectory ?? "").trim();
      if (!configuredRoot) {
        const config = JSON.parse(await readFile(path.join(input.runtimeRoot, "config.json"), "utf8"));
        configuredRoot = config.projectRoot;
      }
      if (!configuredRoot || !samePath(configuredRoot, input.projectRoot)) {
        throw new Error("Dev release maintenance requires the release-enabled Workspace for this project");
      }
      const projectRoot = canonicalPath(configuredRoot);
      const tasks = new TaskBoardStore({ databaseFile, readOnly: true });
      try {
        const owner = new TaskIntegrationGitService({ dataDir,
          readPreparationAuthority: root => catalog.preparationIsolationAuthority(root),
          readAcceptedAwaitOutcome: id => tasks.lifecycleOutcome(id) });
        if (action === "dev-release-activate") return await owner.retireLegacyPreRelease({ ...input, projectRoot,
          readAwaitResults: (workspaceId, root) => tasks.acceptedReleaseResults(workspaceId, root),
          readTaskDevHistory: (id, root) => tasks.taskDevHistory(id, root),
          readMigrationTask: id => tasks.task(id) });
        if (action === "dev-build-pin" && (!input.commit || !input.tree)) throw new Error("Exact build commit and tree are required");
        return await owner.pinDevRelease({ ...input, projectRoot,
          ...(action === "dev-release-pin" ? { commit: null, tree: null } : {}),
          readReleaseTask: id => tasks.task(id), readReleaseTasks: id => tasks.releaseTasksSnapshot(id),
          readTaskDevHistory: (id, root) => tasks.taskDevHistory(id, root) });
      } finally { tasks.close(); }
    } finally { catalog.close(); }
  }
  if (action === "config-validate") {
    const raw = JSON.parse(await readFile(path.join(input.runtimeRoot, "config.json"), "utf8"));
    loadProjects(raw, path.resolve(raw.projectRoot || input.defaultProject));
    return { valid: true };
  }
  if (action === "maintenance-read") {
    if (typeof input.operationId !== "string" || !input.operationId) throw new TypeError("Maintenance original is required");
    return new MaintenanceOperationStore({ dataDir: path.join(input.runtimeRoot, "data") }).getReadonly(input.operationId);
  }
  if (action === "installer-storage-register") {
    const store = new MaintenanceOperationStore({ dataDir: path.join(input.runtimeRoot, "data"), externalRuntimeRoot: input.runtimeRoot });
    if (input.custody?.inspectOnly) return registerLegacyInstallerCustody({ ...input, ...input.custody, store });
    return withStorageRetentionLease(store.dataDir ?? path.join(input.runtimeRoot, "data"),
      () => input.custody ? registerLegacyInstallerCustody({ ...input, ...input.custody, store }) : registerInstallerStorageEvidence({ ...input, store }));
  }
  if (action === "installer-storage-preview") {
    const store = new MaintenanceOperationStore({ dataDir: path.join(input.runtimeRoot, "data") });
    const owner = new RuntimeUpdateBackupRetention({ runtimeRoot: input.runtimeRoot, store });
    const page = await owner.list({ after: input.after ?? null, limit: 3 });
    const previews = [];
    for (const candidate of page.items) previews.push({ ownerId: owner.id, candidate, ...await owner.preview({ candidate }) });
    return { ...page, previews, status: owner.status() };
  }
  if (action === "installer-storage-cleanup") {
    const { runtimeRoot, approved } = input;
    if (!Array.isArray(approved)) throw new TypeError("Approved retention requires a bounded nonempty preview list");
    const operationId = "installer-storage:" + createHash("sha256").update(JSON.stringify(approved)).digest("hex");
    const store = new MaintenanceOperationStore({ dataDir: path.join(runtimeRoot, "data") });
    return externalRuntimeMaintenanceCheckpoint(store, runtimeRoot, { action, operationId, approved }, {
      requireLive: true, timeoutMs: 120_000,
      write: () => runApprovedInstallerStorageCleanup({ runtimeRoot, store, approved,
        readHealth: () => callDesktopControl("runtime-health", {}, { runtimeRoot, timeoutMs: 5_000 }) }),
    });
  }
  throw new Error("Unsupported application maintenance action");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    const result = await runtimeMaintenance(process.argv[2], JSON.parse(Buffer.concat(chunks).toString("utf8")));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ error: error.message, name: error.name,
      ...(typeof error.code === "string" ? { code: error.code } : {}) })}\n`);
    process.exitCode = 1;
  }
}
