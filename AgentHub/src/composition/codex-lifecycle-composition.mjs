import path from "node:path";

import {
  CodexExecutableUpdateService, sameCodexExecutableIdentity,
} from "../infrastructure/process/codex-executable-update-service.mjs";
import { provisionDirectCodexPackage, readDirectCodexRelease,
  readExactCodexRelease } from "../infrastructure/process/codex-executable-download.mjs";
import { codexStandaloneRoot } from "../infrastructure/process/codex-executable.mjs";
import { hasSavedCodexLogin } from "../infrastructure/process/provider-saved-login.mjs";
import { recommendedProviderCli } from "../runtime/recommended-provider-cli-versions.mjs";
import { providerAccountDisplay } from "../domain/provider-account-display.mjs";
import { unavailableLocalMcpOverrides } from "../infrastructure/process/local-mcp-preflight.mjs";
import { CodexAppServerLifecycle } from "../providers/codex/codex-app-server-lifecycle.mjs";
import { CodexLifecycleController } from "../providers/codex/codex-lifecycle-controller.mjs";
import { codexExactTurnCallerDiagnostics, codexExactTurnReadDiagnostics } from "../providers/codex/codex-turn-usage.mjs";
import {
  codexRolloutActivityScanDiagnostics,
  codexRolloutReadDiagnostics,
  warmCodexAdmissionWorker,
} from "../providers/codex/codex-rollout-activity-worker-client.mjs";
import { agentHubRuntimeHealth } from "../application/runtime-health.mjs";
import { runCodexAppServerCompatibilityCanary } from "./codex-app-server-canary.mjs";
import { observeAgentHubProviderInitialized, observeAgentHubProviderInitializing,
  observeAgentHubProviderInitializationFailure } from "../application/agent-hub-startup-coordinator.mjs";

