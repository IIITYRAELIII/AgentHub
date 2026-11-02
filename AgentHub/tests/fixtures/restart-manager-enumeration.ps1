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
$cleanupFixture = @'
public sealed class ReviewerEndThrow : AgentHubRestartManager.IRestartManagerApi {
 public int Ends;
 public int Start(out uint handle){handle=7;return 0;}
 public int Register(uint h,string f){return 0;}
 public int GetList(uint h,out uint needed,ref uint count,AgentHubRestartManager.ProcessInfo[] info,ref uint reasons){needed=0;return 5;}
 public int End(uint h){Ends++;throw new System.IO.IOException("reviewer-cleanup-failure");}
}
public static class ReviewerOracle {
 public static void Check() {
  var api=new ReviewerEndThrow();System.Exception failure=null;
  try {AgentHubRestartManager.ProcessesUsing("controlled",api,()=>0);}catch(System.Exception e){failure=e;}
  if(api.Ends!=1)throw new System.Exception("cleanup count != 1");
  var aggregate=failure as System.AggregateException;
  if(aggregate==null || aggregate.InnerExceptions.Count!=2 || !aggregate.InnerExceptions[0].Message.Contains("RmGetList failed: 5") || !aggregate.InnerExceptions[1].Message.Contains("reviewer-cleanup-failure"))
   throw new System.Exception("Both query and cleanup causes must survive; actual="+failure.GetType().Name+":"+failure.Message);
 }
}

public sealed class CleanupEdge : AgentHubRestartManager.IRestartManagerApi {
 public bool QueryFails; public int CleanupMode; public int Ends;
 public int Start(out uint handle){handle=7;return 0;}
 public int Register(uint h,string f){return 0;}
 public int GetList(uint h,out uint needed,ref uint count,AgentHubRestartManager.ProcessInfo[] info,ref uint reasons){needed=0;count=0;return QueryFails?5:0;}
 public int End(uint h){Ends++;if(CleanupMode==2)throw new System.IO.IOException("cleanup-only-failure");return CleanupMode==1?6:0;}
}
public static class CleanupEdgeOracle {
 public static void Check() {
  foreach(bool query in new[]{false,true})foreach(int cleanup in new[]{0,1,2}) {
   var api=new CleanupEdge{QueryFails=query,CleanupMode=cleanup};System.Exception failure=null;
   try {var ids=AgentHubRestartManager.ProcessesUsing("controlled",api,()=>0);if(ids.Length!=0)throw new System.Exception("unexpected process IDs");}catch(System.Exception e){failure=e;}
   if(api.Ends!=1)throw new System.Exception("cleanup count != 1");
   if(query && cleanup!=0) {
    var aggregate=failure as System.AggregateException;
    if(aggregate==null || aggregate.InnerExceptions.Count!=2 || !aggregate.InnerExceptions[0].Message.Contains("RmGetList failed: 5") || !(cleanup==1?aggregate.InnerExceptions[1].Message.Contains("RmEndSession failed: 6"):aggregate.InnerExceptions[1] is System.IO.IOException))throw new System.Exception("combined causes lost");
   } else if(query) {
    if(!(failure is System.InvalidOperationException) || !failure.Message.Contains("RmGetList failed: 5"))throw new System.Exception("query cause lost");
   } else if(cleanup==1) {
    if(!(failure is System.InvalidOperationException) || !failure.Message.Contains("RmEndSession failed: 6"))throw new System.Exception("returned cleanup cause lost");
   } else if(cleanup==2) {
    if(!(failure is System.IO.IOException) || failure.Message!="cleanup-only-failure")throw new System.Exception("thrown cleanup cause lost");
   } else if(failure!=null)throw new System.Exception("unexpected failure",failure);
  }
 }
}
'@
Add-Type -TypeDefinition ($definition + [Environment]::NewLine + $fixture + [Environment]::NewLine + $cleanupFixture)
if ($Case -eq 'cleanup-causes') {
    [ReviewerOracle]::Check()
    [CleanupEdgeOracle]::Check()
    [ordered]@{ reviewerOracle = 'passed'; cleanupEdges = 6; acquiredSessionsEndedOnce = $true } | ConvertTo-Json -Compress
    return
}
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
