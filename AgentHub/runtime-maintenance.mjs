import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { runtimeStatus, verifyInstalledRuntime, installPreparedRuntime } from "./src/runtime/runtime-manager.mjs";
import { MaintenanceOperationStore } from "./src/infrastructure/persistence/maintenance-operation-store.mjs";
import { rewriteTerminalOutboxPayloadPage } from "./src/infrastructure/persistence/terminal-outbox-payload-maintenance.mjs";
import { canonicalPath, loadProjects, samePath } from "./src/infrastructure/filesystem/config.mjs";
import { installReadyPackage } from "./src/runtime/ready-package-installation.mjs";
import { registerInstallerStorageEvidence, registerLegacyInstallerCustody } from "./src/infrastructure/persistence/autonomous-installer-storage.mjs";
import { RuntimeUpdateBackupRetention } from "./src/infrastructure/persistence/runtime-update-backup-retention.mjs";
import { withStorageRetentionLease } from "./src/composition/storage-retention-composition.mjs";
import { StorageRetentionService } from "./src/application/storage-retention-service.mjs";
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
    if (action === "manual-locks") return locks.inventory();
    return action === "manual-lock-retire" ? locks.release(input) : locks.command(input);
  }
  if (action === "install") return installPreparedRuntime(input);
  if (action === "package-install") return installReadyPackage(input);
  if (action === "terminal-outbox-payload") return rewriteTerminalOutboxPayloadPage(input.runtimeRoot, input);
  if (action === "prerelease-worktree-migrate" || action === "prerelease-build-pin") {
    if (typeof input.projectRoot !== "string" || !path.isAbsolute(input.projectRoot)) {
      throw new Error("PreRelease maintenance requires an absolute registered project root");
    }
    const dataDir = path.join(input.runtimeRoot, "data");
    const databaseFile = path.join(dataDir, "journal.sqlite");
    const catalog = new WorkspaceCatalogStore({ databaseFile, readOnly: true });
    try {
      await catalog.load();
      const workspace = catalog.workspace(input.workspaceId);
      if (workspace?.archivedAtMs != null || workspace?.settings?.releaseWorkflowEnabled !== true) {
        throw new Error("PreRelease maintenance requires the release-enabled Workspace for this project");
      }
      let configuredRoot = String(workspace.settings.workingDirectory ?? "").trim();
      if (!configuredRoot) {
        const config = JSON.parse(await readFile(path.join(input.runtimeRoot, "config.json"), "utf8"));
        configuredRoot = config.projectRoot;
      }
      if (!configuredRoot || !samePath(configuredRoot, input.projectRoot)) {
        throw new Error("PreRelease maintenance requires the release-enabled Workspace for this project");
      }
      const projectRoot = canonicalPath(configuredRoot);
      const tasks = new TaskBoardStore({ databaseFile, readOnly: true });
      try {
        const owner = new TaskIntegrationGitService({ dataDir,
          readPreparationAuthority: root => catalog.preparationIsolationAuthority(root),
          readAcceptedAwaitOutcome: id => tasks.lifecycleOutcome(id) });
        if (action === "prerelease-build-pin") return await owner.pinPreReleaseBuild({ ...input, projectRoot });
        return await owner.migratePreReleaseWorktree({ ...input, projectRoot,
          readAwaitResults: (workspaceId, root) => tasks.acceptedReleaseResults(workspaceId, root) });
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
    const store = new MaintenanceOperationStore({ dataDir: path.join(input.runtimeRoot, "data") });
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
    const dataDir = path.join(input.runtimeRoot, "data"), store = new MaintenanceOperationStore({ dataDir });
    const owner = new RuntimeUpdateBackupRetention({ runtimeRoot: input.runtimeRoot, store });
    const service = new StorageRetentionService({ store, owners: [owner],
      readContext: async () => {
        const health = await callDesktopControl("runtime-health", {}, { runtimeRoot: input.runtimeRoot, timeoutMs: 5000 });
        const pointer = JSON.parse(await readFile(path.join(input.runtimeRoot, "current.json"), "utf8"));
        return { ready: health.live === true && health.ready === true && health.process?.releaseId === pointer.current,
          busy: health.diagnostics?.storageRetention?.busy !== false, releaseId: pointer.current, isolated: false };
      }, withLease: fn => withStorageRetentionLease(dataDir, fn) });
    return { result: await service.runApproved(input.approved), status: service.status() };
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
