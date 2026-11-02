param(
    [Parameter(Mandatory = $true)][string]$SourcePath,
    [string]$Case = 'all'
)
$ErrorActionPreference = 'Stop'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($SourcePath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) { throw 'Invalid production PowerShell source' }
$definition = $ast.Find({ param($node)
    $node -is [System.Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Add-Type'
}, $true).CommandElements[2].Value
# Compile the actual production type with controlled native ports, without running
# the script's live process enumeration. This does not assert production source text.
$fixture = @'
public sealed class RestartManagerFixture : AgentHubRestartManager.IRestartManagerApi
{
    public string Case;
    public int Calls;
    public int Ends;
    public long Elapsed;
    public System.Collections.Generic.List<int> Capacities = new System.Collections.Generic.List<int>();
    public int Start(out uint handle) { handle = 7; return Case == "start-error" ? 5 : 0; }
    public int Register(uint handle, string fileName) { return Case == "register-error" ? 5 : 0; }
    public int End(uint handle) { Ends++; return Case == "end-error" ? 6 : 0; }
    public int GetList(uint handle, out uint needed, ref uint count,
        AgentHubRestartManager.ProcessInfo[] info, ref uint reasons)
    {
        Calls++;
        int capacity = info == null ? 0 : info.Length;
        Capacities.Add(capacity);
        needed = 0;
        if (Case == "exception") throw new System.IO.IOException("controlled native port failure");
        if (Case == "first-error" || Case == "second-error" && Calls > 1) return 5;
        if (Case == "empty" || Case == "end-error") { count = 0; return 0; }
        if (Case == "deadline" || Case == "late-success")
        {
            Elapsed = 5000; needed = 1; count = 0;
            return Case == "late-success" ? 0 : 234;
        }
        if (Calls == 1) { needed = Case == "shrink" ? 3u : 1u; count = 0; return 234; }
        if (Case == "invalid-growth") { needed = (uint)capacity; return 234; }
        if (Case == "invalid-count") { count = (uint)capacity + 1; return 0; }
        if (Case == "growing" && Calls == 2) { needed = 3; count = 1; return 234; }
        if (Case == "disappear") { count = 0; return 0; }
        count = Case == "growing" ? 2u : 1u;
        for (int i = 0; i < count; i++) info[i].Process.ProcessId = 101 + i;
        return 0;
    }
}
'@
Add-Type -TypeDefinition ($definition + [Environment]::NewLine + $fixture)
$cases = if ($Case -eq 'all') {
    @('growing', 'shrink', 'disappear', 'empty', 'first-error', 'second-error',
      'start-error', 'register-error', 'end-error', 'exception', 'invalid-growth',
      'invalid-count', 'deadline', 'late-success')
} else { @($Case) }
$results = foreach ($name in $cases) {
    $api = New-Object RestartManagerFixture
    $api.Case = $name
    $pids = $null
    $failure = $null
    try { $pids = [AgentHubRestartManager]::ProcessesUsing('controlled-resource', $api, [Func[long]]{ $api.Elapsed }) }
    catch { $failure = $_.Exception.GetBaseException().Message }
    [ordered]@{ case = $name; pids = @($pids); failure = $failure;
        calls = $api.Calls; ends = $api.Ends; capacities = @($api.Capacities.ToArray()) }
}
ConvertTo-Json -InputObject @($results) -Compress -Depth 5
