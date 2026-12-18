import { setTimeout as delay } from "node:timers/promises";

export function createProviderExecutableUpdateComposition({
  isReady, isStopping, activeRuns, owners, now = Date.now, wait = delay,
}) {
  const providers = new Map(Object.entries(owners).filter(([, owner]) => owner)
    .map(([provider, owner]) => [provider, { owner, phase: "idle" }]));
  let lifetime = new AbortController();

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
    const isIdle = () => !signal.aborted && !isStopping() && !activeRuns().some(run => run.provider === provider);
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
      while (!isIdle()) {
        signal.throwIfAborted();
        state.phase = "waiting";
        await wait(500, undefined, { signal, ref: false });
      }
      state.phase = "installing";
      const prepared = await owner.prepare(release, { previous: operation === "previous", signal });
      signal.throwIfAborted();
      for (;;) {
        if (isIdle() && await owner.apply(prepared, { isIdle, signal })) break;
        signal.throwIfAborted();
        state.phase = "waiting";
        await wait(500, undefined, { signal, ref: false });
      }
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

  return {
    status, start,
    pause() { lifetime.abort(); },
    resume() {
      if (lifetime.signal.aborted) lifetime = new AbortController();
    },
  };
}
