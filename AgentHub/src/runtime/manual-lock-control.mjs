import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import { cancelInstallerWaitingAdmission, installerCutoverOperation } from "../application/installer-cutover.mjs";
import { manualLockInventory } from "../application/manual-lock-inventory.mjs";
import { runtimeLayout } from "../infrastructure/filesystem/runtime-layout.mjs";
import { inspectOperationalGitLocks, isRepositoryGitGuardSelection } from "../infrastructure/filesystem/operational-git-lock-inventory.mjs";
import { TaskGitWorkspaceService } from "../infrastructure/filesystem/task-git-workspace.mjs";
import { DurableCommandReceipts, commandFingerprint } from "../infrastructure/persistence/durable-command-receipts.mjs";
import { MaintenanceOperationStore } from "../infrastructure/persistence/maintenance-operation-store.mjs";
import { externalRuntimeMaintenanceCheckpoint } from "../infrastructure/persistence/runtime-maintenance-checkpoint.mjs";
import { TaskBoardStore } from "../infrastructure/persistence/task-board-store.mjs";
import { WorkspaceCatalogStore } from "../infrastructure/persistence/workspace-catalog-store.mjs";
import { callDesktopControl } from "../infrastructure/process/desktop-control.mjs";
import { inspectManualInterprocessLock, retireManualInterprocessLock, withInterprocessLocks } from "../infrastructure/process/interprocess-lock.mjs";
import { publicationLockTarget } from "../infrastructure/process/publication-lock.mjs";
import { runtimeCommandReceiptFile } from "../infrastructure/process/runtime-command.mjs";
import { cancelStoppedTaskOperation, recoverStoppedGitGuard, stoppedTaskOwner } from "./manual-lock-task-owner.mjs";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const digest = /^[a-f0-9]{64}$/u;
const keyedLeases = /^(task-lifecycle|task-git-dev|task-dependencies|repository-deps|release-await|release-git|release-generation|native-repository)-[a-z0-9-]+\.lock$/u;
const names = new Map([
  ["task-lifecycle", "Task lifecycle"],
  ["task-git-dev", "Git dev / Integrate"],
  ["task-dependencies", "Task dependencies"],
  ["repository-deps", "Shared dependency input"],
  ["release-await", "Workspace Accept"],
  ["release-git", "Git PreRelease"],
  ["release-generation", "Release generation custody"],
  ["native-repository", "Git native repository"],
]);

const identify = target => createHash("sha256").update(target).digest("hex");
const optional = async operation => operation().catch(error => {
  if (error.code === "ENOENT") return null;
  throw error;
});

async function physicalDirectory(directory) {
  const info = await optional(() => lstat(directory));
  if (!info?.isDirectory() || info.isSymbolicLink()) return false;
  const actual = await realpath(directory);
  return process.platform === "win32" ? actual.toLowerCase() === directory.toLowerCase() : actual === directory;
}

