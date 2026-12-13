import { captureProcess } from "../infrastructure/process/process-capture.mjs";
import { resolveClaudeInvocation as resolveInstalledClaudeInvocation } from "../providers/claude/claude-invocation.mjs";

export function createProviderProcessComposition({
  config,
  getProjectRoot,
  stopProcessTree,
  claudeUpdates,
}) {
  function resolveInstalledClaude() {
    return resolveInstalledClaudeInvocation({
      requested: config.claudeExecutable || "claude",
      prefixArgs: config.claudeExecutableArgs,
    });
  }

  function resolveClaudeInvocation() {
    return claudeUpdates?.invocation() ?? resolveInstalledClaude();
  }

  function resolveClaudeOwnerInvocation() {
    const installed = resolveInstalledClaude();
    const managed = claudeUpdates?.invocation();
    return managed ? { ...managed, alternatives: [installed] } : installed;
  }

  function spawnCapture(command, args, options = {}) {
    return captureProcess(command, args, {
      cwd: getProjectRoot(),
      stopProcess: (worker) => stopProcessTree(worker.pid),
      ...options,
    });
  }

  return {
    resolveClaudeInvocation,
    resolveClaudeOwnerInvocation,
    spawnCapture,
  };
}
