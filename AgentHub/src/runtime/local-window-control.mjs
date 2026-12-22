import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { runtimeLayout, runtimeReleaseDirectory } from "../infrastructure/filesystem/runtime-layout.mjs";
import { readRuntimeManifest, readRuntimePointer } from "../infrastructure/filesystem/runtime-installation-custody.mjs";
import { RETIRED_RUNTIME_FORMAT, validReleaseBinding } from "../infrastructure/filesystem/runtime-release-retention-policy.mjs";
import { callDesktopControl } from "../infrastructure/process/desktop-control.mjs";
import { withInterprocessLocks } from "../infrastructure/process/interprocess-lock.mjs";
import { processIsAlive } from "../infrastructure/process/process-liveness.mjs";
import { writeTextAtomic } from "../infrastructure/persistence/state-store.mjs";
import { installPreparedRuntime } from "./runtime-manager.mjs";
import { listLocalBranches, prepareLocalBranch } from "./local-window-branches.mjs";
import { LocalWindowBranchWait } from "./local-window-branch-wait.mjs";
import { LocalWindowWaitRefusal } from "./local-window-branch-wait-observation.mjs";

const execute = promisify(execFile);
const idPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const settled = new Set(["ready", "stopped", "failed", "superseded", "interrupted"]);
export const isLocalBranchLaunch = action => action === "launch-branch" || action === "launch-branch-after-turns";
const readJson = async file => readFile(file, "utf8").then(JSON.parse, error => {
  if (error.code === "ENOENT") return null;
  throw error;
});

export async function observeLocalRuntime(runtimeRoot, { isAlive = processIsAlive, control = callDesktopControl } = {}) {
  const layout = runtimeLayout(runtimeRoot);
  const pointer = await readRuntimePointer(runtimeRoot);
  const instance = await readJson(path.join(layout.dataDir, "bot.lock"));
  const release = pointer.current;
  let commit = null;
  if (release) {
    const { manifest } = await readRuntimeManifest(runtimeReleaseDirectory(runtimeRoot, release)).catch(() => ({}));
    commit = manifest?.distributionSource?.commit ?? manifest?.publicationRevision ?? null;
  }
  if (instance && (!Number.isSafeInteger(instance.pid) || instance.pid <= 0)) return { state: "unknown", release, commit };
  if (!instance || !isAlive(instance.pid)) return { state: "stopped", release, commit };
  if (!idPattern.test(instance.instanceToken) || instance.releaseId !== release) return { state: "unknown", release, commit };
  const health = await control("runtime-health", {}, { runtimeRoot, timeoutMs: 750 }).catch(() => null);
  const ready = health?.ready === true && health?.live === true && health?.process?.pid === instance.pid
    && health?.process?.releaseId === release && instance.ready === true;
  const after = ready && await readJson(path.join(layout.dataDir, "bot.lock"));
  return { state: ready && after?.instanceToken === instance.instanceToken ? "ready" : "running",
    release, commit, pid: instance.pid, instanceToken: instance.instanceToken,
    launch: instance.localStartOperationId ?? null };
}

export class LocalWindowControl {
  constructor({ runtimeRoot, observe = observeLocalRuntime, branches = listLocalBranches,
    build = prepareLocalBranch, install = installPreparedRuntime, runHost, trace,
    isAlive = processIsAlive, readyTimeoutMs = 75_000, branchWait } = {}) {
    this.runtimeRoot = path.resolve(runtimeRoot);
    this.layout = runtimeLayout(this.runtimeRoot);
    this.directory = path.join(this.layout.dataDir, "local-window");
    this.branchWait = branchWait ?? new LocalWindowBranchWait(this.layout);
    this.observe = () => observe(this.runtimeRoot);
    this.branches = () => branches(this.runtimeRoot);
    this.build = (branch, id) => build(this.runtimeRoot, branch, id);
    this.install = (releaseId, previous) => {
      const requireStopped = async () => {
        const current = await this.observe();
        if (current.release !== previous || current.state !== "stopped") throw new Error("Исходная установка изменилась");
      };
      return install({ runtimeRoot: this.runtimeRoot, releaseId,
        beforeStableLauncherCommit: requireStopped, beforePointerCommit: requireStopped });
    };
    this.runHost = runHost ?? (async (...args) => execute(process.env.AGENT_HUB_LOCAL_WINDOW_HELPER,
      ["--local-window-worker", this.runtimeRoot, ...args], {
        cwd: this.runtimeRoot, windowsHide: true, timeout: 55_000, maxBuffer: 32 * 1024,
      }));
    this.isAlive = isAlive;
    this.trace = trace;
    this.readyTimeoutMs = readyTimeoutMs;
  }

