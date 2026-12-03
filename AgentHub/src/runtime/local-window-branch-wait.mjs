import { setTimeout as delay } from "node:timers/promises";
import { installerScope } from "../application/installer-cutover.mjs";
import { MaintenanceOperationStore } from "../infrastructure/persistence/maintenance-operation-store.mjs";
import { callDesktopControl } from "../infrastructure/process/desktop-control.mjs";

function assertProcess(health, expected) {
  const actual = health?.process;
  if (!health?.live || !health.ready || health.degraded || actual?.pid !== expected.pid
      || actual.releaseId !== expected.releaseId || actual.instanceId !== expected.instanceId) {
    throw new Error("Исходный экземпляр Hub не подтверждён. Остановка не выполнялась.");
  }
}

function waitState(health, expected, id) {
  assertProcess(health, expected);
  const state = health.installerCutover;
  if (state?.protocol !== 1 || state.waitAdmissionProtocol !== 2 || state.operationId !== id
      || state.mode !== "wait" || !Number.isSafeInteger(state.revision)
      || typeof state.admissionClosed !== "boolean" || typeof state.pendingAdmission !== "boolean"
      || !Number.isSafeInteger(state.activeCount) || state.activeCount < 0 || state.unknownCount !== 0) {
    throw new Error("Состояние ходов или допуск к остановке не подтверждены. Остановка не выполнялась.");
  }
  return state;
}

export class LocalWindowBranchWait {
  constructor({ root, dataDir, control = callDesktopControl, sleep = delay }) {
    this.root = root;
    this.store = new MaintenanceOperationStore({ dataDir });
    this.scope = installerScope(dataDir);
    this.control = (action, params = {}) => control(action, params, { runtimeRoot: root, timeoutMs: 5_000 });
    this.sleep = sleep;
  }

  async claim({ id, release, commit, before, progress }) {
    const health = await this.control("runtime-health");
    const process = health?.process;
    if (!process?.instanceId || health.installerCutover?.waitAdmissionProtocol !== 2) {
      throw new Error("Установленный Hub не подтвердил режим ожидания ходов.");
    }
    assertProcess(health, { pid: before.pid, releaseId: before.release, instanceId: process.instanceId });
    const operation = await this.store.runMaintenanceMutation(() => this.store.create({
      ...this.scope, operationId: id, status: "running", phase: "installer-waiting",
      metadata: { autonomousInstaller: { runtimeRoot: this.root, mode: "wait", waitAdmissionProtocol: 2,
        releaseId: release, localWindowBranch: { commit, process, instanceToken: before.instanceToken } } },
    }), { requestId: id });
    if (operation.phase !== "installer-waiting" || operation.revision !== 1
        || operation.metadata.autonomousInstaller?.localWindowBranch?.instanceToken !== before.instanceToken) {
      throw new Error("Исходная команда ожидания изменилась.");
    }

    for (;;) {
      const state = waitState(await this.control("runtime-health"), process, id);
      await progress(state);
      if (!state.activeCount && !state.pendingAdmission) {
        const claimed = waitState(await this.control("installer-wait-cutover", { operationId: id, process }), process, id);
        if (claimed.admissionClosed && !claimed.activeCount && !claimed.pendingAdmission) return;
      }
      await this.sleep(1_000);
    }
  }

  async settle(id, retired) {
    const result = await this.store.runMaintenanceMutation(() => {
      const current = this.store.get(id);
      if (!current?.metadata?.autonomousInstaller?.localWindowBranch || current.status !== "running") return null;
      if (retired && current.phase !== "installer-stopping") throw new Error("Допуск к остановке изменился.");
      const changed = this.store.transition(id, retired
        ? { status: "succeeded", outcome: "succeeded", phase: "local-window-retired" }
        : { status: "failed", outcome: "wait-refused", phase: "installer-wait-refused" },
      { expectedRevision: current.revision });
      if (!changed.applied) throw new Error("Квитанция ожидания изменилась.");
      return changed.operation;
    }, { requestId: id });
    if (result && !retired) await this.control("installer-wait-wake", { operationId: id }).catch(() => {});
  }
}
