const checkDelayMs = 60_000;

export function createProviderExecutableUpdateComposition({
  timers, isReady, isStopping, activeRuns, claudeUpdates, installedClaudeVersion, openCodeProvider,
}) {
  const checks = new Map([
    ...(claudeUpdates ? [["claude", options => claudeUpdates.tick({
      ...options, installedVersion: installedClaudeVersion(),
    })]] : []),
    ...(openCodeProvider ? [["opencode", options => openCodeProvider.checkExecutableUpdate(options)]] : []),
  ]);
  let lifecycle;
  const running = new Set();

  function schedule(provider, owner) {
    timers.scheduleInGroup("provider-executable-updates", provider, async () => {
      if (lifecycle !== owner) return;
      if (!running.has(provider) && isReady() && !isStopping()) {
        running.add(provider);
        const { signal } = owner;
        const isIdle = () => !signal.aborted && !isStopping()
          && !activeRuns().some(run => run.provider === provider);
        try {
          await checks.get(provider)({ signal, isIdle });
        } catch {
          if (!signal.aborted) console.warn("Provider executable update check failed:", provider);
        } finally {
          running.delete(provider);
        }
      }
      if (lifecycle === owner) schedule(provider, owner);
    }, checkDelayMs, { unref: true });
  }

  return {
    resume() {
      if (lifecycle) return;
      lifecycle = new AbortController();
      for (const provider of checks.keys()) schedule(provider, lifecycle);
    },
    pause() {
      lifecycle?.abort();
      lifecycle = null;
      timers.clearGroup("provider-executable-updates");
    },
  };
}
