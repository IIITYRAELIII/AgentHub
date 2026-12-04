import { realpath } from "node:fs/promises";
import path from "node:path";

export class LocalWindowWaitRefusal extends Error {
  constructor(stage, code, message = "Состояние ходов или допуск к остановке не подтверждены. Остановка не выполнялась.") {
    super(message);
    this.diagnostic = { stage, code };
  }
}

export function assertWaitProcess(health, expected, stage) {
  const actual = health?.process;
  const message = "Исходный экземпляр Hub не подтверждён. Остановка не выполнялась.";
  if (!health?.live || !health.ready || health.degraded) throw new LocalWindowWaitRefusal(stage, "runtime-not-ready", message);
  if (!Number.isSafeInteger(actual?.pid) || actual.pid <= 0 || actual.pid !== expected.pid) {
    throw new LocalWindowWaitRefusal(stage, "runtime-pid", message);
  }
  if (actual.releaseId !== expected.releaseId) throw new LocalWindowWaitRefusal(stage, "runtime-release", message);
  if (!actual.instanceId || actual.instanceId !== expected.instanceId) {
    throw new LocalWindowWaitRefusal(stage, "runtime-instance", message);
  }
}

export function waitState(health, expected, id, stage) {
  assertWaitProcess(health, expected, stage);
  const state = health.installerCutover;
  if (state?.protocol !== 1) throw new LocalWindowWaitRefusal(stage, "health-protocol");
  if (state.waitAdmissionProtocol !== 2) throw new LocalWindowWaitRefusal(stage, "wait-protocol");
  if (state.operationId == null) throw new LocalWindowWaitRefusal(stage, "original-not-visible");
  if (state.operationId !== id) throw new LocalWindowWaitRefusal(stage, "different-original");
  if (state.mode !== "wait") throw new LocalWindowWaitRefusal(stage, "wait-mode");
  if (!Number.isSafeInteger(state.revision) || state.revision < 1) throw new LocalWindowWaitRefusal(stage, "revision");
  if (typeof state.admissionClosed !== "boolean") throw new LocalWindowWaitRefusal(stage, "admission-state");
  if (typeof state.pendingAdmission !== "boolean") throw new LocalWindowWaitRefusal(stage, "pending-admission");
  if (!Number.isSafeInteger(state.activeCount) || state.activeCount < 0) throw new LocalWindowWaitRefusal(stage, "active-count");
  if (!Number.isSafeInteger(state.unknownCount) || state.unknownCount < 0) throw new LocalWindowWaitRefusal(stage, "unknown-count");
  if (state.unknownCount) throw new LocalWindowWaitRefusal(stage, "unknown-turn-activity");
  return state;
}

export async function resolveBranchWaitDataDir(health, root, localDataDir) {
  const ownerDataDir = health.localBranchWaitDataDir;
  // Existing protocol-2 runtimes only support a panel with their own path.
  if (ownerDataDir === undefined) return localDataDir;
  if (typeof ownerDataDir !== "string" || !path.isAbsolute(ownerDataDir)) {
    throw new LocalWindowWaitRefusal("scope", "invalid-runtime-storage");
  }
  const lexical = path.resolve(ownerDataDir);
  const [ownerData, panelData, ownerRoot, panelRoot] = await Promise.all(
    [lexical, localDataDir, path.dirname(lexical), root].map(directory => realpath(directory)),
  ).catch(() => { throw new LocalWindowWaitRefusal("scope", "unreadable-runtime-storage"); });
  if (path.relative(ownerData, panelData) || path.relative(ownerRoot, panelRoot)) {
    throw new LocalWindowWaitRefusal("scope", "different-runtime-storage");
  }
  return lexical;
}