  async status() {
    return { ...(await this.observe()), operation: await readJson(path.join(this.directory, "current.json")) };
  }

  readOriginal(id) {
    if (!idPattern.test(id ?? "")) throw new TypeError("Некорректный ID локальной команды");
    return readJson(path.join(this.directory, id + ".json"));
  }

  async hostPid(id) {
    return Number(await readFile(path.join(this.directory, id + ".launched"), "utf8")
      .catch(error => { if (error.code === "ENOENT") return "0"; throw error; }));
  }

  async confirmedLaunchRefusal(original) {
    for (const suffix of [".refused", ".launching"]) {
      const refusal = await readJson(path.join(this.directory, original.id + suffix)).catch(error => {
        if (error instanceof SyntaxError && suffix === ".launching") return null;
        throw error;
      });
      if (refusal?.original === original.id && refusal.release === original.release &&
          typeof refusal.error === "string") return refusal.error;
    }
    return null;
  }

  async ownsReady(current, original, host) {
    if (!host || current.release !== original.release || current.state !== "ready"
        || current.commit !== original.commit) return false;
    if (current.launch && current.launch !== original.id) return false;
    return this.runHost("--local-window-parent", String(current.pid), String(host), original.id, original.release)
      .then(() => true, () => false);
  }

  async reconcileOriginal(original, current, { replace = false, retry = false } = {}) {
    if (settled.has(original.phase)) return original;
    const { id, release } = original;
    const waitsForTurns = original.action === "launch-branch-after-turns";
    const resume = !waitsForTurns && (replace || retry) ? ["resume"] : [];
    const interrupted = () => ({ ...original, phase: "interrupted", error: "Previous launch was stopped before the next command." });
    if (await readJson(path.join(this.directory, id + ".launch-retire"))) {
      return this.runHost("--local-window-launch-retirement-status", id, release, ...resume)
        .then(interrupted, () => original);
    }
    if (original.action === "stop-now" || original.phase === "stopping" || original.retirementPending) {
      const retirementRelease = original.retirementRelease ?? release;
      const result = await this.runHost("--local-window-retirement-status", id, retirementRelease, ...resume)
        .then(() => "retired", error => error.code === 2 ? "canceled" : "unknown");
      if (waitsForTurns && result !== "unknown") await this.branchWait.settle(id, result === "retired");
      if (result === "retired") return { ...original, phase: original.action === "stop-now" ? "stopped" : "failed",
        error: original.action === "stop-now" ? null : "Hub stopped before a replacement was launched." };
      if (result === "canceled") return { ...original, phase: "failed", error: "Hub retirement was never admitted." };
      return original;
    }
    if (waitsForTurns && original.phase === "waiting") {
      await this.branchWait.settle(id, false);
      return { ...original, phase: "failed", error: "Ожидание ходов прервано до остановки Hub." };
    }
    const host = await this.hostPid(id);
    if (await this.ownsReady(current, original, host)) return { ...original, phase: "ready", error: null };
    if (!host && !await this.confirmedLaunchRefusal(original)) {
      await this.runHost("--local-window-cancel-unstarted", id, release).catch(() => {});
    }
    const refusal = await this.confirmedLaunchRefusal(original);
    if (refusal) return { ...original, phase: "failed", error: refusal };
    if (host && !this.isAlive(host) && current.state === "stopped") {
      return { ...original, phase: "failed", error: "Выбранная сборка завершилась до Ready" };
    }
    if (host && current.state === "ready" && current.launch !== id &&
        await this.runHost("--local-window-superseded", id, release, String(current.pid), current.instanceToken)
          .then(() => true, () => false)) {
      return { ...original, phase: "superseded", error: "A different Hub instance reached Ready after this launch." };
    }
    if (replace && host && current.pid && current.release === release && current.commit === original.commit
        && (!current.launch || current.launch === id)) {
      return this.runHost("--local-window-retire-launch", id, release, String(current.pid), current.instanceToken)
        .then(interrupted, () => original);
    }
    return original;
  }

