import path from "node:path";

import {
  CodexExecutableUpdateService, sameCodexExecutableIdentity,
} from "../infrastructure/process/codex-executable-update-service.mjs";
import { createDirectCodexPackageCheck } from "../infrastructure/process/codex-executable-download.mjs";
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
  const executableUpdates = new CodexExecutableUpdateService({
    stateFile: path.join(config.dataDir, "codex-executable-state.json"),
    requestedExecutable: config.codexExecutable,
    autoUpdateEnabled: config.codexExecutableAutoUpdate,
    versionPin: config.codexExecutableVersionPin,
    activeRuns: runtimeDependencies.activeRuns,
    checkDirectPackage: createDirectCodexPackageCheck(),
    executableArgs: config.codexExecutableArgs,
    rpcTimeoutMs,
    canRecoverUnavailableSelection: () => !runtime.running,
    runCanary: (candidate) => runCodexAppServerCompatibilityCanary(candidate, {
      dataDir: config.dataDir,
      executableArgs: config.codexExecutableArgs,
      model: config.codexModel,
      logger: runtimeDependencies.logger ?? console,
    }),
  });
  const runtime = new CodexAppServerLifecycle({
    resolveExecutable: () => executableUpdates.selectForStart(),
    verifyExecutableForLaunch: (command) => executableUpdates.verifySelectedForLaunch(command),
    onStartupSuccess: async () => {
      await executableUpdates.markStartupSuccess();
      warmCodexAdmissionWorker();
      observeAgentHubProviderInitialized();
    },
    onStartupFailure: (error) => executableUpdates.markStartupFailure(error),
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
    setStage: runtimeDependencies.setStage,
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

  async function start() {
    executableUpdates.startBackgroundChecks({
      canCheck: () => Boolean(agentHubRuntimeHealth.snapshot().startup?.completedAtMs)
        && !runtimeDependencies.isStopping(),
      onPrepared: async () => {
        const previous = executableUpdates.diagnostics().active;
        if (!await runtime.applyPreparedUpdate() || runtimeDependencies.isStopping()) return;
        const { active } = executableUpdates.diagnostics();
        if (active && !sameCodexExecutableIdentity(previous, active)) {
          const canRefresh = () => !runtimeDependencies.isStopping()
            && sameCodexExecutableIdentity(active, executableUpdates.diagnostics().active);
          void Promise.resolve().then(() => runtimeDependencies.refreshCodexModelsAfterUpdate?.(canRefresh))
            .catch(error => (runtimeDependencies.logger ?? console)
              .warn?.("Cannot refresh Codex models after an executable update:", error.message));
        }
      },
    });
    await runtime.start();
  }

  async function stop() {
    executableUpdates.stopBackgroundChecks();
    await runtime.stop();
    await executableUpdates.releaseUnboundSelection();
    await executableUpdates.waitForCustodyRelease();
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
    start,
    stop,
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
