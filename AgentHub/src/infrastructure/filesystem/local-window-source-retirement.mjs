import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { trustedWindowsPowerShellPath } from "../process/system-boot-identity.mjs";

const execute = promisify(execFile);
const source = fileURLToPath(new URL("../../../assets/local-window/local-window-source-retirement.cs", import.meta.url));
const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
  Add-Type -Path $env:AGENT_HUB_LOCAL_WINDOW_RETIRE_SOURCE
  $b = ConvertFrom-Json $env:AGENT_HUB_LOCAL_WINDOW_RETIRE_BINDING
  $guard = [LocalWindowSourceRetirement]::new($b.path, $b.repository, $b.dev, $b.ino, $b.birthtimeNs)
  if ($b.gitAdmin) {
    if (Test-Path -LiteralPath (Join-Path $b.gitAdmin 'locked')) { throw 'Build worktree is locked' }
    $registered = [IO.File]::ReadAllText((Join-Path $b.gitAdmin 'gitdir')).Trim()
    if (-not [IO.Path]::IsPathRooted($registered)) { $registered = Join-Path $b.gitAdmin $registered }
    if ([IO.Path]::GetFullPath($registered) -ine (Join-Path $b.path '.git')) {
      throw 'Build worktree no longer matches its Git registration'
    }
    try {
      $guard.StageForGit()
      $gitPath = $b.path.Replace('\\', '/')
      & git -C $b.repository --no-replace-objects worktree remove --force -- $gitPath
      if ($LASTEXITCODE -ne 0) { throw 'Could not remove Local Window worktree registration' }
    } catch {
      $refusal = $_
      try { $guard.RestoreAfterGitRefusal() }
      catch { throw "$($refusal.Exception.Message). Checkout restore failed: $($_.Exception.GetBaseException().Message)" }
      throw $refusal
    }
  }
  $guard.Retire()
  'retired'
} catch {
  if ($guard -and $guard.StagedPath) {
    [Console]::Error.WriteLine("Local Window checkout retained at: $($guard.StagedPath)")
  }
  [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
  exit 1
} finally {
  if ($guard) { $guard.Dispose() }
}
`;

export async function retireLocalWindowSource(path, identity, { repository, gitAdmin, env }) {
  if (process.platform !== "win32") throw new Error("Handle-bound Local Window cleanup requires Windows");
  const binding = { path, repository: gitAdmin ? repository : "", gitAdmin,
    dev: String(identity.dev), ino: String(identity.ino), birthtimeNs: String(identity.birthtimeNs) };
  const { stdout } = await execute(trustedWindowsPowerShellPath(process.env),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
        AGENT_HUB_LOCAL_WINDOW_RETIRE_SOURCE: source,
        AGENT_HUB_LOCAL_WINDOW_RETIRE_BINDING: JSON.stringify(binding) },
      encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024,
      // Join the native owner. Killing it could interrupt an admitted disposal.
    });
  if (stdout.trim() !== "retired") throw new Error("Local Window source cleanup returned no result");
}
