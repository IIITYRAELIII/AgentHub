import { setTimeout as delay } from "node:timers/promises";
import { compareCodexVersions } from "../infrastructure/process/codex-executable.mjs";

export function createProviderExecutableUpdateComposition({
  isReady, isStopping, activeRuns, owners, canApplyRecommendations = () => true, now = Date.now, wait = delay,
}) {
  const providers = new Map(Object.entries(owners).filter(([, owner]) => owner)
    .map(([provider, owner]) => [provider, { owner, phase: "idle" }]));
  let lifetime = new AbortController();

  const canWork = signal => !signal.aborted && !isStopping();
  const canSwitch = (provider, signal) =>
    canWork(signal) && !activeRuns().some(run => run.provider === provider);

  async function install(state, release, { previous, isIdle, signal }) {
    async function waitUntilIdle() {
      while (!isIdle()) {
        signal.throwIfAborted();
        state.phase = "waiting";
        await wait(500, undefined, { signal, ref: false });
      }
      state.phase = "installing";
    }
    await waitUntilIdle();
    const prepared = await state.owner.prepare(release, { previous, signal });
    signal.throwIfAborted();
    for (;;) {
      if (isIdle() && await state.owner.apply(prepared, { isIdle, signal })) return;
      state.phase = "waiting";
      await wait(500, undefined, { signal, ref: false });
    }
  }

  async function status(provider) {
    const state = providers.get(provider);
    if (!state) return { supported: false };
    if ((await state.owner.supported?.()) === false) {
      const { activeVersion } = await state.owner.status();
      return { supported: false, ...(activeVersion && { activeVersion }) };
    }
    if (state.phase === "current" && now() >= state.until) state.phase = "idle";
    const { activeVersion, previousVersion } = await state.owner.status();
    return { supported: true, phase: state.phase, version: state.release?.version, activeVersion,
      previousVersion, remainingMs: state.phase === "current" ? Math.max(0, state.until - now()) : 0, error: state.error };
  }

  async function start(provider, operation, version) {
    const state = providers.get(provider);
    if (!state || (await state.owner.supported?.()) === false) throw new Error("Обновление этого CLI недоступно");
    if (!isReady() || isStopping() || lifetime.signal.aborted) throw new Error("Hub завершает работу или ещё запускается");
    if (state.job) return status(provider);
    const { owner } = state;
    if (operation === "check") {
      if (state.phase === "current" && now() < state.until) return status(provider);
    } else if (operation === "install") {
      if (!state.release || state.release.version !== version) throw new Error("Сначала проверь обновления");
    } else if (operation !== "previous") {
      throw new Error("Неизвестное действие обновления CLI");
    }

    const { signal } = lifetime;
    const isIdle = () => canSwitch(provider, signal);
    const release = state.release;
    state.error = undefined;
    state.phase = operation === "check" ? "checking" : "installing";
    state.job = Promise.resolve().then(async () => {
      if (operation === "check") {
        state.release = null;
        state.release = await owner.check({ signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
        signal.throwIfAborted();
        state.phase = state.release ? "available" : "current";
        state.until = now() + 15_000;
        return;
      }
      await install(state, release, { previous: operation === "previous", isIdle, signal });
      state.release = null;
      state.phase = "idle";
    }).catch(error => {
      if (signal.aborted) {
        state.release = null;
        state.phase = "idle";
        return;
      }
      state.error = String(error.message ?? error).slice(0, 300);
      state.phase = operation === "install" && state.release ? "available" : "idle";
    }).finally(() => { state.job = null; });
    return status(provider);
  }

  async function updateRecommended(provider, version, { missingOnly = false } = {}) {
    const state = providers.get(provider);
    if (!state?.owner.recommendedStatus) return "unsupported";
    const { owner } = state;
    const { signal } = lifetime;
    if (!canWork(signal)) return "retry";
    if (state.job) {
      // An admitted turn must never wait on an upgrade that is waiting for it
      // to leave provider admission. Wait only for the observation of whether
      // the job repairs a missing copy, then join that exact job if it does.
      const { job, repairsMissing } = state;
      return missingOnly && await repairsMissing ? job : "retry";
    }
    const was = state.phase;
    const classification = Promise.withResolvers();
    const job = Promise.resolve().then(async () => {
      if (!version) return "unconfigured";
      const current = await owner.recommendedStatus({ signal, missingOnly });
      const repairsMissing = current?.missing === true && Boolean(owner.recoverMissing);
      classification.resolve(repairsMissing);
      if (current?.supported === false) return "unsupported";
      if (missingOnly && !current?.missing) return "current";
      if (current?.activeVersion && compareCodexVersions(current.activeVersion, version) >= 0) return "current";
      if (!current?.missing && !current?.activeVersion) return "retry";
      if (!await owner.hasSavedLogin({ missing: current.missing, signal })) return "signed-out";
      if (!canWork(signal)) return "retry";
      state.phase = "installing";
      if (missingOnly && await owner.restoreLocal?.({ signal })) {
        state.phase = was;
        return "current";
      }
      const release = await owner.exactRelease(version, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
      signal.throwIfAborted();
      if (release?.version !== version) throw new Error("Exact recommended release unavailable");
      if (repairsMissing) {
        await owner.recoverMissing(release, { signal, missingOnly, isIdle: () => canSwitch(provider, signal) });
      } else {
        await install(state, release, {
          previous: false, isIdle: () => canApplyRecommendations() && canSwitch(provider, signal), signal,
        });
      }
      state.release = null;
      state.error = undefined;
      state.phase = "idle";
      return "installed";
    }).catch(error => {
      if (!signal.aborted) state.error = String(error.message ?? error).slice(0, 300);
      return "retry";
    }).finally(() => {
      classification.resolve(false);
      if (["installing", "waiting"].includes(state.phase)) state.phase = was;
      state.job = null;
      state.repairsMissing = null;
    });
    state.repairsMissing = classification.promise;
    state.job = job;
    return job;
  }

  return {
    status, start, updateRecommended,
    pause() { lifetime.abort(); },
    resume() {
      if (lifetime.signal.aborted) lifetime = new AbortController();
    },
  };
}
