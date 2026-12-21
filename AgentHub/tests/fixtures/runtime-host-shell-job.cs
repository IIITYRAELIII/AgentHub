using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;

internal static class ShellJobProbe
{
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr information, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")]
    private static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateWindowEx(uint exStyle, string type, string title, uint style,
        int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr parameter);
    [DllImport("user32.dll")]
    private static extern bool DestroyWindow(IntPtr window);

    private static void Require(bool ok, string operation)
    {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }

    public static int Main(string[] args)
    {
        try
        {
            if (args[0] == "shell") RunShell(args[1], UInt32.Parse(args[2]));
            else if (args[0] == "requester") RunRequester(args[1], args[2]);
            else RunShellOwner(args[1], args[2]);
            return 0;
        }
        catch (Exception error)
        {
            if (args[0] == "shell") File.WriteAllText(Path.Combine(args[1], "shell-error"), error.ToString());
            Console.Error.WriteLine(error);
            return 1;
        }
    }

    private static void RunShellOwner(string root, string limit)
    {
        // Reach a clean external parent through the real API on the actual desktop.
        string executable = Assembly.GetExecutingAssembly().Location;
        object[] arguments = { executable, " shell \"" + root + "\" " + limit, root, (uint)0 };
        object child;
        try
        {
            child = typeof(AgentHub.RuntimeHost.Program).GetMethod("CreateIndependentProcess",
                BindingFlags.Static | BindingFlags.NonPublic).Invoke(null, arguments);
        }
        catch (TargetInvocationException error) { throw error.InnerException; }
        IntPtr process = (IntPtr)child.GetType().GetField("Process").GetValue(child);
        CloseHandle((IntPtr)child.GetType().GetField("Thread").GetValue(child));
        try
        {
            Require(WaitForSingleObject(process, 45000) == 0, "join isolated shell");
            uint code;
            Require(GetExitCodeProcess(process, out code), "read isolated shell exit");
            if (code != 0) throw new InvalidOperationException(File.ReadAllText(Path.Combine(root, "shell-error")));
        }
        finally
        {
            if (WaitForSingleObject(process, 0) != 0)
            {
                TerminateProcess(process, 1);
                WaitForSingleObject(process, 5000);
            }
            CloseHandle(process);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits
    {
        public long PerProcessUserTime, PerJobUserTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedJobLimits
    {
        public JobLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    private static void RunShell(string root, uint limit)
    {
        using (Process self = Process.GetCurrentProcess())
        {
            bool member;
            Require(IsProcessInJob(self.Handle, IntPtr.Zero, out member) && !member, "fixture shell must start clean");
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            Require(job != IntPtr.Zero, "create shell Job");
            int size = Marshal.SizeOf(typeof(ExtendedJobLimits));
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                Marshal.StructureToPtr(new ExtendedJobLimits { Basic = new JobLimits { Flags = limit } }, buffer, false);
                Require(SetInformationJobObject(job, 9, buffer, (uint)size), "set shell Job policy");
                Require(AssignProcessToJobObject(job, self.Handle), "assign isolated shell");
                Require(IsProcessInJob(self.Handle, job, out member) && member, "check actual shell Job");
                // Invisible window with a real HWND and the fixture shell as its kernel owner.
                IntPtr window = CreateWindowEx(0, "STATIC", "Isolated Agent Hub shell", 0,
                    0, 0, 1, 1, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
                Require(window != IntPtr.Zero, "create isolated shell window");
                try
                {
                    File.WriteAllText(Path.Combine(root, "shell-hwnd"), window.ToInt64().ToString());
                    Stopwatch watch = Stopwatch.StartNew();
                    while (!File.Exists(Path.Combine(root, "shell-stop")) && watch.ElapsedMilliseconds < 42000)
                        Thread.Sleep(25);
                }
                finally { DestroyWindow(window); }
            }
            finally { Marshal.FreeHGlobal(buffer); CloseHandle(job); }
        }
    }

    private static void RunRequester(string node, string script)
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        Require(job != IntPtr.Zero, "create requester Job");
        try
        {
            using (Process self = Process.GetCurrentProcess())
                Require(AssignProcessToJobObject(job, self.Handle), "assign isolated requester");
            var start = new ProcessStartInfo(node, "\"" + script + "\"") { UseShellExecute = false };
            using (Process child = Process.Start(start))
            {
                if (!child.WaitForExit(30000)) { child.Kill(); child.WaitForExit(); throw new TimeoutException("join requester"); }
                if (child.ExitCode != 0) throw new InvalidOperationException("Requester failed: " + child.ExitCode);
            }
        }
        finally { CloseHandle(job); }
    }
}
