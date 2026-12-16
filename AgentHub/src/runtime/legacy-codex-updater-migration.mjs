import { execFile } from "node:child_process";
import { lstat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { trustedWindowsPowerShellPath } from "../infrastructure/process/system-boot-identity.mjs";

const execute = promisify(execFile);
const migration = String.raw`
$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask | Where-Object {
  $_.TaskPath -eq '\' -and $_.TaskName -eq 'AgentHub-Codex-VSCode-Update'
}
if (!$task -or @($task.Actions).Count -ne 1) { exit 0 }
$action = $task.Actions[0]
$script = [regex]::Match($action.Arguments, '^\s*//B\s+//Nologo\s+"([^"]+)"\s*$', 'IgnoreCase')
if ([IO.Path]::GetFileName($action.Execute) -ne 'wscript.exe' -or !$script.Success) { exit 0 }
if ([IO.Path]::GetFullPath($script.Groups[1].Value) -ne $env:AGENT_HUB_LEGACY_CODEX_SCRIPT) { exit 0 }
if ($task.Settings.Enabled) { $task | Disable-ScheduledTask | Out-Null }
$until = [DateTime]::UtcNow.AddSeconds(60)
do {
  $current = Get-ScheduledTask -TaskPath '\' -TaskName $task.TaskName
  if (!$current.Settings.Enabled -and $current.State -ne 'Running') { exit 0 }
  Start-Sleep -Milliseconds 500
} while ([DateTime]::UtcNow -lt $until)
throw 'The previous Agent Hub Codex updater is still running'
`;

export async function retireLegacyCodexUpdater(runtimeRoot, { run = execute, platform = process.platform, signal } = {}) {
  if (platform !== "win32") return;
  const receipt = path.join(runtimeRoot, "legacy-codex-updater-retired");
  const retired = await lstat(receipt).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  signal?.throwIfAborted();
  if (retired?.isFile()) return;
  await run(trustedWindowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", migration], {
    env: { ...process.env, AGENT_HUB_LEGACY_CODEX_SCRIPT: path.join(runtimeRoot, "tools", "agenthub-codex-vscode-update.vbs") },
    windowsHide: true, timeout: 75_000, maxBuffer: 64 * 1024, signal,
  });
  signal?.throwIfAborted();
  await writeFile(receipt, "", { flag: "wx", mode: 0o600 }).catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
}