export class ManualLockControl {
  constructor({ runtimeRoot, inspect = inspectManualInterprocessLock, retire = retireManualInterprocessLock,
    desktop, trace = null } = {}) {
    if (typeof runtimeRoot !== "string" || !path.isAbsolute(runtimeRoot)) throw new TypeError("An absolute runtime root is required");
    const layout = runtimeLayout(runtimeRoot);
    this.root = layout.root;
    this.dataDir = layout.dataDir;
    this.inspect = inspect;
    this.retire = retire;
    this.desktop = desktop ?? callDesktopControl;
    this.trace = trace;
    this.stopDesktop = desktop ?? ((action, params, options) => this.#sendDesktopStop(action, params, options));
    this.maintenance = new MaintenanceOperationStore({ dataDir: this.dataDir });
    this.receipts = new DurableCommandReceipts({ file: path.join(this.dataDir, "local-window", "lock-action-receipts.json") });
  }

  async #resources() {
    const targets = new Map();
    const add = (name, target) => targets.set(identify(target), { name, target });
    if (await physicalDirectory(this.root)) add("Runtime installation", path.join(this.root, ".runtime-installation"));
    const publication = path.resolve(publicationLockTarget());
    if (await physicalDirectory(path.dirname(publication))) add("Publication", publication);
    if (await physicalDirectory(this.dataDir)) {
      add("SQLite / Journal", path.join(this.dataDir, "journal.sqlite"));
      add("Storage retention", path.join(this.dataDir, "storage-retention"));
      add("Native Git object store", path.join(this.dataDir, "native-git-objects"));
      add("Telegram command receipts", path.join(this.dataDir, "telegram-application-command-receipts.json"));
      const locks = path.join(this.dataDir, "locks");
      if (await physicalDirectory(locks)) {
        for (const leaf of await readdir(locks)) {
          const match = keyedLeases.exec(leaf);
          if (match) add(names.get(match[1]), path.join(locks, leaf.slice(0, -5)));
        }
      }
      const panel = path.join(this.dataDir, "local-window");
      if (await physicalDirectory(panel)) {
        add("Emergency panel command", path.join(panel, "dispatch"));
        add("Manual lock action receipts", path.join(panel, "lock-action-receipts.json"));
        for (const leaf of await readdir(panel)) {
          if (leaf.startsWith("stop-") && leaf.endsWith(".lock") && uuid.test(leaf.slice(5, -5))) {
            add("Manual stop delivery", path.join(panel, leaf.slice(0, -5)));
          }
        }
      }
    }
    const commandReceipt = runtimeCommandReceiptFile(this.root);
    if (await physicalDirectory(path.dirname(commandReceipt))) add("Runtime command receipts", commandReceipt);
    return targets;
  }

  async list() {
    const rows = [];
    for (const [resourceId, resource] of await this.#resources()) {
      const lock = await this.inspect(resource.target).catch(() => ({
        status: "unknown", lockPath: `${resource.target}.lock`, owner: null, selection: null,
      }));
      if (lock.status !== "available") rows.push({ resourceId, name: resource.name, ...lock,
        actions: lock.status === "recoverable" ? ["retire"] : [] });
    }
    if (await optional(() => lstat(path.join(this.dataDir, "runtime.sqlite")))) {
      try {
        const installer = installerCutoverOperation(this.maintenance, this.dataDir);
        if (installer) {
          const binding = installer.metadata.autonomousInstaller;
          rows.push({
            kind: "installer", name: "Runtime installer", status: installer.phase,
            owner: { pid: binding.workerPid ?? null, operationId: installer.operationId },
            operationId: installer.operationId, revision: installer.revision,
            actions: installer.status === "running" && installer.phase === "installer-waiting"
              && binding.mode === "wait" && binding.waitAdmissionProtocol === 2 ? ["cancel-installer-wait"] : [],
          });
        }
      } catch {
        rows.push({ kind: "installer", name: "Runtime installer", status: "unknown", owner: null, actions: [] });
      }
    }
    if (await physicalDirectory(this.dataDir)) {
      const git = await inspectOperationalGitLocks(this.dataDir).catch(() => [
        { kind: "git-integration-block", name: "Git lock inventory", status: "unknown" },
      ]);
      const stopped = await stoppedTaskOwner(this.dataDir).catch(() => false);
      for (const row of git) rows.push({ ...row, actions: stopped && (row.taskId
        ? row.guardVersion === 2 && row.operationId
        : isRepositoryGitGuardSelection(row))
        ? ["recover-git-guard"] : row.actions ?? [] });
    }
    return { locks: rows };
  }

