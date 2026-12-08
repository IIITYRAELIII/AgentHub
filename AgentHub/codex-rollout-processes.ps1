param(
    [Parameter(Mandatory = $true)]
    [string]$RolloutPath,
    [int]$AgentHubPid = 0
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$probeClock = [System.Diagnostics.Stopwatch]::StartNew()

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class AgentHubRestartManager
{
    private const int MoreData = 234;
    private const int MaxAppName = 255;
    private const int MaxServiceName = 63;

    [StructLayout(LayoutKind.Sequential)]
    public struct UniqueProcess
    {
        public int ProcessId;
        public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
    }

    public enum AppType
    {
        Unknown = 0,
        MainWindow = 1,
        OtherWindow = 2,
        Service = 3,
        Explorer = 4,
        Console = 5,
        Critical = 1000
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct ProcessInfo
    {
        public UniqueProcess Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = MaxAppName + 1)]
        public string AppName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = MaxServiceName + 1)]
        public string ServiceShortName;
        public AppType ApplicationType;
        public uint AppStatus;
        public uint TerminalSessionId;
        [MarshalAs(UnmanagedType.Bool)]
        public bool Restartable;
    }

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmStartSession(out uint handle, int flags, string sessionKey);

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmRegisterResources(
        uint handle,
        uint fileCount,
        string[] fileNames,
        uint applicationCount,
        UniqueProcess[] applications,
        uint serviceCount,
        string[] serviceNames);

    [DllImport("rstrtmgr.dll")]
    private static extern int RmGetList(
        uint handle,
        out uint needed,
        ref uint count,
        [In, Out] ProcessInfo[] processInfo,
        ref uint rebootReasons);

    [DllImport("rstrtmgr.dll")]
    private static extern int RmEndSession(uint handle);

    public interface IRestartManagerApi
    {
        int Start(out uint handle);
        int Register(uint handle, string fileName);
        int GetList(uint handle, out uint needed, ref uint count, ProcessInfo[] info, ref uint reasons);
        int End(uint handle);
    }

    private sealed class NativeApi : IRestartManagerApi
    {
        public int Start(out uint handle)
        {
            return RmStartSession(out handle, 0, Guid.NewGuid().ToString("N"));
        }
        public int Register(uint handle, string fileName)
        {
            return RmRegisterResources(handle, 1, new[] { fileName }, 0, null, 0, null);
        }
        public int GetList(uint handle, out uint needed, ref uint count, ProcessInfo[] info, ref uint reasons)
        {
            return RmGetList(handle, out needed, ref count, info, ref reasons);
        }
        public int End(uint handle) { return RmEndSession(handle); }
    }

    public static int[] ProcessesUsing(string fileName)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        return ProcessesUsing(fileName, () => clock.ElapsedMilliseconds);
    }

    public static int[] ProcessesUsing(string fileName, Func<long> elapsedMilliseconds)
    {
        return ProcessesUsing(fileName, new NativeApi(), elapsedMilliseconds);
    }

    // The same native owner is executable with controlled ports; no second algorithm.
    public static int[] ProcessesUsing(string fileName, IRestartManagerApi api, Func<long> elapsedMilliseconds)
    {
        if (api == null || elapsedMilliseconds == null) throw new ArgumentNullException();
        EnsureWithinDeadline(elapsedMilliseconds);
        uint handle;
        var result = api.Start(out handle);
        if (result != 0) throw new InvalidOperationException("RmStartSession failed: " + result);
        Exception queryFailure = null;
        try
        {
            EnsureWithinDeadline(elapsedMilliseconds);
            result = api.Register(handle, fileName);
            if (result != 0) throw new InvalidOperationException("RmRegisterResources failed: " + result);
            uint reasons = 0;
            ProcessInfo[] info = null;
            while (true)
            {
                EnsureWithinDeadline(elapsedMilliseconds);
                uint needed;
                uint count = info == null ? 0 : (uint)info.Length;
                result = api.GetList(handle, out needed, ref count, info, ref reasons);
                EnsureWithinDeadline(elapsedMilliseconds);
                if (result == 0)
                {
                    if (count > (info == null ? 0u : (uint)info.Length))
                        throw new InvalidOperationException("RmGetList returned an invalid filled count");
                    var processIds = new int[count];
                    for (var index = 0; index < count; index++) processIds[index] = info[index].Process.ProcessId;
                    return processIds;
                }
                if (result != MoreData) throw new InvalidOperationException("RmGetList failed: " + result);
                // ERROR_MORE_DATA is native buffer negotiation, not an operation
                // retry. Consume only the newly reported capacity, never partial IDs.
                if (needed == 0 || (info != null && needed <= (uint)info.Length))
                    throw new InvalidOperationException("RmGetList returned an invalid required count");
                info = new ProcessInfo[checked((int)needed)];
            }
        }
        catch (Exception error)
        {
            queryFailure = error;
            throw;
        }
        finally
        {
            try
            {
                var endResult = api.End(handle);
                if (endResult != 0) throw new InvalidOperationException("RmEndSession failed: " + endResult);
            }
            catch (Exception cleanupFailure)
            {
                if (queryFailure != null) throw new AggregateException(queryFailure, cleanupFailure);
                throw;
            }
        }
    }

    private static void EnsureWithinDeadline(Func<long> elapsedMilliseconds)
    {
        if (elapsedMilliseconds() >= 5000)
            throw new TimeoutException("Restart Manager process enumeration timed out");
    }
}
'@

$rootProcessIds = @([AgentHubRestartManager]::ProcessesUsing($RolloutPath, [Func[long]]{ $probeClock.ElapsedMilliseconds }) | Where-Object { $_ -gt 0 })
$allProcesses = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine)
$byId = @{}
foreach ($process in $allProcesses) {
    $byId[[int]$process.ProcessId] = $process
}

$selected = @{}
foreach ($rootProcessId in $rootProcessIds) {
    $currentProcessId = [int]$rootProcessId
    $depth = 0
    while ($currentProcessId -gt 0 -and $depth -lt 32 -and $byId.ContainsKey($currentProcessId)) {
        if ($selected.ContainsKey($currentProcessId)) { break }
        $process = $byId[$currentProcessId]
        $selected[$currentProcessId] = [ordered]@{
            processId = [int]$process.ProcessId
            parentProcessId = [int]$process.ParentProcessId
            name = [string]$process.Name
            commandLine = [string]$process.CommandLine
        }
        $currentProcessId = [int]$process.ParentProcessId
        $depth += 1
    }
}

[ordered]@{
    rootProcessIds = @($rootProcessIds)
    agentHubPid = $AgentHubPid
    processes = @($selected.Values)
} | ConvertTo-Json -Compress -Depth 4
