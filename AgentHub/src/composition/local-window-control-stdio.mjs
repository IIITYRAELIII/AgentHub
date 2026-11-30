import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { CommandTraceService } from "../application/command-trace-service.mjs";
import { CommandTraceWorkerStore } from "../infrastructure/persistence/command-trace-worker-store.mjs";
import { trustedWindowsPowerShellPath } from "../infrastructure/process/system-boot-identity.mjs";
import { LocalWindowControl } from "../runtime/local-window-control.mjs";

// A Windows-owned window with a private JSON-lines channel. The Hub process
// neither hosts the form nor owns its controller lifetime.
const form = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class HubPanelPresentation {
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr handle, int mode);
}
'@
[Windows.Forms.Application]::EnableVisualStyles()
$window = [Windows.Forms.Form]::new()
$window.Text = 'Agent Hub — Emergency Panel'
$window.ClientSize = [Drawing.Size]::new(700,356)
$window.MinimumSize = [Drawing.Size]::new(716,395)
$window.StartPosition = 'CenterScreen'
$window.Font = [Drawing.Font]::new('Segoe UI',10)
$summary = [Windows.Forms.Label]::new()
$summary.Name = 'runtime-status'
$summary.SetBounds(20,18,660,102)
$summary.Text = 'Checking Agent Hub…'
$window.Controls.Add($summary)
$list = [Windows.Forms.ComboBox]::new()
$list.Name = 'branch'
$list.DropDownStyle = 'DropDownList'
$list.SetBounds(20,126,660,32)
$window.Controls.Add($list)
$selected = [Windows.Forms.Label]::new()
$selected.SetBounds(20,162,660,35)
$window.Controls.Add($selected)
$buttons = @()
foreach ($definition in @(
  @('restart-now','Restart Now',20,155,208),
  @('launch-branch','Launch Branch',185,155,208),
  @('branches','Refresh Branches',350,155,208),
  @('reconcile','Check Result',515,165,208),
  @('stop-now','Stop Hub',20,155,254)
)) {
  $button = [Windows.Forms.Button]::new()
  $button.Name = $definition[0]
  $button.Text = $definition[1]
  $button.SetBounds([int]$definition[2],[int]$definition[4],[int]$definition[3],38)
  $button.Enabled = $false
  $window.Controls.Add($button)
  $buttons += $button
}
$detail = [Windows.Forms.Label]::new()
$detail.SetBounds(20,303,660,45)
$detail.Text = 'Restarting or stopping Hub interrupts active turns.'
$window.Controls.Add($detail)
$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName = $env:AGENT_HUB_LOCAL_WINDOW_NODE
$start.Arguments = '"' + $env:AGENT_HUB_LOCAL_WINDOW_ENTRY + '"'
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$start.StandardOutputEncoding = [Text.Encoding]::UTF8
$controller = [Diagnostics.Process]::Start($start)
$writer = [IO.StreamWriter]::new($controller.StandardInput.BaseStream,[Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true
$script:pending = $false
$script:reading = $controller.StandardOutput.ReadLineAsync()
$script:branches = @()
$script:operation = $null
$script:state = 'unknown'
$script:release = ''
$script:refreshAt = [DateTime]::UtcNow
function Set-Buttons {
  $unsettled = $script:operation -and $script:operation.phase -notin @('ready','stopped','failed','superseded','interrupted')
  $buttons[0].Enabled = !$script:pending -and (!$unsettled -or $script:state -in @('ready','running')) -and $script:state -ne 'unknown' -and $script:release
  $buttons[1].Enabled = $buttons[0].Enabled -and $list.SelectedIndex -ge 0
  $buttons[2].Enabled = !$script:pending
  $buttons[3].Enabled = !$script:pending -and $unsettled
  $buttons[4].Enabled = $buttons[0].Enabled -and $script:state -ne 'stopped'
}
function Send-Request([string]$action) {
  if ($script:pending) { return }
  $request = @{action=$action}
  if ($action -in @('restart-now','stop-now','launch-branch')) { $request.id = [guid]::NewGuid().ToString('D') }
  if ($action -eq 'reconcile') { $request.id = $script:operation.id }
  if ($action -eq 'launch-branch') {
    if ($list.SelectedIndex -lt 0) { return }
    $request.branch = $script:branches[$list.SelectedIndex]
  }
  try {
    $writer.WriteLine((ConvertTo-Json $request -Depth 5 -Compress))
    $script:pending = $true
    Set-Buttons
  } catch { $summary.Text = 'Connection lost. Reopen Emergency Panel.' }
}
foreach ($button in $buttons) { $button.Add_Click({param($sender,$event) Send-Request $sender.Name}) }
$list.Add_SelectedIndexChanged({
  $selected.Text = if ($list.SelectedIndex -ge 0) {'Commit: ' + $script:branches[$list.SelectedIndex].commit} else {''}
  Set-Buttons
})
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 100
$timer.Add_Tick({
  if ($script:reading.IsCompleted) {
    try {
      $line = $script:reading.GetAwaiter().GetResult()
      if ($null -eq $line) { throw 'Emergency Panel controller exited' }
      $script:reading = $controller.StandardOutput.ReadLineAsync()
      $answer = ConvertFrom-Json $line
      if ($answer.final) { $script:pending = $false; $script:refreshAt = [DateTime]::UtcNow.AddSeconds(3) }
      if ($answer.error) { $detail.Text = $answer.error }
      if ($answer.state) {
        $script:state = $answer.state
        $script:release = $answer.release
        $label = switch ($answer.state) {
          ready {'Hub is ready'}
          running {'Hub is running. Readiness is pending.'}
          stopped {'Hub is stopped'}
          default {'Hub status is unknown'}
        }
        $summary.Text = $label + [Environment]::NewLine + $answer.release + [Environment]::NewLine + $answer.commit
      }
      if ($answer.PSObject.Properties['branches']) {
        $script:branches = @($answer.branches)
        $list.Items.Clear()
        foreach ($branch in $script:branches) { [void]$list.Items.Add($branch.ref -replace '^refs/(heads|remotes)/','') }
        if ($list.Items.Count) { $list.SelectedIndex = 0 }
      }
      if ($answer.operation) {
        $script:operation = $answer.operation
        $phase = switch ($answer.operation.phase) {
          checking {'Checking build'}
          building {'Building branch'}
          prepared {'Build verified'}
          stopping {'Stopping Hub'}
          installing {'Installing build'}
          starting {'Starting Hub'}
          ready {'Hub is ready'}
          stopped {'Hub is stopped'}
          unknown {'Result pending'}
          superseded {'Another Hub instance reached Ready'}
          interrupted {'Previous launch stopped'}
          failed {'Failed'}
        }
        $detail.Text = $phase + '  ' + $answer.operation.error
      }
      Set-Buttons
    } catch {
      $timer.Stop()
      $summary.Text = 'Controller disconnected. Reopen Emergency Panel.'
      foreach ($button in $buttons) { $button.Enabled = $false }
    }
  } elseif (!$script:pending -and $script:refreshAt -le [DateTime]::UtcNow) { Send-Request 'status' }
})
$window.Add_Shown({
  [void][HubPanelPresentation]::ShowWindow($window.Handle, 5)
  Send-Request 'status'
  $timer.Start()
})
$window.Add_FormClosed({ $timer.Stop(); $writer.Dispose(); $controller.Dispose() })
$window.Show()
[Windows.Forms.Application]::Run($window)
`;

if (process.argv[2] === "--window") {
  const diagnostics = createWriteStream(path.join(process.env.AGENT_HUB_RUNTIME_ROOT, "local-window-ui.log"), { flags: "a" });
  const child = spawn(trustedWindowsPowerShellPath(), ["-NoLogo", "-NoProfile", "-STA", "-EncodedCommand",
    Buffer.from(form, "utf16le").toString("base64")], {
    env: { ...process.env, AGENT_HUB_LOCAL_WINDOW_NODE: process.execPath,
      AGENT_HUB_LOCAL_WINDOW_ENTRY: fileURLToPath(import.meta.url) },
    windowsHide: false, stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.pipe(diagnostics, { end: false });
  const [code] = await once(child, "exit");
  diagnostics.end();
  process.exitCode = code ?? 1;
} else {
  const root = path.resolve(process.env.AGENT_HUB_RUNTIME_ROOT);
  const traceStore = new CommandTraceWorkerStore({ databaseFile: path.join(root, "data", "command-traces.sqlite") });
  const trace = new CommandTraceService({ store: traceStore, logger: { warn() {} } });
  const window = new LocalWindowControl({ runtimeRoot: root, trace });
  const write = value => process.stdout.write(JSON.stringify(value) + "\n");
  try {
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      try {
        if (line.length > 8192) throw new Error("Слишком длинная команда");
        const response = await window.request(JSON.parse(line), write);
        write({ ...response, final: true });
      } catch (error) { write({ error: error.message, final: true }); }
    }
  } finally { await traceStore.close(); }
}
