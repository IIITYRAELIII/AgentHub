import { lstatSync } from "node:fs";
import path from "node:path";
import { captureProcess } from "../infrastructure/process/process-capture.mjs";
import { resolveClaudeInvocation as resolveInstalledClaudeInvocation } from "../providers/claude/claude-invocation.mjs";

function executableMissing(file) {
  if (!path.isAbsolute(file)) return false;
  const spellings = path.extname(file) ? [file] : [file, `${file}.com`, `${file}.exe`];
  return spellings.every(spelling => {
    try { lstatSync(spelling); return false; }
    catch (error) { return error.code === "ENOENT" || error.code === "ENOTDIR"; }
  });
}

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
    const installed = resolveInstalledClaude();
    const managed = claudeUpdates?.invocation();
    if (!managed || executableMissing(managed.command)) return installed;
    if (installed.source === "configured" && !executableMissing(installed.command)) return installed;
    return managed;
  }

  function resolveClaudeOwnerInvocation() {
    const installed = resolveInstalledClaude();
    const active = resolveClaudeInvocation();
    return active.source === "managed" ? { ...active, alternatives: [installed] } : active;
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