export function createCodexLifecycleComposition({
  config,
  hubMcpServer,
  rpcTimeoutMs,
  runtimeDependencies,
  controllerDependencies,
}) {
  const root = codexStandaloneRoot(process.env);
  const managedSupported = Boolean(root && process.platform === "win32" && process.arch === "x64");
  const recoveryLifetime = new AbortController();
  let missingInstall;
  const provision = (release, signal) => provisionDirectCodexPackage({ root, release, signal });
  async function installMissing() {
    const version = recommendedProviderCli.codex;
    if (!version || runtimeDependencies.isStopping() || !await hasSavedCodexLogin()) return null;
    missingInstall ??= (async () => {
      const { signal } = recoveryLifetime;
      const release = await readExactCodexRelease(version, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
      await provisionDirectCodexPackage({ root, release, signal, repair: true });
      signal.throwIfAborted();
      return version;
    })().finally(() => { missingInstall = null; });
    return missingInstall;
  }
  const executableUpdates = new CodexExecutableUpdateService({
    stateFile: path.join(config.dataDir, "codex-executable-state.json"),
    requestedExecutable: config.codexExecutable,
    manualUpdates: true,
    versionPin: config.codexExecutableVersionPin,
    activeRuns: runtimeDependencies.activeRuns,
    getLaunchDirectory: runtimeDependencies.getActiveProjectRoot,
    executableArgs: config.codexExecutableArgs,
    rpcTimeoutMs,
    installMissing: managedSupported ? installMissing : null,
    canRecoverUnavailableSelection: () => !runtime.running,
    runCanary: (candidate) => runCodexAppServerCompatibilityCanary(candidate, {
      dataDir: config.dataDir,
      executableArgs: config.codexExecutableArgs,
      model: config.codexModel,
      logger: runtimeDependencies.logger ?? console,
    }),
  });
  let switching = null;
  const runtime = new CodexAppServerLifecycle({
    resolveExecutable: candidate => executableUpdates.selectForStart(candidate),
    verifyExecutableForLaunch: (command) => executableUpdates.verifySelectedForLaunch(command),
    onStartupSuccess: async ({ checkCommit } = {}) => {
      const { selected } = executableUpdates.diagnostics();
      await executableUpdates.markStartupSuccess(
        sameCodexExecutableIdentity(selected, switching?.candidate) ? switching.current : null, { checkCommit });
      if (runtimeDependencies.isStopping()) return;
      warmCodexAdmissionWorker();
      observeAgentHubProviderInitialized();
    },
    onStartupFailure: error => {
      const { selected } = executableUpdates.diagnostics();
      return executableUpdates.markStartupFailure(error,
        sameCodexExecutableIdentity(selected, switching?.candidate) ? switching.current : null);
    },
    bindSpawnedProcess: child => executableUpdates.bindSpawnedProcess(child),
    onInitializationPending: observeAgentHubProviderInitializing,
    onInitializationFailure: observeAgentHubProviderInitializationFailure,
    unavailableMcpOverrides: async () => {
      const existing = await unavailableLocalMcpOverrides();
      return { ...existing, args: [...existing.args, ...hubMcpServer.codexArgs()] };
    },
    executableArgs: config.codexExecutableArgs,
    projectRoot: runtimeDependencies.getActiveProjectRoot,
    stopProcessTree: runtimeDependencies.stopProcessTree,
    onMessage: runtimeDependencies.handleMessage,
    rpcTimeoutMs,
    isStopping: runtimeDependencies.isStopping,
    providerSelected: runtimeDependencies.providerSelected,
    activeRuns: runtimeDependencies.activeRuns,
    onConnectionChange: runtimeDependencies.onConnectionChange,
    startTyping: runtimeDependencies.startTyping,
    attachSelectedThread: runtimeDependencies.attachSelectedThread,
    scheduleRetry: (operation, delayMs) => setTimeout(() => void operation(), delayMs),
    logger: runtimeDependencies.logger ?? console,
  });
  const transport = runtime.transport;
  agentHubRuntimeHealth.setDiagnosticSource("codexAppServer", () => ({
    ...transport.diagnostics(),
    startupTimings: runtime.startupTimings(),
    hubOwnedProcessTrees: transport.running ? 1 : 0,
  }));
  agentHubRuntimeHealth.setDiagnosticSource("codexExecutableUpdate", () => executableUpdates.diagnostics());
  agentHubRuntimeHealth.setDiagnosticSource("codexRolloutPlainReads", codexRolloutReadDiagnostics);
  agentHubRuntimeHealth.setDiagnosticSource("codexExactTurnReads", codexExactTurnReadDiagnostics);
  agentHubRuntimeHealth.setDiagnosticSource("codexExactTurnCallers", codexExactTurnCallerDiagnostics);
  agentHubRuntimeHealth.setDiagnosticSource("codexRolloutActivityScans", codexRolloutActivityScanDiagnostics);

  const supportsManualUpdates = () => managedSupported && executableUpdates.supportsManualUpdates;
  const executableUpdate = {
    supported: supportsManualUpdates,
    status: () => executableUpdates.manualStatus(),
    recommendedStatus: () => supportsManualUpdates() ? executableUpdates.recommendedStatus() : { supported: false },
    async hasSavedLogin({ missing }) {
      if (!missing && runtime.running) {
        const status = await runtime.request("account/read", { refreshToken: false }, { timeoutMs: 5_000 })
          .then(value => providerAccountDisplay("codex", value).state, () => "unknown");
        if (status !== "unknown") return status === "signed-in";
      }
      return hasSavedCodexLogin();
    },
    exactRelease: readExactCodexRelease,
    async check({ signal }) {
      const { activeVersion, needsReplacement } = await executableUpdates.manualStatus();
      return readDirectCodexRelease({ minimumVersion: needsReplacement ? undefined : activeVersion, signal });
    },
    prepare: (release, { previous, signal }) => executableUpdates.prepareManualCandidate({
      release, previous, signal, provision: exact => provision(exact, signal),
    }),
    async apply(selection, { isIdle, signal }) {
      if (!isIdle()) return false;
      let attempted = false;
      switching = selection;
      try {
        const result = await runtime.applyPreparedUpdate({ candidate: selection.candidate, signal,
          onAttempt: () => { attempted = true; } });
        if (!attempted) return false;
        const { active } = executableUpdates.diagnostics();
        if (!result || !sameCodexExecutableIdentity(active, selection.candidate)) {
          throw new Error("Codex оставлен на рабочей версии");
        }
        const canRefresh = () => !runtimeDependencies.isStopping()
          && sameCodexExecutableIdentity(active, executableUpdates.diagnostics().active);
        if (canRefresh()) void Promise.resolve().then(() => runtimeDependencies.refreshCodexModelsAfterUpdate?.(canRefresh))
          .catch(error => (runtimeDependencies.logger ?? console)
            .warn?.("Cannot refresh Codex models after an executable update:", error.message));
        return true;
      } finally { switching = null; }
    },
  };

  async function start() {
    if (runtimeDependencies.isStopping()) throw new Error("Hub is stopping");
    await runtime.start();
  }

  async function stop(options) {
    const measure = options?.measure ?? ((_stage, action) => action());
    await runtime.stop(options);
    await measure("codex-custody-unbound-release", () => executableUpdates.releaseUnboundSelection());
    await measure("codex-custody-join", () => executableUpdates.waitForCustodyRelease());
  }

  async function restartAfterCrash() {
    return runtime.restartAfterCrash();
  }

  function sendRpc(method, params = {}, options = {}) {
    return runtime.request(method, params, {
      ...options,
      timeoutMs: options.timeoutMs ?? rpcTimeoutMs,
    });
  }

  function invalidateThreadRead(threadId) {
    transport.invalidateThreadRead(threadId);
  }

  function readThread(threadId, options = {}) {
    return runtime.readThread(threadId, options);
  }

  function sendNotification(method, params = {}) {
    transport.notify(method, params);
  }

  function respondRpc(id, result, options = {}) {
    return transport.respond(id, result, options);
  }

  function transportGeneration() {
    return transport.generation;
  }

  async function initialize(options = {}) {
    return runtime.initialize(options);
  }

  const controller = new CodexLifecycleController({
    ...controllerDependencies,
    config,
    ensureCodexTransport: async () => {
      if (!transport.running) {
        await start();
        await initialize({ attachSelectedThread: false });
      }
    },
    readCodexThread: readThread,
  });

  return {
    runtime,
    transport,
    controller,
    executableUpdates,
    operateExecutableUpdate: (method, ...args) => executableUpdate[method](...args),
    start,
    async stop(...args) {
      if (runtimeDependencies.isStopping()) recoveryLifetime.abort();
      await stop(...args);
      await missingInstall?.catch(() => {});
    },
    restartAfterCrash,
    sendRpc,
    invalidateThreadRead,
    readThread,
    sendNotification,
    respondRpc,
    transportGeneration,
    initialize,
  };
}