  async request({ action, id, branch = null }, onProgress = () => {}) {
    if (action === "status") return this.status();
    if (action === "branches") return { branches: await this.branches() };
    const reconcile = action === "reconcile";
    if (!(isLocalBranchLaunch(action) || ["restart-now", "stop-now", "reconcile"].includes(action)) || !idPattern.test(id ?? "")) {
      throw new Error("Некорректная локальная команда");
    }
    const key = createHash("sha256").update(JSON.stringify([action, branch])).digest("hex");
    const receipt = path.join(this.directory, id + ".json");
    await mkdir(this.directory, { recursive: true });
    return withInterprocessLocks([path.join(this.directory, "dispatch")], async () => {
      const latest = path.join(this.directory, "current.json");
      const reconcileAndSave = async (item, current, options) => {
        const outcome = await this.reconcileOriginal(item, current, options);
        if (outcome !== item) {
          await writeTextAtomic(path.join(this.directory, item.id + ".json"), JSON.stringify(outcome));
          if ((await readJson(latest))?.id === item.id) await writeTextAtomic(latest, JSON.stringify(outcome));
        }
        return outcome;
      };
      let original = await this.readOriginal(id);
      if (original) {
        if (!reconcile && original.key !== key) throw new Error("Изменились параметры исходной команды");
        const current = await this.observe();
        const outcome = await reconcileAndSave(original, current, { retry: !reconcile });
        return { ...(outcome === original ? current : await this.observe()), operation: outcome };
      }
      if (reconcile) throw new Error("Исходная команда не найдена");
      let before = await this.observe();
      if (!before.release || before.state === "unknown") throw new Error("Точный экземпляр Hub не подтверждён");
      const pending = await readJson(latest);
      if (pending && !settled.has(pending.phase)) {
        if (!settled.has((await reconcileAndSave(pending, before, { replace: true })).phase)) {
          throw new Error("Уточни исход предыдущей команды");
        }
        before = await this.observe();
        if (!before.release || before.state === "unknown") throw new Error("Точный экземпляр Hub не подтверждён");
      }
      original = { id, key, action, phase: "checking", release: before.release, commit: before.commit, error: null };
      const started = performance.now();
      const update = async (phase, fields = {}) => {
        original = { ...original, ...fields, phase };
        await writeTextAtomic(receipt, JSON.stringify(original));
        await writeTextAtomic(path.join(this.directory, "current.json"), JSON.stringify(original));
        this.trace?.recordBestEffort({ commandId: id, transport: "native-local-window",
          stage: "local-window-" + phase, outcome: phase === "failed" ? "failed" : phase === "unknown" ? "unknown" : "succeeded",
          monotonicDurationMs: performance.now() - started, metadata: fields.waitRefusal });
        onProgress({ operation: original });
      };
      let possibleLaunch = false;
      const waitsForTurns = action === "launch-branch-after-turns";
      let waiting = false;
      let retirementInvoked = false;
      try {
        await update("checking");
        if (isLocalBranchLaunch(action)) {
          await update("building", { commit: branch?.commit ?? null });
          const { releaseId, commit, sourceCleanupWarning } = await this.build(branch, id);
          await update("prepared", { release: releaseId, commit,
            ...(sourceCleanupWarning ? { sourceCleanupWarning } : {}) });
        }
        let fresh = await this.observe();
        if (fresh.release !== before.release || fresh.instanceToken !== before.instanceToken
            || (waitsForTurns && fresh.state !== "ready" && fresh.state !== "stopped")) {
          throw new Error("Во время подготовки изменился исходный экземпляр Hub");
        }
        if (waitsForTurns && fresh.state === "ready") {
          await update("waiting");
          waiting = true;
          await this.branchWait.claim({ id, release: original.release, commit: original.commit, before: fresh,
            progress: ({ activeCount }) => activeCount === original.activeCount
              ? undefined : update("waiting", { activeCount }) });
          fresh = await this.observe();
          if (fresh.state !== "ready" || fresh.release !== before.release || fresh.pid !== before.pid
              || fresh.instanceToken !== before.instanceToken) {
            throw new LocalWindowWaitRefusal("before-retirement", "runtime-changed",
              "Исходный экземпляр Hub изменился после ожидания ходов");
          }
        }
        if (fresh.pid || action === "stop-now" || waitsForTurns) {
          await update("stopping", { retirementRelease: fresh.release });
          retirementInvoked = true;
          await this.runHost("--local-window-retire", id, fresh.release, String(fresh.pid ?? 0), fresh.instanceToken ?? "");
          if (waiting) await this.branchWait.settle(id, true);
        }
        if (action === "stop-now") {
          await update("stopped");
          return { ...await this.observe(), operation: original };
        }
        if (original.release !== before.release) {
          await update("installing");
          await this.install(original.release, before.release);
        }
        let installedBinding;
        if (isLocalBranchLaunch(action)) {
          // Retain the installer's exact observation on this original before
          // native launch. Ready reconciliation then carries the same binding.
          const pointer = await readRuntimePointer(this.runtimeRoot).catch(() => null);
          const binding = pointer?.runtimeRetention?.current;
          if (pointer?.current === original.release && pointer.runtimeRetention?.version === RETIRED_RUNTIME_FORMAT
              && binding?.releaseId === original.release && validReleaseBinding(binding)) installedBinding = binding;
        }
        await update("starting", installedBinding ? { installedBinding } : {});
        possibleLaunch = true;
        await this.runHost("--local-window-launch", id, original.release);
        const host = await this.hostPid(id);
        const limit = performance.now() + this.readyTimeoutMs;
        while (performance.now() < limit) {
          const current = await this.observe();
          if (await this.ownsReady(current, original, host)) {
            await update("ready");
            return { ...current, operation: original };
          }
          if (host && !this.isAlive(host) && current.state === "stopped") {
            possibleLaunch = false;
            throw new Error("Выбранная сборка завершилась до Ready. Подробности в журнале запуска.");
          }
          await delay(300);
        }
        throw new Error("Готовность запущенной сборки ещё не подтверждена");
      } catch (error) {
        const refusal = possibleLaunch && await this.confirmedLaunchRefusal(original);
        const retirementPending = original.phase === "stopping"
          && ((waiting && retirementInvoked) || await readJson(path.join(this.directory, id + ".retire")).catch(() => true));
        if (waiting && retirementPending) {
          // A lost native reply may precede the retirement intent. Query the
          // same original without resuming retirement or launching a second Hub.
          const outcome = await this.reconcileOriginal(original).catch(() => original);
          if (settled.has(outcome.phase)) {
            await update(outcome.phase, { error: outcome.error });
            return { ...await this.observe().catch(() => ({ state: "unknown" })), operation: original };
          }
        }
        const waitRefusal = error instanceof LocalWindowWaitRefusal ? error.diagnostic : undefined;
        if (waiting && !retirementPending) await this.branchWait.settle(id, false, waitRefusal);
        await update((possibleLaunch && !refusal) || retirementPending ? "unknown" : "failed",
          { error: refusal || error.message, ...(waitRefusal ? { waitRefusal } : {}),
            ...(retirementPending ? { retirementPending: true } : {}) });
        return { ...await this.observe().catch(() => ({ state: "unknown" })), operation: original };
      }
    });
  }
}