  async inventory({ commandId = randomUUID(), desktopTimeoutMs = 3_000 } = {}) {
    const measure = (stage, operation) => this.trace?.measureBestEffort
      ? this.trace.measureBestEffort({ commandId, stage, transport: "native-local-window" }, operation)
      : operation();
    const [offline, live] = await Promise.all([
      measure("manual-lock-panel-files", () => this.list()),
      measure("manual-lock-panel-desktop", () => this.desktop("manual-lock-inventory", {},
        { runtimeRoot: this.root, timeoutMs: desktopTimeoutMs, commandId })).catch(() => null),
    ]);
    if (live) {
      const observed = new Set(live.locks.map(row => row.lockPath).filter(Boolean));
      return { locks: [...offline.locks.filter(row => !observed.has(row.lockPath)), ...live.locks], desktopStatus: "observed" };
    }
    const retained = await measure("manual-lock-panel-journal", () => this.#readTaskLocks()).catch(() => null);
    return { locks: [...offline.locks, ...(retained ?? [])], desktopStatus: "unknown",
      journalStatus: retained ? "observed" : "unknown" };
  }

  async #readTaskLocks() {
    if (!await physicalDirectory(this.dataDir)) return null;
    const databaseFile = path.join(this.dataDir, "journal.sqlite");
    const file = await optional(() => lstat(databaseFile));
    if (!file?.isFile() || file.isSymbolicLink()) return null;
    const catalog = new WorkspaceCatalogStore({ databaseFile, readOnly: true });
    let taskBoard;
    try {
      await catalog.load();
      taskBoard = new TaskBoardStore({ databaseFile, readOnly: true });
      const { locks } = manualLockInventory({ taskBoard, catalog });
      const stopped = await stoppedTaskOwner(this.dataDir).catch(() => false);
      return locks.map(row => ({ ...row, canCancel: false,
        actions: stopped && row.kind === "task-operation" && row.canCancel ? ["cancel-offline-task"] : [],
        observedFrom: "durable-journal" }));
    } finally { taskBoard?.close(); catalog.close(); }
  }

  async command({ requestId, action, original }) {
    if (!uuid.test(requestId ?? "")) throw new TypeError("An exact command id is required");
    if (action === "retire") return this.release({
      requestId, resourceId: original?.resourceId, selection: original?.selection,
    });
    if (action === "cancel-installer-wait") {
      if (!await physicalDirectory(this.dataDir)) throw new Error("Runtime data directory is unavailable");
      const request = { requestId, operationId: original?.operationId, revision: original?.revision };
      return externalRuntimeMaintenanceCheckpoint(this.maintenance, this.root, { action, ...request }, {
        control: this.desktop,
        write: () => cancelInstallerWaitingAdmission({ store: this.maintenance, dataDir: this.dataDir }, request),
      });
    }
    const options = { runtimeRoot: this.root, commandId: requestId };
    if (action === "cancel-task" && original?.taskId && original?.requestId && digest.test(original.argumentsHash ?? "")
        && Number.isSafeInteger(original.revision)) {
      return this.desktop("board-task-operation-cancel", {
        id: original.taskId, operationRequestId: original.requestId, argumentsHash: original.argumentsHash,
        expectedRevision: original.revision, requestId: original.cancellationRequestId ?? requestId,
      }, options);
    }
    if (action === "cancel-offline-task" && original?.taskId && original?.requestId
        && digest.test(original.argumentsHash ?? "") && Number.isSafeInteger(original.revision)) {
      if (!await physicalDirectory(this.dataDir)) throw new Error("Runtime data directory is unavailable");
      return cancelStoppedTaskOperation({ dataDir: this.dataDir, original, requestId });
    }
    if (action === "recover-git-guard") {
      if (!await physicalDirectory(this.dataDir)) throw new Error("Runtime data directory is unavailable");
      if (isRepositoryGitGuardSelection(original) && !await stoppedTaskOwner(this.dataDir).catch(() => false)) {
        const result = await this.desktop("recover-git-guard", { original }, options);
        if (result?.state === "git-guard-recovery-refused") throw new Error(result.error);
        return result;
      }
      return recoverStoppedGitGuard({ dataDir: this.dataDir, original });
    }
    if (action === "recheck-git-index" && path.isAbsolute(original?.repositoryRoot ?? "")) {
      if (!await physicalDirectory(this.dataDir)) throw new Error("Runtime data directory is unavailable");
      const taskGit = new TaskGitWorkspaceService({ dataDir: this.dataDir });
      return taskGit.recheckDevIndexBlock({
        operationId: requestId, projectRoot: original.repositoryRoot, selection: original.selection,
      });
    }
    if (action === "cancel-start" && original?.taskId && original?.requestId && Number.isSafeInteger(original.revision)) {
      return this.desktop("manual-cancel-prepared-start", {
        taskId: original.taskId, launchRequestId: original.requestId, expectedRevision: original.revision,
        cancellationRequestId: original.cancellationRequestId ?? requestId,
      }, options);
    }
    if (action === "cancel-dependency-wait" && original?.taskId && original?.blocker) {
      return this.desktop("manual-cancel-dependency-wait", {
        taskId: original.taskId, operationId: requestId, expectedRevision: original.revision,
        blocker: { taskId: original.blocker.taskId, resultCommit: original.blocker.resultCommit },
      }, options);
    }
    if (action === "cancel-input" && original?.id && original?.clientUserMessageId) {
      return this.desktop("deferred-input", {
        action: "cancel", id: original.id, clientUserMessageId: original.clientUserMessageId, manualLockRelease: true,
      }, options);
    }
    if (action === "cancel-run" && original?.id && original?.provider && original?.threadId) {
      return this.stopDesktop("cancel-run", {
        expectedRunId: original.id, expectedTurnId: original.turnId ?? null,
        streamId: original.streamId, provider: original.provider, threadId: original.threadId, projectRoot: original.projectRoot,
      }, options);
    }
    if (action === "cancel-context" && original?.reservationId && original?.threadId) {
      return this.stopDesktop("cancel-run", {
        expectedMaintenanceReservationId: original.reservationId,
        streamId: original.streamId, provider: original.provider, threadId: original.threadId, projectRoot: original.projectRoot,
      }, options);
    }
    throw new TypeError("Unsupported lock action or incomplete original");
  }

