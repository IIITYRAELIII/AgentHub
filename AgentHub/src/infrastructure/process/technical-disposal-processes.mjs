import { spawn } from "node:child_process";
import path from "node:path";
import { trustedWindowsPowerShellPath } from "./system-boot-identity.mjs";

// Addressed live-consumer observation, complementary to canonical process-tree
// guards and native non-share-delete handles. A failed census is a refusal.
export async function assertTechnicalGroupProcessQuiescent(root) {
  if (process.platform !== "win32" || !path.isAbsolute(root)) throw Error("Technical disposal process census unavailable");
  const script = "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);"
    + "$root=$env:AGENT_HUB_DISPOSAL_ROOT.ToLowerInvariant().Replace('/','\\');"
    + "$found=@(Get-CimInstance Win32_Process | Where-Object {"
    + "($_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().Replace('/','\\').StartsWith($root+'\\')) -or "
    + "($_.CommandLine -and $_.CommandLine.ToLowerInvariant().Replace('/','\\').Contains($root))"
    + "} | Select-Object ProcessId,CreationDate);[Console]::Write((ConvertTo-Json -Compress -InputObject $found))";
  const result = await new Promise((resolve, reject) => {
    const child = spawn(trustedWindowsPowerShellPath(process.env), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: {
        SystemRoot: process.env.SystemRoot, AGENT_HUB_DISPOSAL_ROOT: path.resolve(root),
      },
    });
    let stdout = "", stderr = "", overflow = false, failure;
    child.stdout.on("data", bytes => { if (stdout.length + bytes.length > 65536) overflow = true; else stdout += bytes.toString("utf8"); });
    child.stderr.on("data", bytes => { if (stderr.length + bytes.length > 65536) overflow = true; else stderr += bytes.toString("utf8"); });
    child.on("error", error => { failure = error; });
    child.on("close", code => {
      if (failure || code !== 0 || stderr.trim() || overflow) return reject(failure ?? Error("Technical disposal process census failed:" + stderr.slice(0, 2048)));
      try { resolve(JSON.parse(stdout)); } catch { reject(Error("Technical disposal process census malformed")); }
    });
  });
  if (!Array.isArray(result) || result.length) throw Error("Technical group has a live process consumer");
}
