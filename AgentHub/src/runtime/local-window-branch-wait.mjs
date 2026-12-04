import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { installerScope } from "../application/installer-cutover.mjs";
import { externalRuntimeMaintenanceCheckpoint } from "../infrastructure/persistence/runtime-maintenance-checkpoint.mjs";
import { MaintenanceOperationStore } from "../infrastructure/persistence/maintenance-operation-store.mjs";
import { callDesktopControl } from "../infrastructure/process/desktop-control.mjs";
import { assertWaitProcess, LocalWindowWaitRefusal, resolveBranchWaitDataDir, waitState } from "./local-window-branch-wait-observation.mjs";

export class LocalWindowBranchWait {
  constructor({ root, dataDir, control = callDesktopControl, sleep = delay }) {
    this.root = root;
    this.dataDir = dataDir;
    this.store = new MaintenanceOperationStore({ dataDir });
    this.control = (action, params = {}) => control(action, params, { runtimeRoot: root, timeoutMs: 5_000 });
    this.sleep = sleep;
  }

  async read(stage, action, params) {
    try { return await this.control(action, params); }
    catch { throw new LocalWindowWaitRefusal(stage, "desktop-call-failed"); }
  }

  async claim({ id, release, commit, before, progress }) {
    const health = await this.read("initial", "runtime-health", { includeInstallerWaitScope: true });
    const process = health?.process;
    assertWaitProcess(health, { pid: before.pid, releaseId: before.release, instanceId: process?.instanceId }, "initial");
    if (health.installerCutover?.protocol !== 1 || health.installerCutover.waitAdmissionProtocol !== 2) {
      throw new LocalWindowWaitRefusal("initial", "wait-protocol", "Установленный Hub не подтвердил режим ожидания ходов.");
    }
    const dataDir = await resolveBranchWaitDataDir(health, this.root, this.dataDir);
    const record = {
      ...installerScope(dataDir), operationId: id, status: "running", phase: "installer-waiting",
      metadata: { autonomousInstaller: { runtimeRoot: path.dirname(dataDir), mode: "wait", waitAdmissionProtocol: 2,
        releaseId: release, localWindowBranch: { commit, process, instanceToken: before.instanceToken } } },
    };
    const operation = await externalRuntimeMaintenanceCheckpoint(this.store, this.root,
      { action: "create", operationId: id, record }, { control: this.control })
      .catch(() => { throw new LocalWindowWaitRefusal("reservation", "original-write-failed"); });
    const binding = operation.metadata.autonomousInstaller;
    const selected = binding?.localWindowBranch;
    if (operation.phase !== "installer-waiting" || operation.revision !== 1 || binding?.releaseId !== release
        || !selected || selected.commit !== commit || selected.instanceToken !== before.instanceToken
        || selected.process?.pid !== process.pid || selected.process.instanceId !== process.instanceId
        || selected.process.releaseId !== process.releaseId) {
      throw new LocalWindowWaitRefusal("reservation", "original-changed", "Исходная команда ожидания изменилась.");
    }

    for (;;) {
      const state = waitState(await this.read("drain", "runtime-health"), process, id, "drain");
      await progress(state);
      if (!state.activeCount && !state.pendingAdmission) {
        const claimed = waitState(await this.read("cutover", "installer-wait-cutover", { operationId: id, process }),
          process, id, "cutover");
        if (claimed.admissionClosed && !claimed.activeCount && !claimed.pendingAdmission) return;
      }
      await this.sleep(1_000);
    }
  }

  async settle(id, retired, diagnostic) {
    const current = this.store.get(id);
    if (!current?.metadata?.autonomousInstaller?.localWindowBranch || current.status !== "running") return null;
    if (retired && current.phase !== "installer-stopping") throw new Error("Допуск к остановке изменился.");
    const changes = retired
      ? { status: "succeeded", outcome: "succeeded", phase: "local-window-retired" }
      : { status: "failed", outcome: "wait-refused", phase: "installer-wait-refused",
        ...(diagnostic ? { metadata: { autonomousWaitError: diagnostic } } : {}) };
    const result = await externalRuntimeMaintenanceCheckpoint(this.store, this.root, {
      action: "transition", operationId: id, changes, revision: current.revision,
    }, { control: this.control });
    if (!result.applied) throw new Error("Квитанция ожидания изменилась.");
    if (!retired) await this.control("installer-wait-wake", { operationId: id }).catch(() => {});
  }
}