  async #receiptDirectory() {
    if (!await physicalDirectory(this.dataDir)) throw new Error("Runtime data directory is unavailable");
    const panel = path.join(this.dataDir, "local-window");
    if (await optional(() => lstat(panel)) && !await physicalDirectory(panel)) {
      throw new Error("Local lock action receipt directory changed");
    }
    return panel;
  }

  async #sendDesktopStop(action, params, options) {
    const panel = await this.#receiptDirectory();
    const id = options.commandId;
    const fingerprint = commandFingerprint({ action: "manual-lock-desktop-stop", params });
    const receipt = { id, fingerprint, action: "manual-lock-desktop-stop" };
    // The local caller can acknowledge Desktop only after the panel's own
    // receipt is durable. Serialize the read and handoff for this original ID.
    return withInterprocessLocks([path.join(panel, `stop-${id}`)], async lease => {
      const terminal = await this.receipts.readTerminal(receipt);
      if (terminal) return terminal.result;
      await lease.assertOwned();
      return this.desktop(action, params, {
        ...options,
        persistResult: async result => {
          await this.receipts.execute({
            ...receipt,
            effect: () => result,
            reconcile: () => ({ resolved: true, result }),
          });
          await lease.assertOwned();
        },
      });
    });
  }

  async release({ requestId, resourceId, selection }) {
    if (!uuid.test(requestId ?? "") || !digest.test(resourceId ?? "") || !digest.test(selection ?? "")) {
      throw new TypeError("An original command and exact lock selection are required");
    }
    await this.#receiptDirectory();
    const fingerprint = commandFingerprint({ action: "manual-lock-retire", resourceId, selection });
    const current = async () => (await this.#resources()).get(resourceId) ?? null;
    const missing = { disposition: "original-not-observed", lock: null };
    const historical = await this.receipts.execute({
      id: requestId, fingerprint, action: "manual-lock-retire",
      effect: async () => {
        const resource = await current();
        return resource ? this.retire(resource.target, selection) : missing;
      },
      reconcile: async () => {
        const resource = await current();
        const lock = resource ? await this.inspect(resource.target) : null;
        if (lock?.selection === selection || lock?.status === "unknown") {
          return { resolved: true, result: { disposition: "unknown", lock } };
        }
        return { resolved: true, result: { ...missing, lock } };
      },
    });
    const resource = await current();
    return { requestId, disposition: historical.disposition, lock: resource ? await this.inspect(resource.target) : null };
  }
}
