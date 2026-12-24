using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.ExceptionServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

[assembly: AssemblyTitle("Agent Hub Server")]
[assembly: AssemblyDescription("Agent Hub local server and process host")]
[assembly: AssemblyCompany("Dark Sanctuary Utilities")]
[assembly: AssemblyProduct("Agent Hub")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace AgentHub.RuntimeHost
{
    internal static class Program
    {
        private const string AutostartShortcutName = "Agent Hub.lnk";
        private const string AppUserModelId = "IIITYRAELIII.AgentHub";
        private const string ChromiumAppEntry = "src/infrastructure/process/open-chromium-app.mjs";
        private const string ChromiumPanelEntry = "src/infrastructure/process/open-chromium-panel.mjs";
        private const string ChromiumWindowEntry = "src/infrastructure/process/chromium-window-owner.mjs";
        private const int ChromiumPanelOpenTimeout = 11 * 60 * 1000;
        private const string ChromiumAppShortcutProof = ".agent-hub-window-shortcut.sha256";
        private const string ChromiumDesktopShortcutProof = ".agent-hub-desktop-window-shortcut.sha256";
        private const string ChromiumAppShortcutName = "Agent Hub Window.lnk";
        // Address the compiled icon group explicitly, independently of the legacy shortcut cache.
        private const string ChromiumWindowIconResource = ",-32512";
        private const string ChromiumFirstOpenPending = "\nopen-on-ready\n";
        private static readonly Regex ChromiumShortcutPublication = new Regex(
            @"\A([a-f0-9]{64})\npublishing:([a-f0-9]{32})\n\z", RegexOptions.CultureInvariant);
        private static readonly Regex ReleaseIdPattern = new Regex(
            "^[A-Za-z0-9][A-Za-z0-9._-]*$",
            RegexOptions.CultureInvariant);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr jobAttributes, string name);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr OpenJobObject(uint access, bool inheritHandle, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool inJob);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint pid);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcess(string application, StringBuilder commandLine,
            IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags,
            IntPtr environment, string directory, ref StartupInfo startup, out ProcessInformation information);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct StartupInfo
        {
            public uint Size; public string Reserved, Desktop, Title;
            public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
            public short ShowWindow, ReservedSize; public IntPtr ReservedPointer, Input, Output, Error;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessInformation
        {
            public IntPtr Process, Thread; public uint ProcessId, ThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct StartupInfoEx
        {
            public StartupInfo Startup; public IntPtr Attributes;
        }

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, EntryPoint = "CreateProcessAsUserW", SetLastError = true)]
        private static extern bool CreateProcessWithOwner(IntPtr token, string application, StringBuilder commandLine,
            IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags,
            IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInformation information);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute,
            IntPtr value, IntPtr bytes, IntPtr previous, IntPtr returnedBytes);
        [DllImport("kernel32.dll")]
        private static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool ProcessIdToSessionId(uint pid, out uint session);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder image, ref uint length);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetFinalPathNameByHandle(IntPtr file, StringBuilder path, uint length, uint flags);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint milliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr process, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
        [DllImport("ntdll.dll")]
        private static extern int NtQueryInformationProcess(IntPtr process, int informationClass, IntPtr value, uint size, out uint used);
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CommandLineToArgvW(string commandLine, out int count);
        [DllImport("kernel32.dll")]
        private static extern IntPtr LocalFree(IntPtr memory);
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr information, int bytes, out int needed);
        [DllImport("advapi32.dll")]
        private static extern bool IsTokenRestricted(IntPtr token);
        [DllImport("user32.dll")]
        private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")]
        private static extern bool CloseDesktop(IntPtr desktop);
        [DllImport("user32.dll")]
        private static extern IntPtr GetThreadDesktop(uint thread);
        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder value,
            uint length, out uint required);
        [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode)]
        private static extern bool WTSQuerySessionInformation(IntPtr server, int session, int kind,
            out IntPtr value, out int bytes);
        [DllImport("wtsapi32.dll")]
        private static extern void WTSFreeMemory(IntPtr value);
        [DllImport("user32.dll")]
        private static extern IntPtr GetShellWindow();
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int MessageBox(IntPtr window, string text, string caption, uint type);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool Process32First(IntPtr snapshot, ref ParentEntry entry);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool Process32Next(IntPtr snapshot, ref ParentEntry entry);
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct ParentEntry
        {
            public uint Size, Usage, Pid; public UIntPtr Heap;
            public uint Module, Threads, Parent; public int Priority; public uint Flags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Image;
        }

        private static int ProcessParentId(int pid)
        {
            IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
            if (snapshot == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
            try
            {
                ParentEntry entry = new ParentEntry(); entry.Size = (uint)Marshal.SizeOf(typeof(ParentEntry));
                if (Process32First(snapshot, ref entry)) do
                {
                    if (entry.Pid == (uint)pid) return checked((int)entry.Parent);
                } while (Process32Next(snapshot, ref entry));
                throw new InvalidOperationException("Original process parent is unavailable");
            }
            finally { CloseHandle(snapshot); }
        }

        private static long ProcessLogonIdentity(IntPtr process)
        {
            IntPtr token;
            if (!OpenProcessToken(process, 8, out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
            IntPtr buffer = IntPtr.Zero;
            try
            {
                int bytes;
                GetTokenInformation(token, 10, IntPtr.Zero, 0, out bytes); // TOKEN_STATISTICS
                if (bytes < 16 || bytes > 4096) throw new InvalidOperationException("Unknown process logon identity");
                buffer = Marshal.AllocHGlobal(bytes);
                if (!GetTokenInformation(token, 10, buffer, bytes, out bytes))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                return Marshal.ReadInt64(buffer, 8); // AuthenticationId, not token ID
            }
            finally { if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer); CloseHandle(token); }
        }

        private static string ProcessSecurityContext(IntPtr process)
        {
            IntPtr token;
            if (!OpenProcessToken(process, 8, out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
            try
            {
                List<string> parts = new List<string>();
                using (WindowsIdentity identity = new WindowsIdentity(token)) parts.Add(identity.User.Value);
                parts.Add(ProcessLogonIdentity(process).ToString(CultureInfo.InvariantCulture));
                parts.Add(IsTokenRestricted(token).ToString());
                // Effective group/privilege attributes matter even at the same
                // user/logon and integrity level. Pointer addresses never bind.
                foreach (int kind in new int[] { 2, 3, 11, 18, 20, 25, 26, 29 })
                {
                    int bytes; GetTokenInformation(token, kind, IntPtr.Zero, 0, out bytes);
                    if (bytes < 4 || bytes > 1048576) throw new InvalidOperationException(
                        "Unknown process security context field " + kind + " (" + Marshal.GetLastWin32Error() + ")");
                    IntPtr buffer = Marshal.AllocHGlobal(bytes);
                    try
                    {
                        if (!GetTokenInformation(token, kind, buffer, bytes, out bytes))
                            throw new Win32Exception(Marshal.GetLastWin32Error());
                        List<string> values = new List<string>();
                        if (kind == 25) values.Add(new SecurityIdentifier(Marshal.ReadIntPtr(buffer)).Value);
                        else if (kind == 2 || kind == 11 || kind == 3)
                        {
                            int count = Marshal.ReadInt32(buffer);
                            int offset = kind == 3 ? 4 : IntPtr.Size;
                            int stride = kind == 3 ? 12 : IntPtr.Size * 2;
                            if (count < 0 || count > (bytes - offset) / stride)
                                throw new InvalidOperationException("Malformed process security context");
                            for (int index = 0; index < count; index++)
                            {
                                IntPtr item = IntPtr.Add(buffer, offset + index * stride);
                                values.Add(kind == 3
                                    ? Marshal.ReadInt64(item).ToString(CultureInfo.InvariantCulture) + ":" + Marshal.ReadInt32(item, 8)
                                    : new SecurityIdentifier(Marshal.ReadIntPtr(item)).Value + ":" + Marshal.ReadInt32(item, IntPtr.Size));
                            }
                            values.Sort(StringComparer.Ordinal);
                        }
                        else values.Add(Marshal.ReadInt32(buffer).ToString(CultureInfo.InvariantCulture));
                        parts.Add(kind.ToString(CultureInfo.InvariantCulture) + "=" + String.Join(",", values.ToArray()));
                    }
                    finally { Marshal.FreeHGlobal(buffer); }
                }
                return String.Join(";", parts.ToArray());
            }
            finally { CloseHandle(token); }
        }

        private static void VerifyShellParent(IntPtr parent, uint pid)
        {
            uint actualPid, parentSession, currentSession;
            IntPtr shell = GetShellWindow();
            if (shell == IntPtr.Zero || GetWindowThreadProcessId(shell, out actualPid) == 0 || actualPid != pid
                || WaitForSingleObject(parent, 0) != 258
                || !ProcessIdToSessionId(pid, out parentSession)
                || !ProcessIdToSessionId((uint)Process.GetCurrentProcess().Id, out currentSession)
                || parentSession != currentSession)
                throw new InvalidOperationException("Desktop shell parent identity changed or is unavailable");
            StringBuilder image = new StringBuilder(32768); uint length = (uint)image.Capacity;
            if (!QueryFullProcessImageName(parent, 0, image, ref length)
                || !String.Equals(Path.GetFullPath(image.ToString()),
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe"),
                    StringComparison.OrdinalIgnoreCase)
                || ProcessLogonIdentity(parent) != ProcessLogonIdentity(GetCurrentProcess()))
                throw new InvalidOperationException("Desktop shell belongs to a foreign image or logon");
        }

        // Used only by the existing Host launch owner. No arbitrary parent PID,
        // shell command, token switch or fallback is accepted at the public entry.
        private static ProcessInformation CreateIndependentProcess(string executable, string arguments,
            string directory, out uint parentPid)
        {
            return CreateIndependentProcessCore(executable, arguments, directory, out parentPid, null);
        }

        private sealed class SuspendedChildCleanupUnknownException : InvalidOperationException
        {
            public SuspendedChildCleanupUnknownException() : base("Suspended child cleanup remains unknown") { }
        }

        private sealed class IndependentProcessCreationRefusedException : Win32Exception
        {
            public IndependentProcessCreationRefusedException(int error, bool shellInJob)
                : base(error, "Independent RuntimeHost creation failed (Windows error "
                    + error.ToString(CultureInfo.InvariantCulture) + ")."
                    + (shellInJob ? " The desktop shell is in a Windows Job." : "")) { }
        }

        private static ProcessInformation CreateIndependentProcessCore(string executable, string arguments,
            string directory, out uint parentPid, Action<ProcessInformation> beforeResume)
        {
            IntPtr shell = GetShellWindow();
            if (shell == IntPtr.Zero || GetWindowThreadProcessId(shell, out parentPid) == 0)
                throw new InvalidOperationException("Interactive desktop shell is unavailable");
            IntPtr parent = OpenProcess(0x00100000 | 0x1000 | 0x80, false, parentPid);
            if (parent == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot pin desktop shell");
            IntPtr list = IntPtr.Zero, value = IntPtr.Zero, ownerToken = IntPtr.Zero;
            bool initialized = false, resumed = false;
            ProcessInformation child = new ProcessInformation();
            try
            {
                VerifyShellParent(parent, parentPid);
                IntPtr bytes = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
                if (bytes == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
                list = Marshal.AllocHGlobal(bytes);
                if (!InitializeProcThreadAttributeList(list, 1, 0, ref bytes))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                initialized = true;
                value = Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(value, parent);
                if (!UpdateProcThreadAttribute(list, 0, new IntPtr(0x00020000), value,
                    new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                StartupInfoEx startup = new StartupInfoEx();
                startup.Startup.Size = (uint)Marshal.SizeOf(typeof(StartupInfoEx));
                startup.Startup.Flags = 1; startup.Startup.ShowWindow = 0; startup.Attributes = list;
                VerifyShellParent(parent, parentPid);
                bool shellInJob;
                if (!IsProcessInJob(parent, IntPtr.Zero, out shellInJob))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot read desktop shell Job membership");
                const uint createBreakawayFromJob = 0x01000000;
                uint flags = 0x00080000 | 0x08000000 | 0x00000200 | 4;
                // Let Windows apply the Job's breakaway policy. Independence is a
                // property of the suspended child, not of its desktop parent.
                if (shellInJob) flags |= createBreakawayFromJob;
                // The explicit desktop parent owns the process ancestry. Supply the
                // requester's primary token so the shell's token cannot become the child's.
                if (!OpenProcessToken(GetCurrentProcess(), 0x000B, out ownerToken)) // QUERY | DUPLICATE | ASSIGN_PRIMARY
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot pin RuntimeHost owner token");
                if (!CreateProcessWithOwner(ownerToken, executable, new StringBuilder(QuoteArgument(executable) + arguments),
                    IntPtr.Zero, IntPtr.Zero, false, flags,
                    IntPtr.Zero, directory, ref startup, out child))
                    throw new IndependentProcessCreationRefusedException(Marshal.GetLastWin32Error(), shellInJob);
                bool childInJob;
                if (!IsProcessInJob(child.Process, IntPtr.Zero, out childInJob) || childInJob)
                    throw new InvalidOperationException("New RuntimeHost inherited a process job before execution");
                if (ProcessParentId(checked((int)child.ProcessId)) != checked((int)parentPid))
                    throw new InvalidOperationException("New RuntimeHost has a different native parent");
                string[] ownerContext = ProcessSecurityContext(GetCurrentProcess()).Split(';');
                string[] childContext = ProcessSecurityContext(child.Process).Split(';');
                string[] fields = { "user", "logon", "restricted", "groups", "privileges", "restricted-sids",
                    "elevation-type", "elevation", "integrity", "ui-access", "app-container" };
                for (int i = 0; i < fields.Length; i++)
                    if (!String.Equals(ownerContext[i], childContext[i], StringComparison.Ordinal))
                        throw new InvalidOperationException("New RuntimeHost security context differs: " + fields[i]);
                VerifyShellParent(parent, parentPid);
                if (beforeResume != null) beforeResume(child);
                if (ResumeThread(child.Thread) != 1) throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot resume owned RuntimeHost");
                resumed = true;
                return child;
            }
            finally
            {
                bool cleanupUnknown = false;
                if (!resumed && child.Process != IntPtr.Zero)
                {
                    // Only this exact, newly created suspended child; never a
                    // PID lookup or cleanup of an existing runtime/foreign job.
                    if (WaitForSingleObject(child.Process, 0) != 0)
                    {
                        TerminateProcess(child.Process, 1);
                        cleanupUnknown = WaitForSingleObject(child.Process, 10000) != 0;
                    }
                    CloseHandle(child.Thread); CloseHandle(child.Process);
                }
                if (initialized) DeleteProcThreadAttributeList(list);
                if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
                if (value != IntPtr.Zero) Marshal.FreeHGlobal(value);
                if (ownerToken != IntPtr.Zero) CloseHandle(ownerToken);
                CloseHandle(parent);
                if (cleanupUnknown) throw new SuspendedChildCleanupUnknownException();
            }
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess,
            out IntPtr target, uint access, bool inherit, uint options);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetFilePointerEx(IntPtr file, long distance, out long position, uint origin);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint GetFileType(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetFileInformationByHandle(IntPtr handle, out NativeFileInformation information);

        [StructLayout(LayoutKind.Sequential)]
        private struct NativeFileInformation
        {
            public uint Attributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
            public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(IntPtr job, int informationClass,
            out JobAccounting information, uint length, IntPtr returnLength);

        [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)]
        private static extern bool QueryJobProcessIds(IntPtr job, int informationClass,
            IntPtr information, uint length, out uint returnLength);

        [StructLayout(LayoutKind.Sequential)]
        private struct JobAccounting
        {
            public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
            public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

        [DllImport("shell32.dll", PreserveSig = false)]
        private static extern void SHGetPropertyStoreForWindow(IntPtr window, ref Guid iid,
            [MarshalAs(UnmanagedType.Interface)] out WindowPropertyStore store);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr window, StringBuilder name, int capacity);

        [DllImport("user32.dll")]
        private static extern bool ShowWindowAsync(IntPtr window, int command);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr window);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr window);

        [StructLayout(LayoutKind.Sequential)]
        private struct WindowPropertyKey
        {
            public Guid Format;
            public uint Id;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct WindowPropertyValue
        {
            public ushort Type, Reserved1, Reserved2, Reserved3;
            public IntPtr Text, Padding;
        }

        [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface WindowPropertyStore
        {
            void GetCount(out uint count);
            void GetAt(uint index, out WindowPropertyKey key);
            void GetValue(ref WindowPropertyKey key, out WindowPropertyValue value);
            void SetValue(ref WindowPropertyKey key, ref WindowPropertyValue value);
            void Commit();
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool MoveFileExW(string source, string destination, uint flags);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        private static extern uint GetFileAttributesW(string name);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        private static extern IntPtr FindFirstFileW(string pattern, out LockFindData data);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool FindNextFileW(IntPtr find, out LockFindData data);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool FindClose(IntPtr find);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        private static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string name, uint access,
            uint sharing, IntPtr security, uint creation, uint flags, IntPtr template);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct LockFindData
        {
            public uint Attributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
            public uint SizeHigh, SizeLow, Reserved0, Reserved1;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string AlternateName;
        }

        private static string LockAbsolutePath(string raw)
        {
            if (String.IsNullOrWhiteSpace(raw) || raw.IndexOf('\0') >= 0) throw new InvalidOperationException();
            string value = raw.Replace('/', '\\');
            if (value.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) value = "\\\\" + value.Substring(8);
            else if (value.StartsWith("\\\\?\\", StringComparison.Ordinal)) value = value.Substring(4);
            bool drive = Regex.IsMatch(value, "^[A-Za-z]:\\\\", RegexOptions.CultureInvariant);
            bool unc = value.StartsWith("\\\\", StringComparison.Ordinal);
            if (!drive && !unc) throw new InvalidOperationException();
            string[] pieces = value.Split('\\');
            int first = unc ? 2 : 1;
            if (unc && pieces.Length < 5) throw new InvalidOperationException();
            for (int index = first; index < pieces.Length; index++)
                if (pieces[index].Length == 0 || pieces[index] == "." || pieces[index] == "..") throw new InvalidOperationException();
            return value;
        }

        private static string ExtendedLockPath(string value)
        {
            return value.StartsWith("\\\\", StringComparison.Ordinal) ? "\\\\?\\UNC\\" + value.Substring(2) : "\\\\?\\" + value;
        }

        private static void VerifyReadyLockOwner(string ready)
        {
            string nativeReady = ExtendedLockPath(ready);
            uint attributes = GetFileAttributesW(nativeReady);
            if (attributes == UInt32.MaxValue || (attributes & 0x10) == 0 || (attributes & 0x400) != 0)
                throw new InvalidOperationException();
            LockFindData data;
            IntPtr find = FindFirstFileW(nativeReady + "\\*", out data);
            if (find == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
            string ownerName = null;
            try
            {
                do
                {
                    if (data.Name == "." || data.Name == "..") continue;
                    if (ownerName != null || (data.Attributes & (0x10 | 0x400)) != 0
                        || !Regex.IsMatch(data.Name, "^owner-[a-f0-9]{64}\\.json$", RegexOptions.CultureInvariant))
                        throw new InvalidOperationException();
                    ownerName = data.Name;
                } while (FindNextFileW(find, out data));
                int last = Marshal.GetLastWin32Error();
                if (last != 18) throw new Win32Exception(last);
            }
            finally { FindClose(find); }
            if (ownerName == null) throw new InvalidOperationException();
            Dictionary<string, object> owner;
            using (var handle = CreateFileW(nativeReady + "\\" + ownerName, 0x80000000, 1, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero))
            {
                if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
                using (var stream = new FileStream(handle, FileAccess.Read))
                using (var reader = new StreamReader(stream, new UTF8Encoding(false, true)))
                {
                    var serializer = new JavaScriptSerializer(); serializer.MaxJsonLength = Int32.MaxValue;
                    owner = serializer.DeserializeObject(reader.ReadToEnd()) as Dictionary<string, object>;
                }
            }
            if (owner == null || !owner.ContainsKey("pid") || Convert.ToInt64(owner["pid"]) < 1
                || !owner.ContainsKey("createdAt") || !owner.ContainsKey("leaseExpiresAt") || owner.ContainsKey("releasedAt"))
                throw new InvalidOperationException();
            RequiredString(owner, "processInstanceId");
            string token = RequiredString(owner, "token");
            using (SHA256 sha = SHA256.Create())
            {
                string digest = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(token))).Replace("-", "").ToLowerInvariant();
                if (ownerName != "owner-" + digest + ".json") throw new InvalidOperationException();
            }
        }

        private static int PublishLockDirectoryMode(string[] args)
        {
            var result = new Dictionary<string, object> { { "protocol", 1 }, { "status", "refused" } };
            int exit = 2;
            try
            {
                if (args.Length != 1) throw new InvalidOperationException();
                string input;
                using (var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true))) input = reader.ReadToEnd();
                var serializer = new JavaScriptSerializer(); serializer.MaxJsonLength = Int32.MaxValue;
                var request = serializer.DeserializeObject(input) as Dictionary<string, object>;
                if (request == null || request.Count != 3 || !request.ContainsKey("protocol") || Convert.ToInt32(request["protocol"]) != 1)
                    throw new InvalidOperationException();
                string ready = LockAbsolutePath(RequiredString(request, "readyPath"));
                string canonical = LockAbsolutePath(RequiredString(request, "canonicalPath"));
                if (!canonical.EndsWith(".lock", StringComparison.OrdinalIgnoreCase)
                    || !ready.StartsWith(canonical + ".ready-", StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException();
                Guid uuid;
                string suffix = ready.Substring(canonical.Length + 7);
                if (!Guid.TryParseExact(suffix, "D", out uuid)
                    || !String.Equals(ready.Substring(0, ready.LastIndexOf('\\')), canonical.Substring(0, canonical.LastIndexOf('\\')), StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException();
                VerifyReadyLockOwner(ready);
                if (!MoveFileExW(ExtendedLockPath(ready), ExtendedLockPath(canonical), 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
                result["status"] = "published";
                exit = 0;
            }
            catch (Win32Exception error) { result["nativeError"] = error.NativeErrorCode; }
            catch { result["error"] = "INVALID_LOCK_PUBLICATION"; }
            // No lifetime/logger, host startup, mutex or provider path is entered.
            try
            {
                using (var writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)))
                    writer.WriteLine(new JavaScriptSerializer().Serialize(result));
            }
            catch { return 1; } // Publication may already have happened: caller must not replay.
            return exit;
        }

        private static bool IsDefaultDesktop(IntPtr desktop)
        {
            const int userObjectName = 2;
            var name = new StringBuilder(256);
            uint required;
            return desktop != IntPtr.Zero
                && GetUserObjectInformation(desktop, userObjectName, name, (uint)name.Capacity * sizeof(char), out required)
                && String.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        }

        private static bool HasBrowserDesktop()
        {
            const int connectionState = 8;
            const int active = 0;
            const uint readDesktopObjects = 1;
            int session;
            using (Process self = Process.GetCurrentProcess()) session = self.SessionId;
            if (session == 0 || !Environment.UserInteractive || !IsDefaultDesktop(GetThreadDesktop(GetCurrentThreadId())))
                return false;
            IntPtr state;
            int bytes;
            if (!WTSQuerySessionInformation(IntPtr.Zero, session, connectionState, out state, out bytes))
                return false;
            try
            {
                if (state == IntPtr.Zero || bytes < sizeof(int) || Marshal.ReadInt32(state) != active) return false;
            }
            finally { WTSFreeMemory(state); }
            IntPtr input = OpenInputDesktop(0, false, readDesktopObjects);
            try { return IsDefaultDesktop(input); }
            finally { if (input != IntPtr.Zero) CloseDesktop(input); }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            if (args.Length == 1 && args[0] == "--check-browser-desktop") return HasBrowserDesktop() ? 0 : 2;
            if (args.Length > 0 && args[0] == "--publish-lock-directory") return PublishLockDirectoryMode(args);
            string runtimeRoot = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(
                Path.DirectorySeparatorChar,
                Path.AltDirectorySeparatorChar);
            try
            {
                if (args.Length == 1 && (args[0] == "--local-window-web" || args[0] == "--local-window"))
                    return OpenLocalWindowWeb(runtimeRoot);
                if (args.Length == 1 && args[0] == "--open-local")
                    return OpenLocalBrowser(runtimeRoot);
                if (args.Length == 1 && args[0] == "--open-chromium-app")
                {
                    if (TryOpenChromiumApp(runtimeRoot, reportFailure: true)) return 0;
                    throw new InvalidOperationException("This installation has no compatible Agent Hub window worker.");
                }
                if (args.Length == 1 && args[0] == "--open-owned-chromium-app")
                    return TryOpenChromiumApp(runtimeRoot, true) ? 0 : 2;
                if (args.Length == 2 && args[0] == "--chromium-window-release-status")
                    return ChromiumWindowOwnsRelease(runtimeRoot, args[1]) ? 0 : 3;
                if (args.Length == 4 && args[0] == "--chromium-panel-worker")
                {
                    runtimeRoot = Path.GetFullPath(args[1]);
                    string directory = VerifyChromiumEntry(runtimeRoot, args[2]);
                    Guid attempt;
                    if (!Guid.TryParseExact(args[3], "N", out attempt) || !CanStartChromiumPanel(directory) || !String.Equals(directory,
                        Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location), StringComparison.OrdinalIgnoreCase))
                        throw new InvalidOperationException("Chromium panel worker is outside its verified release");
                    using (var opened = EventWaitHandle.OpenExisting(ChromiumPanelOpenEvent(runtimeRoot, attempt)))
                        return OpenChromiumPanel(runtimeRoot, directory, opened, attempt);
                }
                if (args.Length == 1 && args[0] == "--claim-chromium-app-first-open")
                    return ClaimChromiumAppFirstOpen(runtimeRoot);
                if (args.Length == 1 && args[0] == "--install-chromium-app-shortcuts")
                {
                    string release = ReadCurrentRelease(runtimeRoot);
                    if (!ManifestDeclares(InstalledReleaseDirectory(runtimeRoot, release), ChromiumAppEntry)) return 2;
                    InstallChromiumAppShortcuts(runtimeRoot);
                    return 0;
                }
                if (args.Length == 2 && args[0] == "--brand-chromium-app")
                    return BrandChromiumApp(runtimeRoot, args[1], false);
                if (args.Length == 2 && args[0] == "--brand-chromium-panel")
                    return BrandChromiumApp(runtimeRoot, args[1], true);
                if (args.Length >= 4 && args[0] == "--local-window-worker")
                {
                    runtimeRoot = Path.GetFullPath(args[1]);
                    string workerDirectory = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
                    if (!String.Equals(Path.GetDirectoryName(workerDirectory), Path.Combine(runtimeRoot, "releases"), StringComparison.OrdinalIgnoreCase))
                        throw new InvalidOperationException("Local window worker is outside installed releases");
                    EnsureDirectoryWithoutReparsePoint(workerDirectory, "Unsafe local window worker directory");
                    var workerArguments = new string[args.Length - 2];
                    Array.Copy(args, 2, workerArguments, 0, workerArguments.Length);
                    return DispatchLocalWindowWorker(runtimeRoot, args, workerArguments);
                }
                if (args.Length == 3 && args[0] == "--local-window-entry")
                {
                    CheckLocalWindowIdentity(args[1], args[2]);
                    return Run(runtimeRoot, false, null, args[1], args[2]);
                }
                if (args.Length == 4 && args[0] == "--package-backup-recovery")
                    return PackageBackupRecovery(args);
                if (args.Length == 2 && args[0] == "--check-package-bootstrap")
                {
                    CheckBootstrapOperator(Path.GetFullPath(args[1]));
                    return 0;
                }
                if ((args.Length == 6 && args[0] == "--package-handoff")
                    || (args.Length == 6 && args[0] == "--package-observe")
                    || (args.Length == 4 && args[0] == "--package-bootstrap"))
                {
                    bool inherited;
                    if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inherited))
                        throw new Win32Exception(Marshal.GetLastWin32Error());
                    if (inherited || String.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("AGENT_HUB_PACKAGE_LAUNCHER_PID")))
                        Environment.SetEnvironmentVariable("AGENT_HUB_PACKAGE_LAUNCHER_PID",
                            Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture));
                    if (!inherited) return args[0] == "--package-bootstrap" || args[0] == "--package-observe"
                        ? PackageBootstrap(args) : PackageHandoff(args);
                    StringBuilder forwarded = new StringBuilder();
                    foreach (string argument in args) forwarded.Append(" ").Append(QuoteArgument(argument));
                    uint parentPid;
                    ProcessInformation continuation = CreateIndependentProcess(Assembly.GetExecutingAssembly().Location,
                        forwarded.ToString(), AppDomain.CurrentDomain.BaseDirectory, out parentPid);
                    CloseHandle(continuation.Thread); CloseHandle(continuation.Process);
                    return 0;
                }
                if (!(args.Length == 1 && args[0] == "--check"))
                {
                    bool inheritedJob;
                    IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inheritedJob);
                    WriteLifetime(runtimeRoot, "host-entry", 0, null, inheritedJob);
                }
                if (args.Length == 1 && args[0] == "--close-release-acceptance")
                {
                    CloseReleaseAcceptance(runtimeRoot);
                    return 0;
                }
                if (args.Length == 1 && args[0] == "--install-autostart")
                {
                    InstallAutostart(runtimeRoot);
                    return 0;
                }
                if (args.Length == 1 && args[0] == "--spawn-independent")
                {
                    return StartIndependent(runtimeRoot);
                }
                if (args.Length == 1 && args[0] == "--spawn-replacement")
                {
                    return StartOwnedReplacement(runtimeRoot);
                }

                if (args.Length == 4 && args[0] == "--replacement-owned-entry")
                    return Run(runtimeRoot, false, args);

                bool checkOnly = args.Length == 1 && args[0] == "--check";
                if (args.Length > 0 && !checkOnly)
                {
                    throw new InvalidOperationException("Unsupported RuntimeHost arguments");
                }
                if (!checkOnly) StartLocalWindowWebAtStartup(runtimeRoot);
                return Run(runtimeRoot, checkOnly);
            }
            catch (Exception error)
            {
                if (args.Length > 0 && args[0] == "--check-package-bootstrap")
                {
                    Console.Error.WriteLine("Package bootstrap operator is unavailable or belongs to the old Hub job");
                    return 2;
                }
                bool inJob;
                IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob);
                WriteLifetime(runtimeRoot, "host-failed", 0, 1, inJob);
                WriteFailure(runtimeRoot, error);
                if (args.Length == 1 && args[0] == "--open-chromium-app")
                    ShowChromiumShortcutFailure(runtimeRoot, error.Message);
                else if (args.Length == 1 && args[0] == "--spawn-independent")
                    WriteLaunchError(error.Message);
                return 1;
            }
        }

        private static void ShowChromiumShortcutFailure(string root, string reason)
        {
            string logPath = Path.Combine(root, "launcher-error.log");
            WriteLaunchError("Could not open the Agent Hub window.\n\n" + reason + "\n\nLauncher log: " + logPath);
            if (HasBrowserDesktop())
            {
                string[] words = LauncherInterfaceWords(ReadLauncherInterfaceLanguage(root));
                string message = words[0] + "\n\n" + reason + "\n\n" + words[2].Replace("{path}", logPath);
                MessageBox(IntPtr.Zero, message, words[1], 0x00010010);
            }
        }

        private static string ReadLauncherInterfaceLanguage(string root)
        {
            string value = null;
            foreach (string filename in new[] { "interface-language.json", "config.json" })
            {
                try
                {
                    object candidate;
                    var record = ReadJsonObject(Path.Combine(root, filename));
                    if (record.TryGetValue(filename == "config.json" ? "interfaceLanguage" : "value", out candidate))
                        value = candidate as string;
                    if (value != null) break;
                }
                catch (Exception error)
                {
                    if (!(error is IOException || error is UnauthorizedAccessException || error is ArgumentException
                        || error is InvalidOperationException)) throw;
                }
            }
            if (value == "system")
            {
                string name = CultureInfo.CurrentCulture.Name.ToLowerInvariant();
                if (name == "zh" || name.StartsWith("zh-hans") || name == "zh-cn" || name == "zh-sg" || name == "zh-my")
                    return "zh-Hans";
                value = CultureInfo.CurrentCulture.TwoLetterISOLanguageName;
                if (value != "ru" && value != "es" && value != "fr" && value != "de") return "en";
            }
            return value == "en" || value == "es" || value == "fr" || value == "de" || value == "zh-Hans"
                ? value : "ru";
        }

        private static string[] LauncherInterfaceWords(string language)
        {
            switch (language)
            {
            // BEGIN GENERATED INTERFACE LANGUAGE
            case "ru": return new[] { "Could not open the Agent Hub window.", "Agent Hub Window", "Launcher log: {path}" };
            case "en": return new[] { "Could not open the Agent Hub window.", "Agent Hub Window", "Launcher log: {path}" };
            case "es": return new[] { "No se pudo abrir la ventana de Agent Hub.", "Ventana de Agent Hub", "Registro de inicio: {path}" };
            case "fr": return new[] { "Impossible d’ouvrir la fenêtre d’Agent Hub.", "Fenêtre Agent Hub", "Journal du lanceur : {path}" };
            case "de": return new[] { "Das Agent Hub-Fenster konnte nicht geöffnet werden.", "Agent Hub-Fenster", "Startprotokoll: {path}" };
            case "zh-Hans": return new[] { "无法打开 Agent Hub 窗口。", "Agent Hub 窗口", "启动日志：{path}" };
            // END GENERATED INTERFACE LANGUAGE
            default: return LauncherInterfaceWords("ru");
            }
        }

        private static void WriteLaunchError(string message)
        {
            try
            {
                byte[] bytes = Encoding.UTF8.GetBytes(message + Environment.NewLine);
                using (Stream error = Console.OpenStandardError()) error.Write(bytes, 0, bytes.Length);
            }
            catch (IOException) { /* The launcher can also be started without a console. */ }
        }

        private static int Run(string runtimeRoot, bool checkOnly, string[] ownedEntry = null,
            string localOperation = null, string localRelease = null)
        {
            bool inheritedAtEntry;
            if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inheritedAtEntry))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            bool outsideInheritedJobs = !inheritedAtEntry;
            if (!checkOnly && String.IsNullOrEmpty(Environment.GetEnvironmentVariable("AGENT_HUB_STARTUP_PRESENTATION_ID")))
                Environment.SetEnvironmentVariable("AGENT_HUB_STARTUP_PRESENTATION_ID", Guid.NewGuid().ToString());
            if (ownedEntry != null)
            {
                VerifyOwnedReplacementEntry(ownedEntry);
                outsideInheritedJobs = true; // The retained creator proved this before assigning its fresh Job.
                WriteLifetime(runtimeRoot, "replacement-entry-verified", 0, null, inheritedAtEntry);
            }
            else if (!checkOnly && !String.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("AGENT_HUB_RESTART_OPERATION_ID"))
                && inheritedAtEntry) throw new InvalidOperationException("Replacement Host must enter outside every inherited Job");
            Environment.SetEnvironmentVariable("AGENT_HUB_PACKAGE_REPLACEMENT_OUTSIDE_JOBS", outsideInheritedJobs ? "1" : "0");
            Mutex packageGate = MeasureStartup(runtimeRoot, "package-gate", "native", delegate { return EnterPackageGate(runtimeRoot); });
            Mutex acceptanceGate = MeasureStartup(runtimeRoot, "acceptance-gate", "native", delegate { return EnterAcceptanceGate(runtimeRoot); });
            IntPtr runtimeJob = IntPtr.Zero;
            try
            {
            if (acceptanceGate != null)
            {
                if (File.Exists(Path.Combine(runtimeRoot, ".agent-hub-release-acceptance.closed")))
                    throw new InvalidOperationException("Release acceptance is closed; no later runtime may start");
                // Register before hashing/validation: cleanup also owns a WMI
                // launcher that has not reached Node or the instance lock yet.
                runtimeJob = CreateRuntimeJob(AcceptanceObjectName(runtimeRoot));
                LeaveAcceptanceGate(ref acceptanceGate);
            }
            string current = MeasureStartup(runtimeRoot, "current-pointer", "io", delegate { return ReadCurrentRelease(runtimeRoot); });
            if (localRelease != null && current != localRelease)
                throw new InvalidOperationException("The selected local release changed before native launch");
            string releaseRoot = InstalledReleaseDirectory(runtimeRoot, current);
            MeasureStartup(runtimeRoot, "manifest-verify", "io", delegate { VerifyManifest(releaseRoot, current, runtimeRoot); });
            if (!checkOnly && ManifestDeclares(releaseRoot, "src/composition/local-window-web/panel-server.mjs"))
                InstallLocalBrowserShortcut(runtimeRoot);
            if (!checkOnly && ManifestDeclares(releaseRoot, ChromiumAppEntry))
                InstallChromiumAppShortcuts(runtimeRoot);

            string packageEntry = Path.Combine(releaseRoot, "src", "runtime", "runtime-package-handoff.mjs");
            bool packageHandoffAvailable = MeasureStartup(runtimeRoot, "package-manifest", "io", delegate {
                return ManifestDeclares(releaseRoot, "src/runtime/runtime-package-handoff.mjs");
            });
            if (packageHandoffAvailable && !checkOnly)
                MeasureStartup(runtimeRoot, "package-admission", "child-wait", delegate { ProbePackageAdmission(packageEntry, runtimeRoot); });

            string server = Path.Combine(releaseRoot, "agent-hub-main.mjs");
            EnsureRegularFile(server, "Agent Hub runtime entry point is missing or unsafe");
            string node = FindNodeExecutable();
            if (checkOnly)
            {
                return 0;
            }

            SetCurrentProcessExplicitAppUserModelID(AppUserModelId);
            acceptanceGate = MeasureStartup(runtimeRoot, "node-acceptance-gate", "native", delegate { return EnterAcceptanceGate(runtimeRoot); });
            ProcessStartInfo start = new ProcessStartInfo();
            start.FileName = node;
            start.Arguments = QuoteArgument(server);
            start.WorkingDirectory = releaseRoot;
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.WindowStyle = ProcessWindowStyle.Hidden;
            MeasureStartup(runtimeRoot, "acceptance-environment", "io", delegate { ApplyReleaseAcceptanceEnvironment(runtimeRoot, start); });
            if (runtimeJob == IntPtr.Zero) runtimeJob = CreateRuntimeJob();
            start.EnvironmentVariables["AGENT_HUB_CONFIG"] = Path.Combine(runtimeRoot, "config.json");
            start.EnvironmentVariables["AGENT_HUB_LAUNCHER"] = Assembly.GetExecutingAssembly().Location;
            start.EnvironmentVariables["AGENT_HUB_RUNTIME_ROOT"] = runtimeRoot;
            start.EnvironmentVariables["AGENT_HUB_RELEASE_ID"] = current;
            start.EnvironmentVariables["AGENT_HUB_HOST_PID"] = Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture);
            start.EnvironmentVariables["AGENT_HUB_STARTUP_PRESENTATION_ID"] = Environment.GetEnvironmentVariable("AGENT_HUB_STARTUP_PRESENTATION_ID");
            start.EnvironmentVariables.Remove("AGENT_HUB_LOCAL_START_OPERATION_ID");
            if (localOperation != null) start.EnvironmentVariables["AGENT_HUB_LOCAL_START_OPERATION_ID"] = localOperation;
            start.EnvironmentVariables["AGENT_HUB_PACKAGE_HANDOFF_PROTOCOL"] = packageHandoffAvailable ? "1" : "";
            // The one-use native launch capability is not an application secret
            // and must not be inherited by provider children or public snapshots.
            start.EnvironmentVariables.Remove("AGENT_HUB_PACKAGE_LAUNCH_TOKEN");

                using (Process process = MeasureStartup(runtimeRoot, "node-create", "launch", delegate { return Process.Start(start); }))
                {
                    if (process == null)
                    {
                        throw new InvalidOperationException("Node.js did not start");
                    }
                    bool inJob;
                    IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob);
                    WriteLifetime(runtimeRoot, "node-start", process.Id, null, inJob);
                    LeaveAcceptanceGate(ref acceptanceGate);
                    LeaveAcceptanceGate(ref packageGate);
                    DeleteLegacyLaunchers(runtimeRoot);
                    process.WaitForExit();
                    WriteLifetime(runtimeRoot, "node-exit", process.Id, process.ExitCode, inJob);
                    return process.ExitCode;
                }
            }
            finally
            {
                LeaveAcceptanceGate(ref acceptanceGate);
                LeaveAcceptanceGate(ref packageGate);
                if (runtimeJob != IntPtr.Zero) CloseHandle(runtimeJob);
            }
        }

        private static Mutex EnterPackageGate(string root)
        {
            Mutex gate = new Mutex(false, AcceptanceObjectName(root) + ".package");
            try
            {
                try { if (!MeasureStartup(root, "package-gate-wait", "wait", delegate { return gate.WaitOne(0); }))
                    throw new InvalidOperationException("An exact package handoff owns runtime admission"); }
                catch (AbandonedMutexException) { /* Original operation is still checked by its continuation. */ }
                return gate;
            }
            catch { gate.Dispose(); throw; }
        }

        private static bool ManifestDeclares(string releaseRoot, string relative)
        {
            IEnumerable files = ReadJsonObject(Path.Combine(releaseRoot, "runtime-manifest.json"))["files"] as IEnumerable;
            if (files == null) return false;
            foreach (object value in files)
            {
                Dictionary<string, object> item = value as Dictionary<string, object>;
                if (item != null && RequiredString(item, "path") == relative) return true;
            }
            return false;
        }

        private static void ProbePackageAdmission(string entry, string root)
        {
            ProcessStartInfo start = new ProcessStartInfo();
            start.FileName = FindNodeExecutable();
            start.Arguments = QuoteArgument(entry) + " probe " + QuoteArgument(root);
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.WindowStyle = ProcessWindowStyle.Hidden;
            start.RedirectStandardOutput = true;
            start.EnvironmentVariables["AGENT_HUB_PACKAGE_BOOTSTRAP_HOST_PID"] = Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture);
            start.EnvironmentVariables["AGENT_HUB_PACKAGE_BOOTSTRAP_HOST_STARTED"] = Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture);
            start.EnvironmentVariables["AGENT_HUB_PACKAGE_REPLACEMENT_OUTSIDE_JOBS"] = Environment.GetEnvironmentVariable("AGENT_HUB_PACKAGE_REPLACEMENT_OUTSIDE_JOBS");
            using (Process child = Process.Start(start))
            {
                if (child == null) throw new InvalidOperationException("Package admission readback did not start");
                child.StandardOutput.ReadToEnd();
                child.WaitForExit();
                if (child.ExitCode != 0) throw new InvalidOperationException("Original package operation refuses runtime admission");
            }
        }

        private static int PackageHandoff(string[] args)
        {
            string root = Path.GetFullPath(args[1]);
            string releaseId = args[2], operationId = args[3];
            if (!ReleaseIdPattern.IsMatch(releaseId) || releaseId == "." || releaseId == ".."
                || !Regex.IsMatch(operationId, "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"))
                throw new InvalidOperationException("Invalid package handoff identity");
            int nodePid = Int32.Parse(args[4], CultureInfo.InvariantCulture);
            int hostPid = Int32.Parse(args[5], CultureInfo.InvariantCulture);
            string releaseRoot = Path.Combine(root, "releases", releaseId);
            EnsureDirectoryWithoutReparsePoint(root, "Unsafe package runtime root");
            EnsureDirectoryWithoutReparsePoint(Path.Combine(root, "releases"), "Unsafe releases root");
            EnsureDirectoryWithoutReparsePoint(releaseRoot, "Unsafe package source release");
            VerifyManifest(releaseRoot, releaseId);
            string copyHash = ComputeSha256(Assembly.GetExecutingAssembly().Location);
            if (copyHash != ComputeSha256(Path.Combine(releaseRoot, "AgentHub.RuntimeHost.exe")))
                throw new InvalidOperationException("Package continuation is not the manifested Host");
            string entry = Path.Combine(releaseRoot, "src", "runtime", "runtime-package-handoff.mjs");
            if (!ManifestDeclares(releaseRoot, "src/runtime/runtime-package-handoff.mjs"))
                throw new InvalidOperationException("Package handoff entry is not manifested");
            EnsureRegularFile(entry, "Installed package handoff entry is unavailable");
            return RunPackageCohort(entry, root, operationId, nodePid, hostPid);
        }

        private static int RunPackageObserver(string entry, string root, string operationId, int nodePid, int hostPid)
        {
            Mutex gate = EnterPackageGate(root);
            IntPtr job = IntPtr.Zero;
            try
            {
                bool inherited;
                if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inherited) || inherited)
                    throw new InvalidOperationException("Incoming continuation must be outside every process Job");
                job = OpenJobObject(4 | 8, false, PackageCohortJobName(root, hostPid));
                if (job == IntPtr.Zero) throw new InvalidOperationException("Incoming continuation has no exact old Job");
                using (Process node = Process.GetProcessById(nodePid))
                using (Process host = Process.GetProcessById(hostPid))
                {
                    foreach (IntPtr handle in new IntPtr[] { node.Handle, host.Handle })
                    {
                        bool member;
                        if (!IsProcessInJob(handle, job, out member) || !member)
                            throw new InvalidOperationException("Foreign incoming continuation cohort");
                    }
                    long nodeStarted = node.StartTime.ToUniversalTime().Ticks, hostStarted = host.StartTime.ToUniversalTime().Ticks;
                    if (RunPackageStage(entry, root, operationId, "observe-arm", nodePid, hostPid,
                        nodeStarted, hostStarted, ref gate, job) != 0) return 1;
                    LeaveAcceptanceGate(ref gate);
                    long oldNativeStarted = 0;
                    int observed = RunPackageStage(entry, root, operationId, "observe", nodePid, hostPid,
                        nodeStarted, hostStarted, ref gate, job, joinedOriginal: started => { oldNativeStarted = started; });
                    if (observed == 2) return 0;
                    if (observed != 0) return 1;
                    gate = EnterPackageGate(root);
                    Environment.SetEnvironmentVariable("AGENT_HUB_PACKAGE_OLD_NATIVE_JOINED", "1");
                    int admitted = RunPackageStage(entry, root, operationId, "observe-recover", nodePid, hostPid,
                        nodeStarted, hostStarted, ref gate, job);
                    if (admitted == 2) return 0;
                    if (admitted != 0) return 1;
                    if (oldNativeStarted <= 0) throw new InvalidOperationException("Old native graceful deadline is unbound");
                    long elapsed = Math.Max(0, (DateTime.UtcNow.Ticks - oldNativeStarted) / TimeSpan.TicksPerMillisecond);
                    int remainingGracefulMs = (int)Math.Max(0, 120000 - Math.Min(elapsed, 120000));
                    RetirePackageCohort(job, node, host, () => {
                        if (RunPackageStage(entry, root, operationId, "force-stop", nodePid, hostPid,
                            nodeStarted, hostStarted, ref gate, job) != 0)
                            throw new InvalidOperationException("Incoming original force-stop refused");
                    }, remainingGracefulMs, 45000);
                    if (RunPackageStage(entry, root, operationId, "retired", nodePid, hostPid,
                        nodeStarted, hostStarted, ref gate, job) != 0) return 1;
                    return RunPackageStage(entry, root, operationId, "continue", nodePid, hostPid,
                        nodeStarted, hostStarted, ref gate, job);
                }
            }
            finally
            {
                if (job != IntPtr.Zero) CloseHandle(job);
                LeaveAcceptanceGate(ref gate);
            }
        }

        private static int PackageBootstrap(string[] args)
        {
            string root = Path.GetFullPath(args[1]), package = Path.GetFullPath(args[2]), operationId = args[3];
            if (!Regex.IsMatch(operationId, "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"))
                throw new InvalidOperationException("Invalid package operation identity");
            EnsureDirectoryWithoutReparsePoint(root, "Unsafe old runtime root");
            EnsureDirectoryWithoutReparsePoint(package, "Unsafe package root");
            string payload = Path.Combine(package, "runtime");
            EnsureDirectoryWithoutReparsePoint(payload, "Unsafe public runtime payload");
            Dictionary<string, object> incoming = ReadJsonObject(Path.Combine(payload, "runtime-manifest.json"));
            VerifyManifest(payload, RequiredString(incoming, "releaseId"));
            if (ComputeSha256(Assembly.GetExecutingAssembly().Location) != ComputeSha256(Path.Combine(payload, "AgentHub.RuntimeHost.exe")))
                throw new InvalidOperationException("Bootstrap Host differs from the verified package");
            Dictionary<string, object> pointer = ReadJsonObject(Path.Combine(root, "current.json"));
            string current = RequiredString(pointer, "current");
            if (!ReleaseIdPattern.IsMatch(current) || current == "." || current == "..")
                throw new InvalidOperationException("Unknown old current release");
            string oldRelease = Path.Combine(root, "releases", current);
            EnsureDirectoryWithoutReparsePoint(oldRelease, "Unsafe old release");
            VerifyManifest(oldRelease, current);
            Dictionary<string, object> instance = ReadSharedInstance(Path.Combine(root, "data", "bot.lock"));
            if (!Object.Equals(instance["ready"], true) || RequiredString(instance, "releaseId") != current)
                throw new InvalidOperationException("Legacy update must pin the ready old runtime before the user stops it");
            int nodePid = Convert.ToInt32(instance["pid"], CultureInfo.InvariantCulture);
            int hostPid = ProcessParentId(nodePid);
            if (args[0] == "--package-observe" && (args.Length != 6
                || Int32.Parse(args[4], CultureInfo.InvariantCulture) != nodePid
                || Int32.Parse(args[5], CultureInfo.InvariantCulture) != hostPid))
                throw new InvalidOperationException("Incoming continuation old process identity changed");
            using (Process oldHost = Process.GetProcessById(hostPid))
            {
                StringBuilder image = new StringBuilder(32768); uint length = (uint)image.Capacity;
                if (!QueryFullProcessImageName(oldHost.Handle, 0, image, ref length)
                    || !String.Equals(Path.GetFullPath(image.ToString()), Path.Combine(root, "AgentHub.RuntimeHost.exe"), StringComparison.OrdinalIgnoreCase)
                    || ComputeSha256(image.ToString()) != ComputeSha256(Path.Combine(oldRelease, "AgentHub.RuntimeHost.exe")))
                    throw new InvalidOperationException("Legacy Host is not the exact installed stable owner");
            }
            string entry = Path.Combine(payload, "src", "runtime", "runtime-package-handoff.mjs");
            if (!ManifestDeclares(payload, "src/runtime/runtime-package-handoff.mjs"))
                throw new InvalidOperationException("Package has no declared update entry");
            Environment.SetEnvironmentVariable("AGENT_HUB_PACKAGE_BOOTSTRAP_ROOT", package);
            return args[0] == "--package-observe"
                ? RunPackageObserver(entry, root, operationId, nodePid, hostPid)
                : RunPackageCohort(entry, root, operationId, nodePid, hostPid);
        }

        private static int RunPackageCohort(string entry, string root, string operationId, int nodePid, int hostPid)
        {
            Mutex gate = EnterPackageGate(root);
            IntPtr job = IntPtr.Zero;
            long nodeStarted = 0, hostStarted = 0;
            try
            {
                job = OpenJobObject(4 | 8, false, PackageCohortJobName(root, hostPid));
                if (job == IntPtr.Zero) throw new InvalidOperationException("Original Host job identity is unknown");
                bool continuationInJob;
                if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out continuationInJob) || continuationInJob)
                    throw new InvalidOperationException("Package continuation must be outside every old process job");
                using (Process oldNode = Process.GetProcessById(nodePid))
                using (Process oldHost = Process.GetProcessById(hostPid))
                {
                    foreach (IntPtr process in new IntPtr[] { oldNode.Handle, oldHost.Handle })
                    {
                        bool member;
                        if (!IsProcessInJob(process, job, out member) || !member)
                            throw new InvalidOperationException("Foreign or unknown package cohort");
                    }
                    // Force the handles and birth identities before the old owner
                    // is allowed to release admission. PID reuse cannot replace them.
                    nodeStarted = oldNode.StartTime.ToUniversalTime().Ticks;
                    hostStarted = oldHost.StartTime.ToUniversalTime().Ticks;
                    if (RunPackageStage(entry, root, operationId, "arm", nodePid, hostPid,
                        nodeStarted, hostStarted, ref gate, job) != 0) return 1;
                    RetirePackageCohort(job, oldNode, oldHost, () => {
                        if (RunPackageStage(entry, root, operationId, "force-stop", nodePid, hostPid,
                            nodeStarted, hostStarted, ref gate, job) != 0)
                            throw new InvalidOperationException("Original package force-stop admission refused");
                    }, 120000, 45000);
                }
                if (RunPackageStage(entry, root, operationId, "retired", nodePid, hostPid,
                    nodeStarted, hostStarted, ref gate, job) != 0) return 1;
                return RunPackageStage(entry, root, operationId, "continue", nodePid, hostPid,
                    nodeStarted, hostStarted, ref gate, job);
            }
            catch (Exception error)
            {
                if (job != IntPtr.Zero && gate != null && nodeStarted > 0 && hostStarted > 0)
                {
                    Environment.SetEnvironmentVariable("AGENT_HUB_PACKAGE_NATIVE_FAILURE", error.Message);
                    try { RunPackageStage(entry, root, operationId, "failed", nodePid, hostPid,
                        nodeStarted, hostStarted, ref gate, job); }
                    catch { /* Preserve the original failure; an unrecorded effect stays unknown. */ }
                }
                throw;
            }
            finally
            {
                if (job != IntPtr.Zero) CloseHandle(job);
                LeaveAcceptanceGate(ref gate);
            }
        }

        private static int RunPackageStage(string entry, string root, string operationId, string stage,
            int nodePid, int hostPid, long nodeStarted, long hostStarted, ref Mutex gate, IntPtr originalJob,
            Func<bool> recoveredStopped = null, Action<long> joinedOriginal = null)
        {
            ProcessStartInfo start = new ProcessStartInfo();
            start.FileName = FindNodeExecutable();
            start.Arguments = QuoteArgument(entry) + " " + stage + " " + QuoteArgument(root) + " " + QuoteArgument(operationId);
            start.WorkingDirectory = Path.GetDirectoryName(entry);
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.WindowStyle = ProcessWindowStyle.Hidden;
            start.RedirectStandardInput = true;
            start.RedirectStandardOutput = true;
            start.EnvironmentVariables["AGENT_HUB_PACKAGE_HOST_PID"] = Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture);
            start.EnvironmentVariables["AGENT_HUB_PACKAGE_HOST_STARTED"] = Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture);
            start.EnvironmentVariables["AGENT_HUB_PACKAGE_OLD_NODE_PID"] = nodePid.ToString(CultureInfo.InvariantCulture);
            start.EnvironmentVariables["AGENT_HUB_PACKAGE_OLD_HOST_PID"] = hostPid.ToString(CultureInfo.InvariantCulture);
            start.EnvironmentVariables["AGENT_HUB_PACKAGE_OLD_NODE_STARTED"] = nodeStarted.ToString(CultureInfo.InvariantCulture);
            start.EnvironmentVariables["AGENT_HUB_PACKAGE_OLD_HOST_STARTED"] = hostStarted.ToString(CultureInfo.InvariantCulture);
            bool ownerInJob;
            if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out ownerInJob) || (ownerInJob && stage != "recover-backup"))
                throw new InvalidOperationException("Package stage owner must remain outside every Job");
            start.EnvironmentVariables["AGENT_HUB_PACKAGE_OWNER_OUTSIDE_JOBS"] = "1";
            bool continuing = stage == "continue" || stage == "recover-backup" || stage == "retired";
            start.EnvironmentVariables["AGENT_HUB_PACKAGE_COHORT_RETIRED"] = continuing ? "1" : "0";
            using (Process child = Process.Start(start))
            {
                if (child == null) throw new InvalidOperationException("Package continuation did not start");
                if (stage != "recover-backup") WriteLifetime(root, "package-" + stage + "-start", child.Id, null, false);
                string line;
                bool released = false;
                bool alreadyCompleted = false;
                while ((line = child.StandardOutput.ReadLine()) != null)
                {
                    if (stage == "observe" && line == "AGENT_HUB_PACKAGE_READ_PENDING")
                    {
                        WriteLifetime(root, "package-observer-read-pending", child.Id, null, false);
                        continue;
                    }
                    if ((stage == "observe" || stage == "observe-recover") && line == "AGENT_HUB_PACKAGE_DONE")
                    {
                        alreadyCompleted = true;
                        continue;
                    }
                    if (stage == "observe" && line.StartsWith("AGENT_HUB_PACKAGE_JOIN ", StringComparison.Ordinal))
                    {
                        string[] identity = line.Split(' ');
                        bool joined = identity.Length == 3 && JoinOriginalPackageProcess(identity[1], identity[2]);
                        long originalStarted;
                        if (joined && Int64.TryParse(identity[2], out originalStarted) && joinedOriginal != null)
                            joinedOriginal(originalStarted);
                        child.StandardInput.WriteLine(joined ? "AGENT_HUB_PACKAGE_JOINED" : "AGENT_HUB_PACKAGE_REFUSED");
                        child.StandardInput.Flush();
                        continue;
                    }
                    if (line == "AGENT_HUB_PACKAGE_CHECK_STOPPED")
                    {
                        child.StandardInput.WriteLine(continuing && (recoveredStopped == null ? PackageJobIsEmpty(originalJob) : recoveredStopped())
                            ? "AGENT_HUB_PACKAGE_STOPPED" : "AGENT_HUB_PACKAGE_REFUSED");
                        child.StandardInput.Flush();
                        continue;
                    }
                    if (line == "AGENT_HUB_PACKAGE_LAUNCH")
                    {
                        if (stage != "continue" || released || gate == null
                            || !(recoveredStopped == null ? PackageJobIsEmpty(originalJob) : recoveredStopped()))
                        {
                            child.StandardInput.WriteLine("AGENT_HUB_PACKAGE_REFUSED");
                            child.StandardInput.Flush();
                            continue;
                        }
                        LeaveAcceptanceGate(ref gate);
                        released = true;
                        child.StandardInput.WriteLine("AGENT_HUB_PACKAGE_GATE_RELEASED");
                        child.StandardInput.Flush();
                    }
                }
                child.WaitForExit();
                if (stage != "recover-backup") WriteLifetime(root, "package-" + stage + "-exit", child.Id, child.ExitCode, false);
                return child.ExitCode == 0 && alreadyCompleted ? 2 : child.ExitCode;
            }
        }

        private static bool JoinOriginalPackageProcess(string pidText, string startedText)
        {
            int pid;
            if (!Int32.TryParse(pidText, out pid) || pid <= 0 || pid == Process.GetCurrentProcess().Id) return false;
            IntPtr handle = OpenProcess(0x00100000 | 0x1000, false, (uint)pid);
            if (handle == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87;
            try
            {
                long expected;
                if (!Int64.TryParse(startedText, out expected)) return false;
                using (Process process = Process.GetProcessById(pid))
                {
                    if (process.StartTime.ToUniversalTime().Ticks != expected) return false;
                }
                return WaitForSingleObject(handle, 180000) == 0;
            }
            finally { CloseHandle(handle); }
        }

        private static bool PackageJobIsEmpty(IntPtr job)
        {
            if (job == IntPtr.Zero) return false;
            // ActiveProcesses includes terminated objects until every external
            // reference closes. Only complete membership plus signalled process
            // handles establishes that this retained Job has no live writer.
            HashSet<uint> checkedIds = new HashSet<uint>();
            foreach (uint pid in PackageJobProcessIds(job))
            {
                IntPtr process = OpenProcess(0x00100000 | 0x1000, false, pid);
                if (process == IntPtr.Zero)
                {
                    if (Marshal.GetLastWin32Error() != 87) return false;
                    checkedIds.Add(pid); // Windows reports this member absent.
                    continue;
                }
                try
                {
                    // A terminated object may no longer report active Job
                    // membership. Its signalled handle still proves no writer.
                    if (WaitForSingleObject(process, 0) != 0) return false;
                    checkedIds.Add(pid);
                }
                finally { CloseHandle(process); }
            }
            foreach (uint pid in PackageJobProcessIds(job)) if (!checkedIds.Contains(pid)) return false;
            return true;
        }

        private static uint[] PackageJobProcessIds(IntPtr job)
        {
            int capacity = 16;
            for (;;)
            {
                int bytes = checked(8 + capacity * IntPtr.Size);
                IntPtr buffer = Marshal.AllocHGlobal(bytes);
                try
                {
                    uint returned;
                    bool complete = QueryJobProcessIds(job, 3, buffer, (uint)bytes, out returned);
                    int error = complete ? 0 : Marshal.GetLastWin32Error();
                    if (!complete && error != 234) throw new Win32Exception(error, "Original Job membership is unreadable");
                    uint assigned = unchecked((uint)Marshal.ReadInt32(buffer));
                    uint count = unchecked((uint)Marshal.ReadInt32(buffer, 4));
                    if (!complete || count < assigned || count > capacity)
                    {
                        capacity = checked(Math.Max(capacity * 2, (int)assigned));
                        continue;
                    }
                    uint[] ids = new uint[count];
                    for (int index = 0; index < ids.Length; index++)
                    {
                        long pid = Marshal.ReadIntPtr(buffer, 8 + index * IntPtr.Size).ToInt64();
                        if (pid <= 0 || pid > UInt32.MaxValue) throw new InvalidOperationException("Invalid original Job member identity");
                        ids[index] = (uint)pid;
                    }
                    return ids;
                }
                finally { Marshal.FreeHGlobal(buffer); }
            }
        }

        private static bool WaitPackageCohort(IntPtr job, Process node, Process host, int timeoutMs)
        {
            Stopwatch wait = Stopwatch.StartNew();
            do
            {
                if (WaitForSingleObject(node.Handle, 0) == 0 && WaitForSingleObject(host.Handle, 0) == 0
                    && PackageJobIsEmpty(job)) return true;
                if (wait.ElapsedMilliseconds >= timeoutMs) return false;
                Thread.Sleep(25);
            } while (true);
        }

        private static void RetirePackageCohort(IntPtr job, Process node, Process host,
            Action admitForcedStop, int gracefulMs, int forcedMs)
        {
            foreach (Process process in new Process[] { node, host })
            {
                if (WaitForSingleObject(process.Handle, 0) == 0) continue;
                bool member;
                if (!IsProcessInJob(process.Handle, job, out member) || !member)
                    throw new InvalidOperationException("Foreign package retirement process");
            }
            bool ownJob;
            if (!IsProcessInJob(GetCurrentProcess(), job, out ownJob) || ownJob)
                throw new InvalidOperationException("Package updater belongs to its retiring cohort");
            if (WaitPackageCohort(job, node, host, gracefulMs)) return;
            admitForcedStop(); // Canonical same-original intent precedes termination.
            if (!TerminateJobObject(job, 1)) throw new Win32Exception(Marshal.GetLastWin32Error(), "Owned package forced stop failed");
            if (!WaitPackageCohort(job, node, host, forcedMs))
                throw new InvalidOperationException("Owned package forced retirement remains unknown");
        }

        private static bool RecoveryProcessesClosed(Dictionary<string, object> native)
        {
            foreach (string field in new string[] { "oldNodePid", "oldHostPid", "hostPid", "launcherPid" })
            {
                int pid = Convert.ToInt32(native[field], CultureInfo.InvariantCulture);
                if (pid <= 0) return false;
                try
                {
                    using (Process process = Process.GetProcessById(pid))
                        if (WaitForSingleObject(process.Handle, 0) != 0) return false; // A reused live PID also refuses.
                }
                catch (ArgumentException) { /* Windows reports no such process. */ }
            }
            return true;
        }

        private static int PackageBackupRecovery(string[] args)
        {
            string root = Path.GetFullPath(args[1]), helper = Path.GetFullPath(args[2]);
            string requestFile = Path.GetFullPath(args[3]);
            EnsureRegularFile(requestFile, "Package recovery request is unavailable");
            Dictionary<string, object> request = ReadJsonObject(requestFile);
            if (!String.Equals(Path.GetFullPath(RequiredString(request, "runtimeRoot")), root, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Package recovery runtime differs");
            string operationId = RequiredString(request, "operationId");
            if (!Regex.IsMatch(operationId, "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"))
                throw new InvalidOperationException("Invalid package recovery original");
            EnsureDirectoryWithoutReparsePoint(root, "Unsafe package recovery runtime");
            if (ReadAcceptanceMarker(root) == null)
                throw new InvalidOperationException("Package backup disposition requires its closed acceptance owner");
            EnsureRegularFile(Path.Combine(root, ".agent-hub-release-acceptance.closed"), "Package acceptance is not closed");
            EnsureDirectoryWithoutReparsePoint(helper, "Unsafe package recovery helper");
            Dictionary<string, object> manifest = ReadJsonObject(Path.Combine(helper, "runtime-manifest.json"));
            VerifyManifest(helper, RequiredString(manifest, "releaseId"));
            if (ComputeSha256(Assembly.GetExecutingAssembly().Location) != ComputeSha256(Path.Combine(helper, "AgentHub.RuntimeHost.exe")))
                throw new InvalidOperationException("Package recovery Host differs from its helper manifest");
            string entry = Path.Combine(helper, "src", "runtime", "runtime-package-handoff.mjs");
            if (!ManifestDeclares(helper, "src/runtime/runtime-package-handoff.mjs"))
                throw new InvalidOperationException("Package recovery entry is not manifested");
            Dictionary<string, object> native = request["native"] as Dictionary<string, object>;
            if (native == null) throw new InvalidOperationException("Package recovery native binding is unavailable");
            int nodePid = Convert.ToInt32(native["oldNodePid"], CultureInfo.InvariantCulture);
            int hostPid = Convert.ToInt32(native["oldHostPid"], CultureInfo.InvariantCulture);
            Mutex gate = EnterPackageGate(root);
            IntPtr job = IntPtr.Zero;
            try
            {
                job = OpenJobObject(4, false, PackageCohortJobName(root, hostPid));
                if (job == IntPtr.Zero && Marshal.GetLastWin32Error() != 2)
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Original package job readback is unknown");
                // The canonical owner additionally proves the exact legacy pre-backup
                // refusal. An extant original Job must be empty. No recorded process
                // may remain alive, including a reused PID. Root admission stays held.
                Func<bool> stopped = () => RecoveryProcessesClosed(native) && (job == IntPtr.Zero || PackageJobIsEmpty(job));
                if (!stopped()) throw new InvalidOperationException("Package recovery still has live or unknown owners");
                Environment.SetEnvironmentVariable("AGENT_HUB_PACKAGE_BACKUP_RECOVERY_REQUEST", requestFile);
                Environment.SetEnvironmentVariable("AGENT_HUB_PACKAGE_BACKUP_RECOVERY_SHA256", ComputeSha256(requestFile));
                Environment.SetEnvironmentVariable("AGENT_HUB_PACKAGE_LAUNCHER_PID", Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture));
                return RunPackageStage(entry, root, operationId, "recover-backup", nodePid, hostPid,
                    Convert.ToInt64(native["oldNodeStarted"], CultureInfo.InvariantCulture),
                    Convert.ToInt64(native["oldHostStarted"], CultureInfo.InvariantCulture), ref gate, job, stopped);
            }
            finally
            {
                if (job != IntPtr.Zero) CloseHandle(job);
                LeaveAcceptanceGate(ref gate);
            }
        }

        private static Dictionary<string, object> ReadSharedInstance(string file)
        {
            try
            {
                using (FileStream stream = new FileStream(file, FileMode.Open, FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete))
                {
                    if (stream.Length > 65536) throw new InvalidOperationException();
                    using (StreamReader reader = new StreamReader(stream, new UTF8Encoding(false, true)))
                        return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                }
            }
            catch { throw new InvalidOperationException("Old instance ownership is unreadable"); }
        }

        private static void CheckBootstrapOperator(string root)
        {
            int nodePid = Convert.ToInt32(ReadSharedInstance(Path.Combine(root, "data", "bot.lock"))["pid"], CultureInfo.InvariantCulture);
            int hostPid = ProcessParentId(nodePid);
            IntPtr job = OpenJobObject(4, false, PackageCohortJobName(root, hostPid));
            if (job == IntPtr.Zero) throw new InvalidOperationException("Original job is unavailable");
            try
            {
                bool member;
                if (!IsProcessInJob(GetCurrentProcess(), job, out member) || member)
                    throw new InvalidOperationException("Bootstrap operator belongs to the old Hub cohort");
            }
            finally { CloseHandle(job); }
        }

        private static int StartIndependent(string runtimeRoot)
        {
            // Cold start only. Controlled replacements must remain owned until
            // their exact lock/ready proof, using the direct detached invocation.
            if (!String.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("AGENT_HUB_RESTART_OPERATION_ID")))
                throw new InvalidOperationException("Independent cold start cannot replace a managed restart operation");
            string executable = Assembly.GetExecutingAssembly().Location;
            uint parentPid;
            ProcessInformation child = CreateIndependentProcess(executable, "", runtimeRoot, out parentPid);
            bool inJob;
            if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob)) inJob = true;
            try { WriteLifetime(runtimeRoot, "independent-created", (int)child.ProcessId, null, inJob, parentPid, false); }
            finally { CloseHandle(child.Thread); CloseHandle(child.Process); }
            return 0;
        }

        private static void CheckLocalWindowIdentity(string operation, string release)
        {
            Guid id;
            if (!Guid.TryParseExact(operation, "D", out id)
                || release.Length > 128 || release == "." || release == ".." || !ReleaseIdPattern.IsMatch(release))
                throw new InvalidOperationException("Invalid local window operation or release");
        }

        private static int OpenLocalBrowser(string root)
        {
            using (Process browser = Process.Start(new ProcessStartInfo(WaitForLocalPanel(root)) { UseShellExecute = true })) { }
            return 0;
        }

        private static string WaitForLocalPanel(string root)
        {
            var elapsed = Stopwatch.StartNew();
            bool started = false;
            while (elapsed.ElapsedMilliseconds < 15000)
            {
                string origin = LocalPanelOriginFor(root);
                string entry = origin + "/hub";
                if (!ProbeLocalBrowserEntry(entry, "HEAD", HttpStatusCode.NoContent, "X-Agent-Hub-Panel", "1"))
                {
                    entry = origin + "/open";
                    if (!ProbeLocalBrowserEntry(entry, "GET", HttpStatusCode.SeeOther, "Location", "/"))
                        entry = null;
                }
                if (entry != null) return entry;
                if (!started)
                {
                    StartLocalWindowWebAtStartup(root);
                    started = true;
                }
                Thread.Sleep(150);
            }
            throw new InvalidOperationException("The local Agent Hub management panel did not respond");
        }

        private static string LocalPanelOriginFor(string root)
        {
            return "http://127.0.0.1:" + LocalPanelPort(root).ToString(CultureInfo.InvariantCulture);
        }

        private static int LocalPanelPort(string root)
        {
            var acceptance = ReadAcceptanceMarker(root);
            object value;
            if (acceptance == null || !acceptance.TryGetValue("localWindowPort", out value)) return 47831;
            int port = Convert.ToInt32(value, CultureInfo.InvariantCulture);
            if (port < 1024 || port > 65535 || port == 47831)
                throw new InvalidOperationException("Isolated local window port is invalid");
            return port;
        }

        private static string ReadCurrentRelease(string root)
        {
            string currentFile = Path.Combine(root, "current.json");
            EnsureRegularFile(currentFile, "Agent Hub current.json is missing or unsafe");
            return RequiredString(ReadJsonObject(currentFile), "current");
        }

        private static string InstalledReleaseDirectory(string root, string release)
        {
            if (release == "." || release == ".." || !ReleaseIdPattern.IsMatch(release))
                throw new InvalidOperationException("Agent Hub has no valid current runtime release");
            string releasesRoot = Path.GetFullPath(Path.Combine(root, "releases"));
            EnsureDirectoryWithoutReparsePoint(releasesRoot, "Agent Hub releases directory is missing or unsafe");
            string directory = Path.GetFullPath(Path.Combine(releasesRoot, release));
            string prefix = releasesRoot.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            if (!directory.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Agent Hub runtime release resolves outside releases");
            EnsureDirectoryWithoutReparsePoint(directory, "Agent Hub runtime release is missing or unsafe");
            return directory;
        }

        internal static bool TryOpenChromiumApp(string root, bool requireIndependentOwner = false,
            bool reportFailure = false)
        {
            string directory = VerifyChromiumEntry(root, ReadCurrentRelease(root));
            if (CanStartChromiumPanel(directory) && ManifestDeclares(directory, ChromiumWindowEntry))
                return StartChromiumPanel(root, directory, reportFailure);

            var pointer = ReadJsonObject(Path.Combine(root, "current.json"));
            if (pointer.ContainsKey("localWindowRelease"))
            {
                string retained = VerifyChromiumEntry(root, RequiredString(pointer, "localWindowRelease"));
                if (CanStartChromiumPanel(retained) && ManifestDeclares(retained, ChromiumWindowEntry))
                    return StartChromiumPanel(root, retained, reportFailure);
                if (!CanStartChromiumPanel(directory)) directory = retained;
            }
            if (requireIndependentOwner || !CanStartChromiumPanel(directory)) return false;
            return StartChromiumPanel(root, directory, reportFailure);
        }

        private static string VerifyChromiumEntry(string root, string release)
        {
            string directory = InstalledReleaseDirectory(root, release);
            if (!ManifestDeclares(directory, ChromiumAppEntry)) return null;
            VerifyManifest(directory, release);
            return directory;
        }

        private static ProcessStartInfo ChromiumCommand(string root, string directory, bool panel = false)
        {
            bool independent = panel && ManifestDeclares(directory, ChromiumWindowEntry);
            string entry = independent ? ChromiumWindowEntry : panel ? ChromiumPanelEntry : ChromiumAppEntry;
            var start = new ProcessStartInfo(FindNodeExecutable(),
                QuoteArgument(Path.Combine(directory, entry)) + " " + QuoteArgument(root)
                + (independent ? " " + LocalPanelOriginFor(root) : ""));
            start.WorkingDirectory = directory;
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            return start;
        }

        private static string ChromiumPanelJob(string root)
        {
            return AcceptanceObjectName(Path.GetDirectoryName(StableHostImage(root))) + ".chromium-panel";
        }

        private static string ChromiumPanelOpenEvent(string root, Guid attempt)
        {
            return ChromiumPanelJob(root) + ".open-" + attempt.ToString("N");
        }

        private static bool CanStartChromiumPanel(string directory)
        {
            return directory != null && ManifestDeclares(directory, ChromiumPanelEntry)
                && ManifestDeclares(directory, "AgentHub.RuntimeHost.exe");
        }

        private static bool StartChromiumPanel(string root, string directory, bool reportFailure)
        {
            Guid attempt = Guid.NewGuid();
            using (var opened = new EventWaitHandle(false, EventResetMode.ManualReset, ChromiumPanelOpenEvent(root, attempt)))
            {
                string executable = Path.Combine(directory, "AgentHub.RuntimeHost.exe");
                string arguments = " --chromium-panel-worker " + QuoteArgument(root) + " " + QuoteArgument(Path.GetFileName(directory))
                    + " " + attempt.ToString("N");
                bool inherited;
                if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inherited))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                ProcessInformation worker;
                if (inherited)
                {
                    uint parent;
                    try { worker = CreateIndependentProcess(executable, arguments, directory, out parent); }
                    catch (IndependentProcessCreationRefusedException error)
                    {
                        if (reportFailure) throw;
                        WriteFailure(root, error);
                        return false;
                    }
                }
                else
                {
                    StartupInfo startup = new StartupInfo();
                    startup.Size = (uint)Marshal.SizeOf(typeof(StartupInfo));
                    if (!CreateProcess(executable, new StringBuilder(QuoteArgument(executable) + arguments),
                        IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, directory, ref startup, out worker))
                    {
                        var error = new Win32Exception(Marshal.GetLastWin32Error(), "Chromium panel worker creation failed");
                        if (reportFailure) throw error;
                        WriteFailure(root, error);
                        return false;
                    }
                }
                // Wait failures and timeouts are separate from creation refusal:
                // the exact child can still open a window.
                try
                {
                    bool confirmed = WaitForChromiumPanelOpen(opened, worker.Process);
                    if (!confirmed && reportFailure)
                        throw ChromiumPanelExit(root, worker.Process, attempt);
                    return confirmed;
                }
                finally { CloseHandle(worker.Thread); CloseHandle(worker.Process); }
            }
        }

        private static Exception ChromiumPanelExit(string root, IntPtr worker, Guid attempt)
        {
            uint code;
            string reason = "The Agent Hub window worker exited before confirming an open window";
            if (GetExitCodeProcess(worker, out code))
                reason += " (exit " + code.ToString(CultureInfo.InvariantCulture) + ")";
            string failure = Path.Combine(root, "chromium-window", "last-failure.json");
            try
            {
                EnsurePathWithoutReparsePoints(root, failure);
                EnsureRegularFile(failure, "Chromium window failure report is unavailable");
                using (var reader = new StreamReader(failure, Encoding.UTF8))
                {
                    var buffer = new char[1024];
                    int count = reader.ReadBlock(buffer, 0, buffer.Length);
                    if (count > 0 && count < buffer.Length)
                    {
                        var report = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(new string(buffer, 0, count));
                        string stage = RequiredString(report, "stage"), cause = RequiredString(report, "code");
                        if (RequiredString(report, "attempt") == attempt.ToString("N")
                            && Regex.IsMatch(stage, "\\A[a-z][a-z0-9-]{0,31}\\z", RegexOptions.CultureInvariant)
                            && Regex.IsMatch(cause, "\\A[A-Z0-9_]{2,64}\\z", RegexOptions.CultureInvariant))
                            reason += ": " + stage + " / " + cause;
                    }
                }
            }
            catch (Exception) { /* The observed native exit remains the reason if no matching report is readable. */ }
            return new InvalidOperationException(reason + ".");
        }

        private static bool WaitForChromiumPanelOpen(EventWaitHandle opened, IntPtr worker)
        {
            uint result = WaitForMultipleObjects(2, new IntPtr[] { opened.SafeWaitHandle.DangerousGetHandle(), worker },
                false, ChromiumPanelOpenTimeout);
            if (result == 0) return true;
            if (result == 1) return false;
            if (result == 258) throw new TimeoutException("The Chromium panel did not confirm its window");
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        private static int OpenChromiumPanel(string root, string directory, EventWaitHandle opened, Guid attempt)
        {
            string name = ChromiumPanelJob(root);
            bool independent = ManifestDeclares(directory, ChromiumWindowEntry);
            using (var gate = new Mutex(false, name + ".owner"))
            using (var panelReady = new EventWaitHandle(false, EventResetMode.ManualReset, name + ".ready"))
            {
                int result;
                // Serialize shortcut handoff until the same owner mutex is acquired.
                // Competing clicks can then only start one replacement.
                using (var activation = new Mutex(false, name + ".activate"))
                {
                    if (!WaitForChromiumPanelOwner(activation)) return 2;
                    try
                    {
                        try { result = WaitHandle.WaitAny(new WaitHandle[] { gate, panelReady }, ChromiumPanelOpenTimeout); }
                        catch (AbandonedMutexException) { result = 0; }
                        if (result == 1)
                        {
                            bool retiring;
                            if (!ActivateChromiumPanel(root, name, independent, out retiring)) return 2;
                            if (retiring)
                            {
                                if (!WaitForChromiumPanelOwner(gate)) return 2;
                                result = 0;
                            }
                        }
                    }
                    finally { activation.ReleaseMutex(); }
                }
                if (result == 1)
                {
                    if (independent)
                    {
                        var refresh = ChromiumCommand(root, directory, true);
                        refresh.Arguments = QuoteArgument(Path.Combine(directory, ChromiumWindowEntry))
                            + " " + QuoteArgument(root) + " --refresh";
                        refresh.EnvironmentVariables["AGENT_HUB_CHROMIUM_OPEN_ATTEMPT"] = attempt.ToString("N");
                        using (Process refreshProcess = Process.Start(refresh))
                        {
                            if (!refreshProcess.WaitForExit(45000)) return 2;
                            if (refreshProcess.ExitCode != 0) return refreshProcess.ExitCode;
                        }
                    }
                    opened.Set();
                    return 0;
                }
                if (result != 0) return 2;
                IntPtr job = IntPtr.Zero;
                try
                {
                    panelReady.Reset();
                    // The management server is independent of the window Job.
                    if (independent) StartLocalWindowWebAtStartup(root);
                    else WaitForLocalPanel(root);
                    job = CreateRuntimeJob(name);
                    var command = ChromiumCommand(root, directory, true);
                    command.EnvironmentVariables["AGENT_HUB_LAUNCHER"] = Path.Combine(root, "AgentHub.RuntimeHost.exe");
                    command.EnvironmentVariables["AGENT_HUB_CHROMIUM_OPEN_ATTEMPT"] = attempt.ToString("N");
                    command.RedirectStandardOutput = true;
                    using (Process host = Process.Start(command))
                    {
                        string state = host.StandardOutput.ReadLine();
                        if (state == "chromium-panel-ready")
                        {
                            panelReady.Set();
                            opened.Set();
                        }
                        else if (state == "hub-ready") opened.Set();
                        host.WaitForExit();
                        if (host.ExitCode != 0) return host.ExitCode;
                        if (state != "chromium-panel-ready" && state != "hub-ready") return 2;
                    }
                    return 0;
                }
                finally
                {
                    panelReady.Reset();
                    if (job != IntPtr.Zero) CloseHandle(job);
                    gate.ReleaseMutex();
                }
            }
        }

        private static bool WaitForChromiumPanelOwner(Mutex gate)
        {
            try { return gate.WaitOne(ChromiumPanelOpenTimeout); }
            catch (AbandonedMutexException) { return true; }
        }

        private static bool ChromiumWindowOwnsRelease(string root, string release)
        {
            string imagePath = Path.Combine(InstalledReleaseDirectory(root, release), "AgentHub.RuntimeHost.exe");
            IntPtr job = OpenJobObject(4, false, ChromiumPanelJob(root));
            if (job == IntPtr.Zero)
            {
                int error = Marshal.GetLastWin32Error();
                if (error == 2) return false;
                throw new Win32Exception(error);
            }
            try
            {
                foreach (uint pid in PackageJobProcessIds(job))
                {
                    IntPtr process = OpenProcess(0x1000 | 0x100000, false, pid);
                    if (process == IntPtr.Zero)
                    {
                        int error = Marshal.GetLastWin32Error();
                        if (error == 87) continue; // Exited since the Job was enumerated.
                        throw new Win32Exception(error);
                    }
                    try
                    {
                        bool belongs;
                        if (!IsProcessInJob(process, job, out belongs))
                            throw new Win32Exception(Marshal.GetLastWin32Error());
                        if (belongs && WaitForSingleObject(process, 0) == 258
                            && String.Equals(ProcessImage(process), imagePath, StringComparison.OrdinalIgnoreCase)) return true;
                    }
                    finally { CloseHandle(process); }
                }
                return false;
            }
            finally { CloseHandle(job); }
        }

        private static bool ActivateChromiumPanel(string root, string name, bool independent, out bool retiring)
        {
            retiring = false;
            IntPtr job = OpenJobObject(4, false, name);
            if (job == IntPtr.Zero) return false;
            try
            {
                foreach (uint pid in PackageJobProcessIds(job))
                {
                    try
                    {
                        using (Process process = Process.GetProcessById((int)pid))
                        {
                            IntPtr window = OwnedChromiumWindow(process, job);
                            if (window == IntPtr.Zero) continue;
                            if (independent && IsLegacyChromiumPanel(root, job, process))
                            {
                                // The legacy private Playwright pipe cannot be transferred.
                                // Its own worker closes the browser before releasing the mutex.
                                retiring = process.CloseMainWindow();
                                return retiring;
                            }
                            if (IsIconic(window)) ShowWindowAsync(window, 9);
                            SetForegroundWindow(window);
                            return true;
                        }
                    }
                    catch (ArgumentException) { } // The window ended during enumeration.
                }
                return false;
            }
            finally { CloseHandle(job); }
        }

        private static bool IsLegacyChromiumPanel(string root, IntPtr job, Process browser)
        {
            try
            {
                using (Process node = Process.GetProcessById(ProcessParentId(browser.Id)))
                using (Process host = Process.GetProcessById(ProcessParentId(node.Id)))
                {
                    bool member;
                    if (!IsProcessInJob(node.Handle, job, out member) || !member
                        || !IsProcessInJob(host.Handle, job, out member) || !member
                        || host.StartTime > node.StartTime || node.StartTime > browser.StartTime) return false;
                    string[] hostArgs = PanelProcessArguments(host.Handle);
                    string[] nodeArgs = PanelProcessArguments(node.Handle);
                    if (hostArgs == null || hostArgs.Length != 5 || hostArgs[1] != "--chromium-panel-worker"
                        || !String.Equals(Path.GetFullPath(hostArgs[2]), root, StringComparison.OrdinalIgnoreCase)
                        || nodeArgs == null || nodeArgs.Length != 3
                        || !String.Equals(Path.GetFullPath(nodeArgs[2]), root, StringComparison.OrdinalIgnoreCase)) return false;
                    string directory = InstalledReleaseDirectory(root, hostArgs[3]);
                    return String.Equals(ProcessImage(host.Handle), Path.Combine(directory, "AgentHub.RuntimeHost.exe"),
                            StringComparison.OrdinalIgnoreCase)
                        && String.Equals(Path.GetFullPath(nodeArgs[1]), Path.GetFullPath(Path.Combine(directory, ChromiumPanelEntry)),
                            StringComparison.OrdinalIgnoreCase)
                        && !ManifestDeclares(directory, ChromiumWindowEntry)
                        && ProcessParentId(browser.Id) == node.Id && ProcessParentId(node.Id) == host.Id;
                }
            }
            catch (ArgumentException) { return false; }
            catch (InvalidOperationException) { return false; }
            catch (Win32Exception) { return false; }
            catch (IOException) { return false; }
        }

        private static void CloseChromiumPanel(string root)
        {
            IntPtr job = IntPtr.Zero;
            try
            {
                job = OpenJobObject(4 | 8, false, ChromiumPanelJob(root));
                if (job == IntPtr.Zero) return;
                // Only the fallback Chromium wrapper and its descendants belong
                // here. The local management server is in a separate process.
                if (!TerminateJobObject(job, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            catch (Exception error) { WriteFailure(root, error); }
            finally { if (job != IntPtr.Zero) CloseHandle(job); }
        }

        private static IntPtr OwnedChromiumWindow(Process browser, IntPtr job)
        {
            try
            {
                bool member;
                if (!String.Equals(browser.ProcessName, "chrome", StringComparison.OrdinalIgnoreCase) ||
                    !IsProcessInJob(browser.Handle, job, out member) || !member) return IntPtr.Zero;
                IntPtr window = browser.MainWindowHandle;
                uint owner;
                var name = new StringBuilder(64);
                return GetWindowThreadProcessId(window, out owner) != 0 && owner == (uint)browser.Id &&
                    GetClassName(window, name, name.Capacity) != 0 && name.ToString() == "Chrome_WidgetWin_1" ? window : IntPtr.Zero;
            }
            catch (InvalidOperationException) { return IntPtr.Zero; }
            catch (Win32Exception) { return IntPtr.Zero; }
        }

        private static int BrandChromiumApp(string root, string target, bool panel)
        {
            int pid, hostPid = 0;
            if (!Int32.TryParse(target, out pid) || pid <= 0) return 2;
            if (!panel && (!Int32.TryParse(Environment.GetEnvironmentVariable("AGENT_HUB_HOST_PID"), out hostPid) || hostPid <= 0)) return 2;
            IntPtr job = OpenJobObject(4, false, panel ? ChromiumPanelJob(root) : PackageCohortJobName(root, hostPid));
            if (job == IntPtr.Zero) return 2;
            try
            {
                using (Process browser = Process.GetProcessById(pid))
                {
                    bool callerInJob;
                    if (!IsProcessInJob(GetCurrentProcess(), job, out callerInJob) || !callerInJob) return 2;
                    IntPtr window = OwnedChromiumWindow(browser, job);
                    if (window == IntPtr.Zero) return 2;

                    var iid = typeof(WindowPropertyStore).GUID;
                    WindowPropertyStore store;
                    SHGetPropertyStoreForWindow(window, ref iid, out store);
                    string host = Assembly.GetExecutingAssembly().Location;
                    try
                    {
                        SetWindowAppProperty(store, 2, QuoteArgument(host) + " --open-chromium-app");
                        SetWindowAppProperty(store, 3, host + ChromiumWindowIconResource);
                        SetWindowAppProperty(store, 4, "Agent Hub");
                        SetWindowAppProperty(store, 5, AppUserModelId + ".Chromium");
                        store.Commit();
                    }
                    finally { Marshal.FinalReleaseComObject(store); }
                    if (!panel) CloseChromiumPanel(root);
                    return 0;
                }
            }
            finally { CloseHandle(job); }
        }

        private static void SetWindowAppProperty(WindowPropertyStore store, uint id, string text)
        {
            var key = new WindowPropertyKey { Format = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), Id = id };
            var value = new WindowPropertyValue { Type = 31, Text = Marshal.StringToCoTaskMemUni(text) };
            try { store.SetValue(ref key, ref value); }
            finally { Marshal.FreeCoTaskMem(value.Text); }
        }

        private static bool ProbeLocalBrowserEntry(string url, string method, HttpStatusCode status, string header, string value)
        {
            try
            {
                var probe = (HttpWebRequest)WebRequest.Create(url);
                probe.Method = method;
                probe.Proxy = null;
                probe.AllowAutoRedirect = false;
                probe.Timeout = 500;
                using (var response = (HttpWebResponse)probe.GetResponse())
                    return response.StatusCode == status && response.Headers[header] == value;
            }
            catch (WebException error)
            {
                if (error.Response != null) error.Response.Dispose();
                return false;
            }
        }

        private static void StartLocalWindowWebAtStartup(string root)
        {
            try
            {
                var pointer = ReadJsonObject(Path.Combine(root, "current.json"));
                string release = RequiredString(pointer, pointer.ContainsKey("localWindowRelease") ? "localWindowRelease" : "current");
                CheckLocalWindowIdentity(Guid.Empty.ToString("D"), release);
                if (!ManifestDeclares(Path.Combine(root, "releases", release), "src/composition/local-window-web/panel-server.mjs")) return;
                var start = new ProcessStartInfo(StableHostImage(root), "--local-window-web");
                start.WorkingDirectory = root;
                start.UseShellExecute = false;
                start.CreateNoWindow = true;
                using (Process child = Process.Start(start)) { }
            }
            catch (Exception error) { WriteFailure(root, error); }
        }

        private static int OpenLocalWindowWeb(string root)
        {
            bool inherited;
            if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inherited))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (inherited)
            {
                uint parent;
                ProcessInformation child = CreateIndependentProcess(Assembly.GetExecutingAssembly().Location,
                    " --local-window-web", root, out parent);
                CloseHandle(child.Thread);
                CloseHandle(child.Process);
                return 0;
            }
            using (var gate = LocalWindowPanelGate(root))
            {
                bool held;
                try { held = gate.WaitOne(0); } catch (AbandonedMutexException) { held = true; }
                if (!held) return 0;
                try { return RunLocalWindowWeb(root); }
                finally { gate.ReleaseMutex(); }
            }
        }

        private static Mutex LocalWindowPanelGate(string root)
        {
            return new Mutex(false, AcceptanceObjectName(Path.GetDirectoryName(StableHostImage(root))) + ".local-window-web");
        }

        private static string[] PanelProcessArguments(IntPtr process)
        {
            const int processCommandLine = 60;
            uint size;
            NtQueryInformationProcess(process, processCommandLine, IntPtr.Zero, 0, out size);
            if (size == 0 || size > 131072) return null;
            IntPtr body = Marshal.AllocHGlobal(checked((int)size));
            try
            {
                uint used;
                if (NtQueryInformationProcess(process, processCommandLine, body, size, out used) != 0) return null;
                var text = Marshal.PtrToStringUni(Marshal.ReadIntPtr(body, IntPtr.Size),
                    unchecked((ushort)Marshal.ReadInt16(body)) / 2);
                int count;
                IntPtr argv = CommandLineToArgvW(text, out count);
                if (argv == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
                try
                {
                    var arguments = new string[count];
                    for (int i = 0; i < count; i++) arguments[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * IntPtr.Size));
                    return arguments;
                }
                finally { LocalFree(argv); }
            }
            finally { Marshal.FreeHGlobal(body); }
        }

        private static long PanelProcessBirth(IntPtr process)
        {
            long born, exit, kernel, user;
            if (!GetProcessTimes(process, out born, out exit, out kernel, out user))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            return born;
        }

        private static void CheckPanelUpgrade(string root, string operation, string release, IntPtr panel)
        {
            var pointer = ReadJsonObject(Path.Combine(root, "current.json"));
            if (RequiredString(pointer, "current") != release || RequiredString(pointer, "localWindowRelease") != release)
                throw new InvalidOperationException("The selected Hub or panel pin changed during panel upgrade");
            var receipt = ReadJsonObject(LocalWindowReceipt(root, operation, ".json"));
            var instance = ReadSharedInstance(Path.Combine(root, "data", "bot.lock"));
            string action = RequiredString(receipt, "action");
            if (RequiredString(receipt, "id") != operation || (action != "launch-branch" && action != "launch-branch-after-turns")
                || RequiredString(receipt, "phase") != "ready" || RequiredString(receipt, "release") != release
                || RequiredString(instance, "releaseId") != release || RequiredString(instance, "localStartOperationId") != operation
                || !Object.Equals(instance["ready"], true))
                throw new InvalidOperationException("The original branch launch does not own the Ready Hub");
            int currentNode = Convert.ToInt32(instance["pid"], CultureInfo.InvariantCulture);
            int hostPid = Int32.Parse(File.ReadAllText(LocalWindowReceipt(root, operation, ".launched")), CultureInfo.InvariantCulture);
            using (Process node = Process.GetProcessById(currentNode))
            using (Process host = Process.GetProcessById(hostPid))
            {
                IntPtr job = OpenJobObject(4, false, PackageCohortJobName(root, hostPid));
                try
                {
                    VerifyLocalWindowCohort(root, node, host, job);
                    if (!OwnsLocalWindowLaunch(root, operation, release, instance, host) || node.HasExited || host.HasExited)
                        throw new InvalidOperationException("The original branch launch lost its Ready process");
                    bool inHubJob;
                    if (panel != IntPtr.Zero && (!IsProcessInJob(panel, job, out inHubJob) || inHubJob))
                        throw new InvalidOperationException("The old panel Node is not independent from the Ready Hub Job");
                }
                finally { if (job != IntPtr.Zero) CloseHandle(job); }
            }
        }

        private static int UpgradeLocalWindowPanel(string root, string operation, string release, string previous)
        {
            CheckLocalWindowIdentity(operation, release);
            CheckLocalWindowIdentity(operation, previous);
            if (release == previous) throw new InvalidOperationException("Invalid independent panel upgrade");
            Mutex packageGate = EnterPackageGate(root);
            IntPtr owner = IntPtr.Zero, panel = IntPtr.Zero;
            try
            {
                CheckPanelUpgrade(root, operation, release, IntPtr.Zero);
                string stable = StableHostImage(root);
                string entry = Path.Combine(root, "releases", previous, "src", "composition", "local-window-web", "panel-server.mjs");
                foreach (Process node in Process.GetProcessesByName("node"))
                using (node)
                {
                    IntPtr child = OpenProcess(0x1000 | 0x100000 | 1, false, (uint)node.Id);
                    if (child == IntPtr.Zero) continue;
                    try
                    {
                        var argv = PanelProcessArguments(child);
                        if (argv == null || argv.Length < 2
                            || !String.Equals(argv[1].Replace('/', '\\'), entry, StringComparison.OrdinalIgnoreCase)) continue;
                        if (panel != IntPtr.Zero) throw new InvalidOperationException("Independent panel owner is ambiguous");
                        int parent = ProcessParentId(node.Id);
                        owner = OpenProcess(0x1000 | 0x100000, false, (uint)parent);
                        if (owner == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
                        string image = ProcessImage(owner);
                        var hostArgs = PanelProcessArguments(owner);
                        if (hostArgs == null || hostArgs.Length != 2
                            || (hostArgs[1] != "--local-window-web" && hostArgs[1] != "--local-window"))
                            throw new InvalidOperationException("The old panel wrapper has a different launch mode");
                        if (!String.Equals(image, stable, StringComparison.OrdinalIgnoreCase)
                            && (!String.Equals(Path.GetDirectoryName(image), Path.GetDirectoryName(stable), StringComparison.OrdinalIgnoreCase)
                                || !Regex.IsMatch(Path.GetFileName(image), @"^\.stable-runtime-replaced-[a-f0-9-]{36}\.exe$", RegexOptions.IgnoreCase)))
                            throw new InvalidOperationException("The old panel wrapper image is outside the runtime installation");
                        if (WaitForSingleObject(owner, 0) != 258 || WaitForSingleObject(child, 0) != 258
                            || PanelProcessBirth(owner) > PanelProcessBirth(child) || ProcessParentId(node.Id) != parent)
                            throw new InvalidOperationException("The old panel wrapper or Node process changed");
                        if (ProcessLogonIdentity(owner) != ProcessLogonIdentity(GetCurrentProcess())
                            || ProcessLogonIdentity(owner) != ProcessLogonIdentity(child))
                            throw new InvalidOperationException("The old panel and current Hub belong to different Windows logons");
                        bool ownerJob;
                        if (!IsProcessInJob(owner, IntPtr.Zero, out ownerJob) || ownerJob)
                            throw new InvalidOperationException("The old panel wrapper Job is not independent");
                        panel = child;
                        child = IntPtr.Zero;
                    }
                    finally { if (child != IntPtr.Zero) CloseHandle(child); }
                }
                if (panel == IntPtr.Zero)
                {
                    using (var gate = LocalWindowPanelGate(root))
                    {
                        bool acquired;
                        try { acquired = gate.WaitOne(0); } catch (AbandonedMutexException) { acquired = true; }
                        if (!acquired) throw new InvalidOperationException("The current independent panel owner is unproved");
                        gate.ReleaseMutex();
                    }
                    return 0;
                }
                CheckPanelUpgrade(root, operation, release, panel);
                if (!TerminateProcess(panel, 0) && WaitForSingleObject(panel, 0) != 0)
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                if (WaitForSingleObject(panel, 5000) != 0 || WaitForSingleObject(owner, 5000) != 0)
                    throw new InvalidOperationException("The original independent panel did not exit");
                return 0;
            }
            finally
            {
                if (panel != IntPtr.Zero) CloseHandle(panel);
                if (owner != IntPtr.Zero) CloseHandle(owner);
                LeaveAcceptanceGate(ref packageGate);
            }
        }

        private static int RunLocalWindowWeb(string root)
        {
            Dictionary<string, object> pointer = ReadJsonObject(Path.Combine(root, "current.json"));
            string release = RequiredString(pointer, pointer.ContainsKey("localWindowRelease") ? "localWindowRelease" : "current");
            CheckLocalWindowIdentity(Guid.Empty.ToString("D"), release);
            string directory = Path.Combine(root, "releases", release);
            const string relative = "src/composition/local-window-web/panel-server.mjs";
            VerifyManifest(directory, release, root);
            if (!ManifestDeclares(directory, relative))
                throw new InvalidOperationException("The installed package has no emergency web panel");
            var start = new ProcessStartInfo(FindNodeExecutable(), QuoteArgument(Path.Combine(directory, relative))
                + " " + LocalPanelPort(root).ToString(CultureInfo.InvariantCulture));
            start.WorkingDirectory = directory;
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.EnvironmentVariables.Remove("AGENT_HUB_RESTART_OPERATION_ID");
            start.EnvironmentVariables.Remove("AGENT_HUB_PACKAGE_LAUNCH_TOKEN");
            start.EnvironmentVariables["AGENT_HUB_RUNTIME_ROOT"] = root;
            start.EnvironmentVariables["AGENT_HUB_LOCAL_WINDOW_HELPER"] = Path.Combine(directory, "AgentHub.RuntimeHost.exe");
            using (Process child = Process.Start(start))
            {
                child.WaitForExit();
                return child.ExitCode;
            }
        }

        private static int RetireFromLocalWindow(string root, string[] args, bool interruptedLaunch = false)
        {
            string original = args[1], release = args[2], instanceToken = args[4];
            CheckLocalWindowIdentity(original, release);
            int nodePid;
            Guid token;
            if (!Int32.TryParse(args[3], NumberStyles.None, CultureInfo.InvariantCulture, out nodePid)
                || nodePid < 0 || (nodePid != 0 && !Guid.TryParseExact(instanceToken, "D", out token)))
                throw new InvalidOperationException("Invalid original Hub instance");
            Mutex gate = EnterPackageGate(root);
            IntPtr job = IntPtr.Zero;
            string retirement = interruptedLaunch ? ".launch-retire" : ".retire";
            try
            {
                string originalFile = Path.Combine(root, "data", "bot.lock");
                if (RequiredString(ReadJsonObject(Path.Combine(root, "current.json")), "current") != release
                    || File.Exists(LocalWindowReceipt(root, original, retirement + "-canceled")))
                    throw new InvalidOperationException("The selected Hub instance changed or retirement was canceled");
                if (nodePid == 0)
                {
                    if (File.Exists(originalFile) && LocalWindowProcessIsLive(
                        Convert.ToInt32(ReadSharedInstance(originalFile)["pid"], CultureInfo.InvariantCulture)))
                        throw new InvalidOperationException("An installed Hub instance is still live");
                    EnsureNoLocalWindowCohort(root);
                    if (interruptedLaunch) return 1;
                    WriteLocalWindowReceipt(root, original, retirement + "d",
                        new JavaScriptSerializer().Serialize(new { original, release }));
                    return 0;
                }
                Dictionary<string, object> instance = ReadSharedInstance(originalFile);
                if (RequiredString(instance, "instanceToken") != instanceToken
                    || RequiredString(instance, "releaseId") != release
                    || Convert.ToInt32(instance["pid"], CultureInfo.InvariantCulture) != nodePid)
                    throw new InvalidOperationException("The selected Hub instance changed");
                int hostPid = ProcessParentId(nodePid);
                using (Process node = Process.GetProcessById(nodePid))
                using (Process host = Process.GetProcessById(hostPid))
                {
                    job = OpenJobObject(4 | 8, false, PackageCohortJobName(root, hostPid));
                    if (job == IntPtr.Zero)
                        throw new InvalidOperationException("The installed Host Job is unavailable");
                    VerifyLocalWindowCohort(root, node, host, job);
                    if (interruptedLaunch && !OwnsLocalWindowLaunch(root, original, release, instance, host)) return 1;
                    if (RequiredString(ReadSharedInstance(originalFile), "instanceToken") != instanceToken)
                        throw new InvalidOperationException("The selected Hub instance changed before retirement");
                    Directory.CreateDirectory(Path.Combine(root, "data", "local-window"));
                    string intent = LocalWindowReceipt(root, original, retirement);
                    using (var receipt = new FileStream(intent, FileMode.CreateNew, FileAccess.Write, FileShare.Read))
                    {
                        byte[] bytes = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(new {
                            original, release, instanceToken, nodePid, hostPid,
                            nodeStarted = node.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture),
                            hostStarted = host.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture)
                        }));
                        receipt.Write(bytes, 0, bytes.Length);
                        receipt.Flush(true);
                    }
                    Environment.SetEnvironmentVariable("AGENT_HUB_LOCAL_START_OPERATION_ID", original);
                    WriteLifetime(root, "local-window-retire", nodePid, null, false);
                    RetirePackageCohort(job, node, host, delegate { }, 0, 45000);
                    WriteLocalWindowReceipt(root, original, retirement + "d",
                        new JavaScriptSerializer().Serialize(new { original, release }));
                    WriteLifetime(root, "local-window-retired", nodePid, null, false);
                    return 0;
                }
            }
            finally
            {
                if (job != IntPtr.Zero) CloseHandle(job);
                LeaveAcceptanceGate(ref gate);
            }
        }

        private static bool OwnsLocalWindowLaunch(string root, string id, string release,
            Dictionary<string, object> instance, Process host)
        {
            var admitted = ReadJsonObject(LocalWindowReceipt(root, id, ".launching"));
            int launchedPid;
            if (RequiredString(admitted, "original") != id || RequiredString(admitted, "release") != release
                || admitted["error"] != null
                || !Int32.TryParse(File.ReadAllText(LocalWindowReceipt(root, id, ".launched")), out launchedPid)
                || launchedPid != host.Id) return false;
            object token;
            if (instance.TryGetValue("localStartOperationId", out token) && token != null) return Object.Equals(token, id);
            string file = LocalWindowReceipt(root, id, ".legacy-pointer");
            if (!File.Exists(file)) return false;
            var legacy = ReadJsonObject(file);
            return RequiredString(legacy, "original") == id && RequiredString(legacy, "release") == release
                && Convert.ToInt32(legacy["hostPid"], CultureInfo.InvariantCulture) == host.Id
                && RequiredString(legacy, "hostStarted") == host.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture);
        }

        private static bool LocalWindowProcessIsLive(int pid)
        {
            if (pid <= 0) throw new InvalidOperationException("Invalid local process identity");
            IntPtr process = OpenProcess(0x00100000, false, (uint)pid);
            if (process == IntPtr.Zero)
            {
                int error = Marshal.GetLastWin32Error();
                if (error == 87) return false;
                throw new Win32Exception(error, "Local process state is unavailable");
            }
            try
            {
                uint state = WaitForSingleObject(process, 0);
                if (state == 0 || state == 258) return state == 258;
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Local process state is unavailable");
            }
            finally { CloseHandle(process); }
        }

        private static void VerifyLocalWindowCohort(string root, Process node, Process host, IntPtr job)
        {
            bool childMember, hostMember, ownMember;
            if (job == IntPtr.Zero || !IsProcessInJob(node.Handle, job, out childMember) || !childMember
                || !IsProcessInJob(host.Handle, job, out hostMember) || !hostMember)
                throw new InvalidOperationException("The selected Node and Host are not both in the installed Job");
            if (!IsProcessInJob(GetCurrentProcess(), job, out ownMember) || ownMember)
                throw new InvalidOperationException("The emergency worker belongs to the selected Hub Job");
            if (ProcessSecurityContext(host.Handle) != ProcessSecurityContext(GetCurrentProcess())
                || !String.Equals(ProcessImage(host.Handle), StableHostImage(root), StringComparison.OrdinalIgnoreCase)
                || node.StartTime < host.StartTime || ProcessParentId(node.Id) != host.Id)
                throw new InvalidOperationException("The selected Host image, owner or parent no longer matches");
        }

        private static void EnsureNoLocalWindowCohort(string root)
        {
            string stable = StableHostImage(root);
            foreach (Process process in Process.GetProcessesByName("AgentHub.RuntimeHost"))
            {
                using (process)
                {
                    if (process.HasExited || !String.Equals(ProcessImage(process.Handle), stable, StringComparison.OrdinalIgnoreCase)) continue;
                    IntPtr job = OpenJobObject(4, false, PackageCohortJobName(root, process.Id));
                    if (job == IntPtr.Zero)
                    {
                        if (Marshal.GetLastWin32Error() == 2) continue;
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot inspect an installed Hub Job");
                    }
                    try { if (!PackageJobIsEmpty(job)) throw new InvalidOperationException("Another installed Hub cohort is still live"); }
                    finally { CloseHandle(job); }
                }
            }
        }

        private static int DispatchLocalWindowWorker(string root, string[] args, string[] workerArguments)
        {
            bool inherited;
            if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inherited))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (!inherited) return RunLocalWindowWorker(root, workerArguments);
            uint parent;
            ProcessInformation child = CreateIndependentProcess(Assembly.GetExecutingAssembly().Location,
                " " + String.Join(" ", Array.ConvertAll(args, QuoteArgument)), root, out parent);
            try
            {
                uint exit;
                if (WaitForSingleObject(child.Process, 50000) != 0 || !GetExitCodeProcess(child.Process, out exit))
                    throw new InvalidOperationException("Independent emergency worker outcome is unconfirmed");
                return unchecked((int)exit);
            }
            finally { CloseHandle(child.Thread); CloseHandle(child.Process); }
        }

        private static string ProcessImage(IntPtr handle)
        {
            var image = new StringBuilder(32768);
            uint length = (uint)image.Capacity;
            if (!QueryFullProcessImageName(handle, 0, image, ref length))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Process image is unavailable");
            return Path.GetFullPath(image.ToString());
        }

        private static string StableHostImage(string root)
        {
            using (var file = new FileStream(Path.Combine(root, "AgentHub.RuntimeHost.exe"), FileMode.Open,
                FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                return FinalPathOfFileHandle(file.SafeFileHandle.DangerousGetHandle()).Substring(4);
        }

        private static string FinalPathOfFileHandle(IntPtr handle)
        {
            var name = new StringBuilder(32768);
            uint length = GetFinalPathNameByHandle(handle, name, (uint)name.Capacity, 0);
            if (length == 0 || length >= name.Capacity)
                throw new Win32Exception(Marshal.GetLastWin32Error());
            return name.ToString();
        }

        private static string LegacyPointerFileIdentity(IntPtr file)
        {
            NativeFileInformation info;
            if (!GetFileInformationByHandle(file, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return String.Format(CultureInfo.InvariantCulture, "{0:x8}:{1:x8}{2:x8}", info.Volume, info.IndexHigh, info.IndexLow);
        }

        private static bool IsLegacyPointerGuard(IntPtr file, Dictionary<string, object> guard)
        {
            uint type = GetFileType(file);
            if (type == 0)
            {
                int error = Marshal.GetLastWin32Error();
                // The handle was just duplicated into this process. Win32 also
                // reports INVALID_HANDLE for non-file objects such as Events.
                if (error == 0 || error == 6) return false;
                throw new Win32Exception(error);
            }
            if (type != 1 || LegacyPointerFileIdentity(file) != RequiredString(guard, "fileIdentity")) return false;
            long position;
            if (!SetFilePointerEx(file, 0, out position, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return position.ToString(CultureInfo.InvariantCulture) == RequiredString(guard, "position");
        }

        private static void ReleaseLegacyPointerGuard(string root, string original, string release, Process host)
        {
            string record = LocalWindowReceipt(root, original, ".legacy-pointer");
            if (!File.Exists(record)) return;
            var guard = ReadJsonObject(record);
            if (RequiredString(guard, "original") != original || RequiredString(guard, "release") != release
                || Convert.ToInt32(guard["hostPid"], CultureInfo.InvariantCulture) != host.Id
                || RequiredString(guard, "hostStarted") != host.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture))
                throw new InvalidOperationException("The legacy pointer owner changed");
            IntPtr inherited = new IntPtr(Int64.Parse(RequiredString(guard, "handle"), CultureInfo.InvariantCulture));
            IntPtr local = GetCurrentProcess();
            string intent = LocalWindowReceipt(root, original, ".legacy-pointer-releasing");
            string consumed = LocalWindowReceipt(root, original, ".legacy-pointer-consumed");
            bool releasing = File.Exists(intent);
            if (releasing && File.ReadAllText(intent) != release)
                throw new InvalidOperationException("The legacy pointer release intent changed");
            IntPtr pinned;
            if (!DuplicateHandle(host.Handle, inherited, local, out pinned, 0, false, 2))
            {
                int error = Marshal.GetLastWin32Error();
                if (!releasing || error != 6) throw new Win32Exception(error);
            }
            else
            {
                try
                {
                    if (IsLegacyPointerGuard(pinned, guard))
                    {
                        using (var pointer = File.OpenRead(Path.Combine(root, "current.json")))
                        {
                            IntPtr current = pointer.SafeFileHandle.DangerousGetHandle();
                            if (LegacyPointerFileIdentity(current) != RequiredString(guard, "fileIdentity")
                                || !String.Equals(FinalPathOfFileHandle(pinned), FinalPathOfFileHandle(current), StringComparison.OrdinalIgnoreCase))
                                throw new InvalidOperationException("The retained handle belongs to a different pointer");
                        }
                        if (!releasing) WriteLocalWindowReceipt(root, original, ".legacy-pointer-releasing", release);
                        IntPtr closed;
                        if (!DuplicateHandle(host.Handle, inherited, local, out closed, 0, false, 3))
                            throw new Win32Exception(Marshal.GetLastWin32Error());
                        CloseHandle(closed);
                    }
                    else if (!releasing) throw new InvalidOperationException("The retained pointer handle changed before release");
                }
                finally { CloseHandle(pinned); }
            }
            File.Move(record, consumed);
        }

        private static int RunLocalWindowWorker(string root, string[] args)
        {
            if (args.Length == 4 && args[0] == "--local-window-panel-upgrade")
                return UpgradeLocalWindowPanel(root, args[1], args[2], args[3]);
            if (args.Length == 5 && args[0] == "--local-window-retire") return RetireFromLocalWindow(root, args);
            if (args.Length == 5 && args[0] == "--local-window-retire-launch") return RetireFromLocalWindow(root, args, true);
            if (args.Length == 3 && args[0] == "--local-window-launch") return LaunchFromLocalWindow(root, args[1], args[2]);
            if ((args.Length == 3 || (args.Length == 4 && args[3] == "resume"))
                && (args[0] == "--local-window-retirement-status" || args[0] == "--local-window-launch-retirement-status"))
                return LocalWindowRetirementStatus(root, args[1], args[2],
                    args[0] == "--local-window-retirement-status" ? ".retire" : ".launch-retire", args.Length == 4);
            if (args.Length == 5 && args[0] == "--local-window-superseded")
                return LocalWindowSuperseded(root, args[1], args[2], args[3], args[4]);
            if (args.Length == 3 && args[0] == "--local-window-cancel-unstarted")
            {
                CheckLocalWindowIdentity(args[1], args[2]);
                TryRefuseUnstartedLocalLaunch(root, args[1], args[2], "The interrupted operation never acquired native launch admission");
                return 0;
            }
            if (args.Length == 5 && args[0] == "--local-window-parent")
            {
                CheckLocalWindowIdentity(args[3], args[4]);
                int nodePid, hostPid;
                if (!Int32.TryParse(args[1], out nodePid) || nodePid <= 0 || !Int32.TryParse(args[2], out hostPid) || hostPid <= 0)
                    throw new InvalidOperationException("Invalid local window Ready evidence");
                using (Process host = Process.GetProcessById(hostPid))
                {
                    if (ProcessParentId(nodePid) != hostPid || !String.Equals(ProcessImage(host.Handle),
                        StableHostImage(root), StringComparison.OrdinalIgnoreCase))
                        throw new InvalidOperationException("Ready process belongs to a different Host");
                    Dictionary<string, object> instance = ReadSharedInstance(Path.Combine(root, "data", "bot.lock"));
                    if (Convert.ToInt32(instance["pid"], CultureInfo.InvariantCulture) != nodePid
                        || RequiredString(instance, "releaseId") != args[4]
                        || !Object.Equals(instance["ready"], true))
                        throw new InvalidOperationException("Ready process lost custody before pointer release");
                    Mutex gate = EnterPackageGate(root);
                    try { ReleaseLegacyPointerGuard(root, args[3], args[4], host); }
                    finally { LeaveAcceptanceGate(ref gate); }
                }
                return 0;
            }
            throw new InvalidOperationException("Unsupported local window worker action");
        }

        private static int LocalWindowRetirementStatus(string root, string id, string release, string retirement, bool resume)
        {
            CheckLocalWindowIdentity(id, release);
            Mutex gate = EnterPackageGate(root);
            try
            {
                string completed = LocalWindowReceipt(root, id, retirement + "d");
                if (File.Exists(completed))
                {
                    var evidence = ReadJsonObject(completed);
                    return RequiredString(evidence, "original") == id && RequiredString(evidence, "release") == release ? 0 : 1;
                }
                string file = LocalWindowReceipt(root, id, retirement);
                if (!File.Exists(file))
                {
                    string cancel = LocalWindowReceipt(root, id, retirement + "-canceled");
                    if (!File.Exists(cancel)) WriteLocalWindowReceipt(root, id, ".retire-canceled",
                        new JavaScriptSerializer().Serialize(new { original = id, release }));
                    return 2;
                }
                var intent = ReadSharedInstance(file);
                if (RequiredString(intent, "original") != id || RequiredString(intent, "release") != release) return 1;
                int nodePid = Convert.ToInt32(intent["nodePid"], CultureInfo.InvariantCulture);
                int hostPid = Convert.ToInt32(intent["hostPid"], CultureInfo.InvariantCulture);
                bool nodeAlive = LocalWindowProcessIsLive(nodePid), hostAlive = LocalWindowProcessIsLive(hostPid);
                if (nodeAlive || hostAlive)
                {
                    if (!resume || !nodeAlive || !hostAlive) return 1;
                    using (Process node = Process.GetProcessById(nodePid))
                    using (Process host = Process.GetProcessById(hostPid))
                    {
                        if (RequiredString(intent, "nodeStarted") != node.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture)
                            || RequiredString(intent, "hostStarted") != host.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture)) return 1;
                        string lockFile = Path.Combine(root, "data", "bot.lock");
                        var instance = ReadSharedInstance(lockFile);
                        string token = RequiredString(intent, "instanceToken");
                        if (RequiredString(instance, "instanceToken") != token || RequiredString(instance, "releaseId") != release
                            || Convert.ToInt32(instance["pid"], CultureInfo.InvariantCulture) != nodePid
                            || RequiredString(ReadJsonObject(Path.Combine(root, "current.json")), "current") != release) return 1;
                        IntPtr currentJob = OpenJobObject(4 | 8, false, PackageCohortJobName(root, hostPid));
                        try
                        {
                            VerifyLocalWindowCohort(root, node, host, currentJob);
                            if (retirement == ".launch-retire" && !OwnsLocalWindowLaunch(root, id, release, instance, host)) return 1;
                            if (RequiredString(ReadSharedInstance(lockFile), "instanceToken") != token) return 1;
                            Environment.SetEnvironmentVariable("AGENT_HUB_LOCAL_START_OPERATION_ID", id);
                            WriteLifetime(root, "local-window-retire-resume", nodePid, null, false);
                            RetirePackageCohort(currentJob, node, host, delegate { }, 0, 45000);
                        }
                        finally { if (currentJob != IntPtr.Zero) CloseHandle(currentJob); }
                    }
                }
                IntPtr job = OpenJobObject(4, false, PackageCohortJobName(root, hostPid));
                if (job == IntPtr.Zero && Marshal.GetLastWin32Error() != 2) return 1;
                try { if (job != IntPtr.Zero && !PackageJobIsEmpty(job)) return 1; }
                finally { if (job != IntPtr.Zero) CloseHandle(job); }
                WriteLocalWindowReceipt(root, id, retirement + "d", new JavaScriptSerializer().Serialize(new { original = id, release }));
                return 0;
            }
            finally { LeaveAcceptanceGate(ref gate); }
        }

        private static int LocalWindowSuperseded(string root, string id, string release, string node, string token)
        {
            CheckLocalWindowIdentity(id, release);
            int nodePid, oldHost;
            if (!Int32.TryParse(node, NumberStyles.None, CultureInfo.InvariantCulture, out nodePid) || nodePid <= 0
                || !Int32.TryParse(File.ReadAllText(LocalWindowReceipt(root, id, ".launched")), out oldHost) || oldHost <= 0)
                return 1;
            Mutex gate = EnterPackageGate(root);
            try
            {
                var admitted = ReadJsonObject(LocalWindowReceipt(root, id, ".launching"));
                if (RequiredString(admitted, "original") != id || RequiredString(admitted, "release") != release
                    || admitted["error"] != null || LocalWindowProcessIsLive(oldHost)) return 1;
                IntPtr oldJob = OpenJobObject(4, false, PackageCohortJobName(root, oldHost));
                if (oldJob == IntPtr.Zero && Marshal.GetLastWin32Error() != 2) return 1;
                try { if (oldJob != IntPtr.Zero && !PackageJobIsEmpty(oldJob)) return 1; }
                finally { if (oldJob != IntPtr.Zero) CloseHandle(oldJob); }
                string lockFile = Path.Combine(root, "data", "bot.lock");
                var instance = ReadSharedInstance(lockFile);
                var pointer = ReadJsonObject(Path.Combine(root, "current.json"));
                if (RequiredString(instance, "instanceToken") != token || !Object.Equals(instance["ready"], true)
                    || RequiredString(instance, "releaseId") != RequiredString(pointer, "current")
                    || Convert.ToInt32(instance["pid"], CultureInfo.InvariantCulture) != nodePid) return 1;
                using (Process current = Process.GetProcessById(nodePid))
                using (Process host = Process.GetProcessById(ProcessParentId(nodePid)))
                {
                    IntPtr job = OpenJobObject(4, false, PackageCohortJobName(root, host.Id));
                    try { VerifyLocalWindowCohort(root, current, host, job); }
                    finally { if (job != IntPtr.Zero) CloseHandle(job); }
                    if (RequiredString(ReadSharedInstance(lockFile), "instanceToken") != token) return 1;
                }
                return 0;
            }
            finally { LeaveAcceptanceGate(ref gate); }
        }

        private static string LocalWindowReceipt(string root, string original, string suffix)
        {
            return Path.Combine(root, "data", "local-window", original + suffix);
        }

        private static void ReserveLocalWindowLaunch(string root, string original, string release, string error = null)
        {
            WriteLocalWindowReceipt(root, original, ".launching", new JavaScriptSerializer().Serialize(new { original, release, error }));
        }

        private static void TryRefuseUnstartedLocalLaunch(string root, string original, string release, string error)
        {
            // Compete for the same reservation as the launcher. An absent receipt
            // alone proves nothing: the original helper could still be alive.
            try { ReserveLocalWindowLaunch(root, original, release, error); }
            catch (IOException) { return; }
        }

        private static int LaunchFromLocalWindow(string root, string original, string release)
        {
            CheckLocalWindowIdentity(original, release);
            // This worker creates its own local launch. A Hub that opened the
            // panel can still carry the identity of an earlier replacement.
            Environment.SetEnvironmentVariable("AGENT_HUB_RESTART_OPERATION_ID", null);
            Environment.SetEnvironmentVariable("AGENT_HUB_PACKAGE_LAUNCH_TOKEN", null);
            Mutex gate = null;
            try
            {
                gate = EnterPackageGate(root);
                if (RequiredString(ReadJsonObject(Path.Combine(root, "current.json")), "current") != release)
                    throw new InvalidOperationException("The selected release changed");
                EnsureNoLocalWindowCohort(root);
                string releaseDirectory = Path.Combine(root, "releases", release);
                bool supportsIdentity = ManifestDeclares(releaseDirectory, "src/composition/local-window-web/panel-server.mjs")
                    || ManifestDeclares(releaseDirectory, "src/composition/local-window-control-stdio.mjs");
                string pointerFile = Path.Combine(root, "current.json");
                using (FileStream pointerGuard = supportsIdentity ? null :
                    new FileStream(pointerFile, FileMode.Open, FileAccess.Read, FileShare.Read))
                {
                    if (pointerGuard != null && RequiredString(ReadJsonObject(pointerFile), "current") != release)
                        throw new InvalidOperationException("The selected release changed before pointer pinning");
                    uint parent;
                    ReserveLocalWindowLaunch(root, original, release);
                    ProcessInformation child;
                    try
                    {
                        child = CreateIndependentProcessCore(Path.Combine(root, "AgentHub.RuntimeHost.exe"),
                            supportsIdentity ? " --local-window-entry " + QuoteArgument(original) + " " + QuoteArgument(release) : "",
                            root, out parent, delegate(ProcessInformation prepared) {
                                if (pointerGuard != null)
                                    PinLegacyPointerInChild(root, original, release, prepared, pointerGuard.SafeFileHandle.DangerousGetHandle());
                                WriteLocalWindowReceipt(root, original, ".launched", prepared.ProcessId.ToString(CultureInfo.InvariantCulture));
                                LeaveAcceptanceGate(ref gate);
                            });
                    }
                    catch (Exception error)
                    {
                        if (!(error is SuspendedChildCleanupUnknownException))
                            WriteLocalWindowReceipt(root, original, ".refused", new JavaScriptSerializer().Serialize(new {
                                original, release, error = error.Message
                            }));
                        throw;
                    }
                    CloseHandle(child.Thread);
                    CloseHandle(child.Process);
                }
                return 0;
            }
            catch (Exception error)
            {
                TryRefuseUnstartedLocalLaunch(root, original, release, error.Message);
                throw;
            }
            finally { LeaveAcceptanceGate(ref gate); }
        }

        private static void PinLegacyPointerInChild(string root, string original, string release,
            ProcessInformation prepared, IntPtr file)
        {
            // A legacy entry reads plain current.json itself. The suspended
            // child owns a duplicate of the share-denying handle across Resume,
            // even if the panel and its worker disappear.
            // Duplicates share the kernel file object's offset. A newly opened
            // handle for this same file has a different offset even if Windows
            // recycles its numeric slot after an interrupted release.
            long nonce = (BitConverter.ToInt64(Guid.NewGuid().ToByteArray(), 0) & 0x3FFFFFFFFFFFFFFFL) | 0x4000000000000000L;
            long position;
            if (!SetFilePointerEx(file, nonce, out position, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
            IntPtr inherited;
            if (!DuplicateHandle(GetCurrentProcess(), file, prepared.Process, out inherited, 0, false, 2))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            using (Process process = Process.GetProcessById((int)prepared.ProcessId))
                WriteLocalWindowReceipt(root, original, ".legacy-pointer", new JavaScriptSerializer().Serialize(new {
                    original, release, hostPid = prepared.ProcessId,
                    hostStarted = process.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture),
                    handle = inherited.ToInt64().ToString(CultureInfo.InvariantCulture),
                    fileIdentity = LegacyPointerFileIdentity(file),
                    position = position.ToString(CultureInfo.InvariantCulture)
                }));
        }

        private static void WriteLocalWindowReceipt(string root, string original, string suffix, string value)
        {
            string receipt = LocalWindowReceipt(root, original, suffix);
            Directory.CreateDirectory(Path.GetDirectoryName(receipt));
            string staging = receipt + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                using (var output = new FileStream(staging, FileMode.CreateNew, FileAccess.Write, FileShare.Read))
                {
                    byte[] data = Encoding.UTF8.GetBytes(value);
                    output.Write(data, 0, data.Length);
                    output.Flush(true);
                }
                File.Move(staging, receipt);
            }
            finally { try { File.Delete(staging); } catch (IOException) { } }
        }

        // The old owner retains this pipe-connected launcher until its existing
        // exact ready proof commits, or until native cleanup has proved zero.
        // Only the newly created suspended child is assigned to this fresh Job.
        private static string ReplacementEntryPipeName(int launcher, string nonce)
        {
            return "IIITYRAELIII.AgentHub.Replacement." + launcher.ToString(CultureInfo.InvariantCulture) + "." + nonce;
        }

        private static void VerifyOwnedReplacementEntry(string[] args)
        {
            int launcher;
            Guid operation, nonce;
            string original = Environment.GetEnvironmentVariable("AGENT_HUB_RESTART_OPERATION_ID");
            if (!Int32.TryParse(args[1], out launcher) || launcher <= 0
                || !Guid.TryParse(args[2], out operation) || args[2] != original
                || !Guid.TryParseExact(args[3], "N", out nonce))
                throw new InvalidOperationException("Replacement Host has invalid owned entry identity");
            IntPtr owner = OpenProcess(0x00100000 | 0x1000, false, (uint)launcher);
            IntPtr job = OpenJobObject(4, false, "Local\\IIITYRAELIII.AgentHub." + Process.GetCurrentProcess().Id);
            try
            {
                bool member;
                if (job == IntPtr.Zero || !IsProcessInJob(GetCurrentProcess(), job, out member) || !member)
                    throw new InvalidOperationException("Replacement Host is not in its exact new owned Job");
                if (owner == IntPtr.Zero || WaitForSingleObject(owner, 0) != 258)
                    throw new InvalidOperationException("Replacement Host owned launcher is not live");
                StringBuilder image = new StringBuilder(32768), currentImage = new StringBuilder(32768);
                uint length = (uint)image.Capacity, currentLength = (uint)currentImage.Capacity;
                // Compare both live images through the same native owner. CLR's
                // Assembly.Location can retain a supported relocation junction
                // spelling while Windows returns its physical target here.
                if (!QueryFullProcessImageName(owner, 0, image, ref length)
                    || !QueryFullProcessImageName(GetCurrentProcess(), 0, currentImage, ref currentLength)
                    || !String.Equals(Path.GetFullPath(image.ToString()), Path.GetFullPath(currentImage.ToString()), StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Replacement Host owned launcher image differs");
                if (ProcessSecurityContext(owner) != ProcessSecurityContext(GetCurrentProcess()))
                    throw new InvalidOperationException("Replacement Host owned launcher security context differs");
                // The server exists before CreateProcess. Never wait for an absent/forged issuer.
                using (var pipe = new NamedPipeClientStream(".", ReplacementEntryPipeName(launcher, args[3]), PipeDirection.InOut))
                {
                    pipe.Connect(0);
                    uint server;
                    if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out server)
                        || server != (uint)launcher || WaitForSingleObject(owner, 0) != 258)
                        throw new InvalidOperationException("Replacement Host has a foreign owned entry issuer");
                    using (var reader = new StreamReader(pipe, new UTF8Encoding(false)))
                    {
                        StringBuilder proof = new StringBuilder();
                        for (int value; proof.Length <= 128 && (value = reader.Read()) >= 0 && value != '\n'; ) proof.Append((char)value);
                        string expected = "AGENT_HUB_REPLACEMENT_OWNED " + original + " " + Process.GetCurrentProcess().Id;
                        if (proof.Length > 128 || proof.ToString().TrimEnd('\r') != expected
                            || !IsProcessInJob(GetCurrentProcess(), job, out member) || !member)
                            throw new InvalidOperationException("Replacement Host owned entry proof changed");
                    }
                }
            }
            finally
            {
                if (job != IntPtr.Zero) CloseHandle(job);
                if (owner != IntPtr.Zero) CloseHandle(owner);
            }
        }

        private static int StartOwnedReplacement(string runtimeRoot)
        {
            string operation = Environment.GetEnvironmentVariable("AGENT_HUB_RESTART_OPERATION_ID");
            Guid parsed;
            if (!Guid.TryParse(operation, out parsed))
                throw new InvalidOperationException("Managed replacement requires its restart operation identity");
            ProcessInformation child = new ProcessInformation();
            IntPtr job = IntPtr.Zero;
            bool committed = false;
            bool cleanupUnknown = false;
            try
            {
                int launcher = Process.GetCurrentProcess().Id;
                string nonce = Guid.NewGuid().ToString("N");
                uint parentPid;
                using (var entry = new NamedPipeServerStream(ReplacementEntryPipeName(launcher, nonce),
                    PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous))
                {
                string entryArguments = " --replacement-owned-entry " + launcher + " " + operation + " " + nonce;
                child = CreateIndependentProcessCore(Assembly.GetExecutingAssembly().Location, entryArguments, runtimeRoot,
                    out parentPid, delegate(ProcessInformation suspended) {
                        AssignOwnedAcceptanceChild(runtimeRoot, suspended);
                        IntPtr created = CreateJobObject(IntPtr.Zero, "Local\\IIITYRAELIII.AgentHub." + suspended.ProcessId);
                        int error = Marshal.GetLastWin32Error();
                        if (created == IntPtr.Zero) throw new Win32Exception(error);
                        if (error == 183)
                        {
                            CloseHandle(created);
                            throw new InvalidOperationException("Replacement Job name already exists; no fresh ownership");
                        }
                        job = created;
                        if (!AssignProcessToJobObject(job, suspended.Process))
                            throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot own suspended replacement Job");
                    });
                IAsyncResult connection = entry.BeginWaitForConnection(null, null);
                using (WaitHandle connected = connection.AsyncWaitHandle)
                {
                    while (!connected.WaitOne(20))
                        if (WaitForSingleObject(child.Process, 0) != 258)
                            throw new InvalidOperationException("Replacement Host exited before owned entry proof");
                    entry.EndWaitForConnection(connection);
                }
                uint peer; bool childMember;
                if (!GetNamedPipeClientProcessId(entry.SafePipeHandle.DangerousGetHandle(), out peer)
                    || peer != child.ProcessId || WaitForSingleObject(child.Process, 0) != 258
                    || !IsProcessInJob(child.Process, job, out childMember) || !childMember)
                    throw new InvalidOperationException("Replacement entry is not the exact newly created Host");
                using (var writer = new StreamWriter(entry, new UTF8Encoding(false)))
                {
                    writer.WriteLine("AGENT_HUB_REPLACEMENT_OWNED " + operation + " " + child.ProcessId);
                    writer.Flush();
                }
                }
                bool inherited;
                if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inherited)) inherited = true;
                WriteLifetime(runtimeRoot, "replacement-created", (int)child.ProcessId, null, inherited, parentPid, true);
                Console.WriteLine(new JavaScriptSerializer().Serialize(new {
                    kind = "agent-hub-owned-replacement-v1", operationId = operation, hostPid = child.ProcessId
                }));
                Console.Out.Flush();
                // Read a bounded control line. EOF/invalid input is abort, never
                // a detached successful launch or permission for another start.
                StringBuilder command = new StringBuilder();
                for (int value; command.Length <= 128 && (value = Console.Read()) >= 0 && value != '\n'; )
                    command.Append((char)value);
                string prefix = "AGENT_HUB_REPLACEMENT_READY ";
                int nodePid;
                if (command.Length <= 128 && command.ToString().StartsWith(prefix, StringComparison.Ordinal)
                    && Int32.TryParse(command.ToString().Substring(prefix.Length), out nodePid) && nodePid > 0)
                {
                    IntPtr node = OpenProcess(0x00100000 | 0x1000, false, (uint)nodePid);
                    try
                    {
                        bool member;
                        if (node == IntPtr.Zero || WaitForSingleObject(child.Process, 0) != 258
                            || WaitForSingleObject(node, 0) != 258
                            || !IsProcessInJob(node, job, out member) || !member)
                            throw new InvalidOperationException("Ready Node does not belong to the exact new replacement Job");
                        committed = true;
                        Console.WriteLine("AGENT_HUB_REPLACEMENT_COMMITTED");
                        Console.Out.Flush();
                    }
                    finally { if (node != IntPtr.Zero) CloseHandle(node); }
                }
            }
            catch (SuspendedChildCleanupUnknownException)
            {
                cleanupUnknown = true;
                throw;
            }
            finally
            {
                try
                {
                    if (!committed && !cleanupUnknown && job == IntPtr.Zero && child.Process == IntPtr.Zero)
                    {
                        // No child ran. A suspended child, if created, was joined by its creator.
                        bool inJob;
                        if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob)) inJob = true;
                        WriteLifetime(runtimeRoot, "replacement-refused-before-resume", 0, 1, inJob);
                        Console.WriteLine(new JavaScriptSerializer().Serialize(new {
                            kind = "agent-hub-owned-replacement-refused-v1", operationId = operation
                        }));
                        Console.Out.Flush();
                    }
                    if (!committed && job != IntPtr.Zero)
                    {
                        if (!TerminateJobObject(job, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());
                        DateTime deadline = DateTime.UtcNow.AddSeconds(10);
                        for (;;)
                        {
                            JobAccounting accounting;
                            if (!QueryInformationJobObject(job, 1, out accounting,
                                (uint)Marshal.SizeOf(typeof(JobAccounting)), IntPtr.Zero))
                                throw new Win32Exception(Marshal.GetLastWin32Error());
                            if (accounting.ActiveProcesses == 0) break;
                            if (DateTime.UtcNow >= deadline) throw new InvalidOperationException("Owned replacement cleanup remains unknown");
                            Thread.Sleep(20);
                        }
                        Console.WriteLine("AGENT_HUB_REPLACEMENT_ABORTED");
                        Console.Out.Flush();
                    }
                }
                finally
                {
                    if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
                    if (child.Process != IntPtr.Zero) CloseHandle(child.Process);
                    if (job != IntPtr.Zero) CloseHandle(job);
                }
            }
            return 0;
        }

        private static T MeasureStartup<T>(string root, string stage, string kind, Func<T> work)
        {
            bool inJob;
            if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob)) inJob = true;
            WriteLifetime(root, stage, 0, null, inJob, null, null, 0, kind, "started");
            Stopwatch clock = Stopwatch.StartNew();
            bool completed = false;
            try { T value = work(); completed = true; return value; }
            finally { WriteLifetime(root, stage, 0, null, inJob, null, null,
                clock.Elapsed.TotalMilliseconds, kind, completed ? "succeeded" : "failed"); }
        }

        private static void MeasureStartup(string root, string stage, string kind, Action work)
        {
            MeasureStartup(root, stage, kind, delegate { work(); return true; });
        }

        private static void WriteLifetime(string runtimeRoot, string stage, int childPid, int? exitCode, bool inJob,
            uint? externalParentPid = null, bool? childInJobBeforeResume = null,
            double? elapsedMs = null, string workKind = null, string outcome = null,
            Dictionary<string, int> counts = null)
        {
            try
            {
                string directory = Path.Combine(runtimeRoot, "data");
                Directory.CreateDirectory(directory);
                var record = new Dictionary<string, object> {
                    { "at", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) },
                    { "stage", stage }, { "hostPid", Process.GetCurrentProcess().Id },
                    { "childPid", childPid }, { "exitCode", exitCode }, { "hostInJob", inJob }
                };
                if (externalParentPid.HasValue) record["externalParentPid"] = externalParentPid.Value;
                if (childInJobBeforeResume.HasValue) record["childInJobBeforeResume"] = childInJobBeforeResume.Value;
                if (elapsedMs.HasValue) record["elapsedMs"] = elapsedMs.Value;
                if (workKind != null) record["workKind"] = workKind;
                if (outcome != null) record["outcome"] = outcome;
                if (counts != null) record["counts"] = counts;
                Guid operation;
                string original = Environment.GetEnvironmentVariable("AGENT_HUB_RESTART_OPERATION_ID");
                if (String.IsNullOrEmpty(original)) original = Environment.GetEnvironmentVariable("AGENT_HUB_LOCAL_START_OPERATION_ID");
                if (String.IsNullOrEmpty(original)) original = Environment.GetEnvironmentVariable("AGENT_HUB_STARTUP_PRESENTATION_ID");
                if (Guid.TryParse(original, out operation) || (!String.IsNullOrEmpty(original)
                    && Regex.IsMatch(original, "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", RegexOptions.CultureInvariant)))
                    record["operationId"] = original;
                File.AppendAllText(Path.Combine(directory, "runtime-host-lifetime.jsonl"),
                    new JavaScriptSerializer().Serialize(record) + Environment.NewLine, new UTF8Encoding(false));
            }
            catch { /* Diagnostics must not change runtime ownership or outcome. */ }
        }

        // WMI replacement does not inherit the caller's environment. Persist the
        // opt-in in the isolated root so every generation receives the same
        // empty provider homes and cannot inherit production config overrides.
        private static Dictionary<string, object> ReadAcceptanceMarker(string runtimeRoot)
        {
            string markerFile = Path.Combine(runtimeRoot, ".agent-hub-release-acceptance.json");
            if (!File.Exists(markerFile)) return null;
            EnsurePathWithoutReparsePoints(runtimeRoot, markerFile);
            Dictionary<string, object> marker = ReadJsonObject(markerFile);
            object version;
            object ownerRoot;
            object id;
            if (!marker.TryGetValue("schemaVersion", out version) || Convert.ToInt32(version) != 1
                || !marker.TryGetValue("root", out ownerRoot)
                || !String.Equals(Path.GetFullPath(Convert.ToString(ownerRoot)), Path.GetFullPath(runtimeRoot), StringComparison.OrdinalIgnoreCase)
                || !marker.TryGetValue("id", out id) || String.IsNullOrWhiteSpace(Convert.ToString(id)))
            {
                throw new InvalidOperationException("Release acceptance root identity mismatch");
            }
            string productionRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AgentHub");
            if (String.Equals(Path.GetFullPath(runtimeRoot), Path.GetFullPath(productionRoot), StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("Release acceptance cannot use the production root");
            }
            return marker;
        }

        private static void EnsureAcceptanceDirectory(string directory)
        {
            for (DirectoryInfo current = new DirectoryInfo(directory); current != null; current = current.Parent)
                EnsureDirectoryWithoutReparsePoint(current.FullName, "Recording acceptance directory contains a reparse point or is missing");
        }

        private static void EnsureAcceptanceFile(string root, string file)
        {
            string prefix = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            if (!Path.GetFullPath(file).StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("Recording acceptance file escapes its root");
            EnsureAcceptanceDirectory(Path.GetDirectoryName(file));
            EnsureRegularFile(file, "Recording acceptance file is missing or contains a reparse point");
        }

        private static Dictionary<string, object> ReadVerifiedAcceptanceJson(string root, string file, string expectedHash)
        {
            if (!Regex.IsMatch(expectedHash, "^[a-f0-9]{64}$", RegexOptions.CultureInvariant)) throw new InvalidOperationException("Invalid recording acceptance hash");
            EnsureAcceptanceFile(root, file);
            byte[] bytes = File.ReadAllBytes(file);
            using (SHA256 sha = SHA256.Create())
            {
                string actual = BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
                if (actual != expectedHash) throw new InvalidOperationException("Recording acceptance hash mismatch: " + Path.GetFileName(file));
            }
            JavaScriptSerializer serializer = new JavaScriptSerializer();
            serializer.MaxJsonLength = Int32.MaxValue;
            Dictionary<string, object> value = serializer.DeserializeObject(Encoding.UTF8.GetString(bytes)) as Dictionary<string, object>;
            if (value == null) throw new InvalidOperationException("Invalid recording acceptance JSON object");
            return value;
        }

        private static void ApplyReleaseAcceptanceEnvironment(string runtimeRoot, ProcessStartInfo start)
        {
            Dictionary<string, object> acceptance = ReadAcceptanceMarker(runtimeRoot);
            if (acceptance == null) return;
            if (File.Exists(Path.Combine(runtimeRoot, ".agent-hub-release-acceptance.closed")))
                throw new InvalidOperationException("Release acceptance is closed; no later runtime may start");
            // The existing admission probe has already checked this lifecycle
            // identity. Isolation removes secrets/overrides, not the original
            // needed by replacement instance/Ready settlement.
            string restartOperationId = start.EnvironmentVariables["AGENT_HUB_RESTART_OPERATION_ID"];
            if (!String.IsNullOrEmpty(restartOperationId)
                && !Regex.IsMatch(restartOperationId, "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", RegexOptions.CultureInvariant))
                throw new InvalidOperationException("Invalid acceptance restart original identity");
            string nodeImport = null;
            object rawImport;
            if (acceptance.TryGetValue("nodeImport", out rawImport))
            {
                // A controlled transport/interleaving belongs to the persistent
                // private acceptance root, never to inherited NODE_OPTIONS.
                Dictionary<string, object> import = rawImport as Dictionary<string, object>;
                if (import == null || import.Count != 2) throw new InvalidOperationException("Invalid acceptance nodeImport");
                string file = RequiredString(import, "file");
                string expectedHash = RequiredString(import, "sha256");
                if (!Path.IsPathRooted(file) || !Regex.IsMatch(expectedHash, "^[a-f0-9]{64}$", RegexOptions.CultureInvariant))
                    throw new InvalidOperationException("Invalid acceptance nodeImport identity");
                EnsureAcceptanceFile(runtimeRoot, file);
                using (SHA256 sha = SHA256.Create())
                    if (BitConverter.ToString(sha.ComputeHash(File.ReadAllBytes(file))).Replace("-", "").ToLowerInvariant() != expectedHash)
                        throw new InvalidOperationException("Acceptance nodeImport hash mismatch");
                nodeImport = new Uri(Path.GetFullPath(file)).AbsoluteUri;
            }
            Dictionary<string, string> system = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (string key in new[] { "SystemRoot", "WINDIR", "SystemDrive", "PATH", "PATHEXT", "COMSPEC", "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE" })
            {
                string value = start.EnvironmentVariables[key];
                if (value != null) system[key] = value;
            }
            start.EnvironmentVariables.Clear();
            foreach (KeyValuePair<string, string> entry in system) start.EnvironmentVariables[entry.Key] = entry.Value;
            // ACL ownership is the actual process identity, independent of the
            // isolated profile paths and of caller-provided identity variables.
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            {
                string owner = identity.Name;
                if (String.IsNullOrWhiteSpace(owner)) throw new InvalidOperationException("Acceptance runtime has no Windows owner identity");
                int separator = owner.LastIndexOf('\\');
                start.EnvironmentVariables["USERDOMAIN"] = separator >= 0 ? owner.Substring(0, separator) : "";
                start.EnvironmentVariables["USERNAME"] = separator >= 0 ? owner.Substring(separator + 1) : owner;
            }
            string home = Path.Combine(runtimeRoot, "home");
            string temporary = Path.Combine(runtimeRoot, "temp");
            Directory.CreateDirectory(home);
            Directory.CreateDirectory(temporary);
            start.EnvironmentVariables["USERPROFILE"] = home;
            start.EnvironmentVariables["HOME"] = home;
            start.EnvironmentVariables["LOCALAPPDATA"] = Path.Combine(home, "AppData", "Local");
            start.EnvironmentVariables["APPDATA"] = Path.Combine(home, "AppData", "Roaming");
            start.EnvironmentVariables["CODEX_HOME"] = Path.Combine(home, ".codex");
            start.EnvironmentVariables["CLAUDE_CONFIG_DIR"] = Path.Combine(home, ".claude");
            start.EnvironmentVariables["TEMP"] = temporary;
            start.EnvironmentVariables["TMP"] = temporary;
            start.EnvironmentVariables["AGENT_HUB_ISOLATED_ACCEPTANCE"] = "1";
            if (nodeImport != null) start.EnvironmentVariables["NODE_OPTIONS"] = "--import=" + nodeImport;
            if (!String.IsNullOrEmpty(restartOperationId)) start.EnvironmentVariables["AGENT_HUB_RESTART_OPERATION_ID"] = restartOperationId;
        }

        private static string AcceptanceObjectName(string root)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] digest = sha.ComputeHash(Encoding.UTF8.GetBytes(Path.GetFullPath(root).ToUpperInvariant()));
                return "Local\\IIITYRAELIII.AgentHub.Acceptance." + BitConverter.ToString(digest).Replace("-", "");
            }
        }

        private static string PackageCohortJobName(string root, int hostPid)
        {
            // Acceptance owns a root-named cohort across generations. Select
            // that exact owner, not an open-failure fallback. Package admission
            // still holds both original handles and proves their membership.
            return ReadAcceptanceMarker(root) != null ? AcceptanceObjectName(root)
                : "Local\\IIITYRAELIII.AgentHub." + hostPid.ToString(CultureInfo.InvariantCulture);
        }

        private static Mutex EnterAcceptanceGate(string root)
        {
            if (ReadAcceptanceMarker(root) == null) return null;
            Mutex gate = new Mutex(false, AcceptanceObjectName(root) + ".gate");
            try
            {
                try { if (!MeasureStartup(root, "acceptance-gate-wait", "wait", delegate { return gate.WaitOne(5000); }))
                    throw new InvalidOperationException("Acceptance launch gate timed out"); }
                catch (AbandonedMutexException) { /* ownership is acquired */ }
                return gate;
            }
            catch { gate.Dispose(); throw; }
        }

        private static void AssignOwnedAcceptanceChild(string root, ProcessInformation child)
        {
            if (ReadAcceptanceMarker(root) == null) return;
            Mutex gate = EnterAcceptanceGate(root);
            IntPtr cohort = IntPtr.Zero;
            try
            {
                if (gate == null || File.Exists(Path.Combine(root, ".agent-hub-release-acceptance.closed")))
                    throw new InvalidOperationException("Release acceptance is closed; no later runtime may start");
                cohort = OpenJobObject(1 | 4, false, AcceptanceObjectName(root));
                bool member, alreadyOwned;
                if (cohort == IntPtr.Zero || !IsProcessInJob(GetCurrentProcess(), cohort, out member) || !member
                    || !IsProcessInJob(child.Process, IntPtr.Zero, out alreadyOwned) || alreadyOwned)
                    throw new InvalidOperationException("Replacement has no exact live acceptance cohort owner");
                // Windows cannot insert the existing cohort outside an already assigned
                // fresh Job. Join the verified cohort while still suspended, then let
                // the caller assign its fresh per-Host child Job before ResumeThread.
                if (!AssignProcessToJobObject(cohort, child.Process))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot own suspended acceptance replacement");
                WriteLifetime(root, "replacement-acceptance-joined", (int)child.ProcessId, null, true);
            }
            finally
            {
                if (cohort != IntPtr.Zero) CloseHandle(cohort);
                LeaveAcceptanceGate(ref gate);
            }
        }

        private static void LeaveAcceptanceGate(ref Mutex gate)
        {
            if (gate == null) return;
            gate.ReleaseMutex();
            gate.Dispose();
            gate = null;
        }

        private static void CloseReleaseAcceptance(string root)
        {
            Mutex gate = EnterAcceptanceGate(root);
            if (gate == null) throw new InvalidOperationException("Missing acceptance ownership marker");
            IntPtr job = IntPtr.Zero;
            try
            {
                using (FileStream fence = new FileStream(Path.Combine(root, ".agent-hub-release-acceptance.closed"), FileMode.OpenOrCreate, FileAccess.Write, FileShare.Read))
                {
                    fence.WriteByte(1);
                    fence.Flush(true);
                }
                job = CreateJobObject(IntPtr.Zero, AcceptanceObjectName(root));
                if (job == IntPtr.Zero || !TerminateJobObject(job, 1))
                    throw new InvalidOperationException("Acceptance process job could not be stopped: " + Marshal.GetLastWin32Error());
                DateTime deadline = DateTime.UtcNow.AddSeconds(5);
                for (;;)
                {
                    JobAccounting accounting;
                    if (!QueryInformationJobObject(job, 1, out accounting, (uint)Marshal.SizeOf(typeof(JobAccounting)), IntPtr.Zero))
                        throw new InvalidOperationException("Acceptance process job could not be verified");
                    if (accounting.ActiveProcesses == 0) break;
                    if (DateTime.UtcNow >= deadline) throw new InvalidOperationException("Acceptance process job still contains live processes");
                    Thread.Sleep(25);
                }
            }
            finally
            {
                if (job != IntPtr.Zero) CloseHandle(job);
                LeaveAcceptanceGate(ref gate);
            }
        }

        private static IntPtr CreateRuntimeJob(string acceptanceName = null)
        {
            string name = acceptanceName ?? "Local\\IIITYRAELIII.AgentHub." + Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture);
            IntPtr job = CreateJobObject(IntPtr.Zero, name);
            if (job == IntPtr.Zero)
            {
                throw new InvalidOperationException("Agent Hub process job could not be created: " + Marshal.GetLastWin32Error());
            }
            try
            {
                bool member;
                if (IsProcessInJob(GetCurrentProcess(), job, out member) && member) return job;
                if (!AssignProcessToJobObject(job, GetCurrentProcess()))
                {
                    if (acceptanceName != null) throw new InvalidOperationException("Acceptance launcher could not join its owned process job");
                    CloseHandle(job);
                    return IntPtr.Zero;
                }
                return job;
            }
            catch
            {
                CloseHandle(job);
                throw;
            }
        }

        private static void VerifyManifest(string releaseRoot, string releaseId, string traceRoot = null)
        {
            string manifestFile = Path.Combine(releaseRoot, "runtime-manifest.json");
            EnsureRegularFile(manifestFile, "Agent Hub runtime manifest is missing or unsafe");
            Dictionary<string, object> manifest = traceRoot == null ? ReadJsonObject(manifestFile)
                : MeasureStartup(traceRoot, "manifest-read", "io", delegate { return ReadJsonObject(manifestFile); });
            if (!String.Equals(RequiredString(manifest, "releaseId"), releaseId, StringComparison.Ordinal))
            {
                throw new InvalidOperationException("Agent Hub runtime manifest does not match current.json");
            }
            Dictionary<string, object> package = ReadJsonObject(Path.Combine(releaseRoot, "package.json"));
            if (!String.Equals(RequiredString(manifest, "version"), RequiredString(package, "version"), StringComparison.Ordinal))
            {
                throw new InvalidOperationException("Agent Hub runtime manifest version does not match package.json");
            }

            object filesValue;
            if (!manifest.TryGetValue("files", out filesValue))
            {
                throw new InvalidOperationException("Agent Hub runtime manifest has no files");
            }
            IEnumerable files = filesValue as IEnumerable;
            if (files == null)
            {
                throw new InvalidOperationException("Agent Hub runtime manifest files are invalid");
            }

            string releasePrefix = releaseRoot.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            List<object> members = new List<object>();
            foreach (object value in files) members.Add(value);
            if (members.Count == 0) throw new InvalidOperationException("Agent Hub runtime manifest is empty");
            ManifestHashTiming hashTiming = new ManifestHashTiming();
            double pathMilliseconds = 0, hashMilliseconds = 0;
            bool verified = false;
            try
            {
            ValidateManifestMembers(members.Count, delegate(int index)
            {
                Stopwatch fileStage = Stopwatch.StartNew();
                ManifestHashTiming memberTiming = new ManifestHashTiming();
                double memberPathMilliseconds = 0, memberHashMilliseconds = 0;
                bool completed = false;
                lock (hashTiming) { hashTiming.Started++; hashTiming.Active++;
                    hashTiming.MaxActive = Math.Max(hashTiming.MaxActive, hashTiming.Active); }
                try
                {
                Dictionary<string, object> item = members[index] as Dictionary<string, object>;
                if (item == null)
                {
                    throw new InvalidOperationException("Agent Hub runtime manifest entry is invalid");
                }
                string relative = RequiredString(item, "path").Replace('/', Path.DirectorySeparatorChar);
                ValidateRelativePath(relative);
                string target = Path.GetFullPath(Path.Combine(releaseRoot, relative));
                if (!target.StartsWith(releasePrefix, StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidOperationException("Agent Hub runtime manifest path escapes the release");
                }
                EnsurePathWithoutReparsePoints(releaseRoot, target);
                EnsureRegularFile(target, "Agent Hub runtime file is missing or unsafe: " + relative);
                long expectedBytes = Convert.ToInt64(item["bytes"], CultureInfo.InvariantCulture);
                FileInfo info = new FileInfo(target);
                if (info.Length != expectedBytes)
                {
                    throw new InvalidOperationException("Agent Hub runtime size mismatch: " + relative);
                }
                string expectedHash = RequiredString(item, "sha256").ToLowerInvariant();
                memberPathMilliseconds = fileStage.Elapsed.TotalMilliseconds;
                fileStage.Restart();
                string actualHash;
                try { actualHash = ComputeSha256(target, memberTiming, hashTiming); }
                finally { memberHashMilliseconds = fileStage.Elapsed.TotalMilliseconds; }
                if (!String.Equals(expectedHash, actualHash, StringComparison.Ordinal))
                {
                    throw new InvalidOperationException("Agent Hub runtime hash mismatch: " + relative);
                }
                completed = true;
                }
                finally
                {
                    lock (hashTiming)
                    {
                        pathMilliseconds += memberPathMilliseconds;
                        hashMilliseconds += memberHashMilliseconds;
                        hashTiming.OpenMilliseconds += memberTiming.OpenMilliseconds;
                        hashTiming.ReadDigestMilliseconds += memberTiming.ReadDigestMilliseconds;
                        hashTiming.Active--;
                        if (completed) hashTiming.Completed++;
                    }
                }
            });
            verified = true;
            }
            finally
            {
                if (traceRoot != null)
                {
                    bool inJob;
                    if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob)) inJob = true;
                    WriteLifetime(traceRoot, "manifest-path-checks", 0, null, inJob, null, null,
                        pathMilliseconds, "io", verified ? "succeeded" : "incomplete");
                    WriteLifetime(traceRoot, "manifest-file-hashes", 0, null, inJob, null, null,
                        hashMilliseconds, "io", verified ? "succeeded" : "incomplete");
                    WriteLifetime(traceRoot, "manifest-file-open", 0, null, inJob, null, null,
                        hashTiming.OpenMilliseconds, "io", verified ? "succeeded" : "incomplete");
                    WriteLifetime(traceRoot, "manifest-read-digest", 0, null, inJob, null, null,
                        hashTiming.ReadDigestMilliseconds, "io", verified ? "succeeded" : "incomplete");
                    WriteLifetime(traceRoot, "manifest-io-concurrency", 0, null, inJob, null, null,
                        null, "io", verified ? "succeeded" : "incomplete", new Dictionary<string, int> {
                            { "members", members.Count }, { "started", hashTiming.Started },
                            { "completed", hashTiming.Completed }, { "active", hashTiming.Active },
                            { "maxValidations", hashTiming.MaxActive }, { "maxOpenCalls", hashTiming.MaxOpening },
                            { "maxOpenStreams", hashTiming.MaxStreams }, { "openStreams", hashTiming.Streams }
                        });
                }
            }
        }

        private static void ValidateManifestMembers(int count, Action<int> validate)
        {
            object admission = new object();
            int next = 0, firstFailure = count;
            Exception[] failures = new Exception[count];
            Action worker = delegate {
                for (;;)
                {
                    int index;
                    lock (admission)
                    {
                        if (next >= count || next > firstFailure) return;
                        index = next++;
                    }
                    try { validate(index); }
                    catch (Exception error)
                    {
                        lock (admission) { failures[index] = error; firstFailure = Math.Min(firstFailure, index); }
                    }
                }
            };
            // This call joins both workers even when a validation fails. No Node
            // launch or exception escapes while another member owns a file handle.
            Parallel.Invoke(new ParallelOptions { MaxDegreeOfParallelism = 2 }, worker, worker);
            if (firstFailure < count) ExceptionDispatchInfo.Capture(failures[firstFailure]).Throw();
        }

        private static void ValidateRelativePath(string relative)
        {
            if (String.IsNullOrWhiteSpace(relative) || Path.IsPathRooted(relative))
            {
                throw new InvalidOperationException("Agent Hub runtime manifest contains an invalid path");
            }
            string[] parts = relative.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            foreach (string part in parts)
            {
                if (part.Length == 0 || part == "." || part == ".." || part.IndexOf(':') >= 0)
                {
                    throw new InvalidOperationException("Agent Hub runtime manifest contains an invalid path");
                }
            }
        }

        private static void EnsurePathWithoutReparsePoints(string root, string target)
        {
            string relative = target.Substring(root.TrimEnd(Path.DirectorySeparatorChar).Length)
                .TrimStart(Path.DirectorySeparatorChar);
            string current = root;
            string[] parts = relative.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            for (int index = 0; index < parts.Length - 1; index += 1)
            {
                current = Path.Combine(current, parts[index]);
                EnsureDirectoryWithoutReparsePoint(current, "Agent Hub runtime path contains a reparse point");
            }
        }

        private static void EnsureDirectoryWithoutReparsePoint(string path, string message)
        {
            if (!Directory.Exists(path) || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(message);
            }
        }

        private static void EnsureRegularFile(string path, string message)
        {
            if (!File.Exists(path) || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(message);
            }
        }

        private static Dictionary<string, object> ReadJsonObject(string path)
        {
            JavaScriptSerializer serializer = new JavaScriptSerializer();
            serializer.MaxJsonLength = Int32.MaxValue;
            Dictionary<string, object> value = serializer.DeserializeObject(File.ReadAllText(path, Encoding.UTF8))
                as Dictionary<string, object>;
            if (value == null)
            {
                throw new InvalidOperationException("Invalid JSON object: " + Path.GetFileName(path));
            }
            return value;
        }

        private static string RequiredString(Dictionary<string, object> value, string key)
        {
            object raw;
            string result = value.TryGetValue(key, out raw) ? raw as string : null;
            if (String.IsNullOrWhiteSpace(result))
            {
                throw new InvalidOperationException("Missing JSON property: " + key);
            }
            return result;
        }

        private sealed class ManifestHashTiming
        {
            internal double OpenMilliseconds, ReadDigestMilliseconds;
            internal int Started, Completed, Active, MaxActive, Opening, MaxOpening, Streams, MaxStreams;
        }

        private static string ComputeSha256(string path, ManifestHashTiming timing = null, ManifestHashTiming concurrency = null)
        {
            Stopwatch phase = timing == null ? null : Stopwatch.StartNew();
            FileStream stream = null;
            if (concurrency != null) lock (concurrency) { concurrency.Opening++;
                concurrency.MaxOpening = Math.Max(concurrency.MaxOpening, concurrency.Opening); }
            try
            {
                try { stream = File.OpenRead(path); }
                finally
                {
                    if (phase != null) { timing.OpenMilliseconds += phase.Elapsed.TotalMilliseconds; phase.Restart(); }
                    if (concurrency != null) lock (concurrency) {
                        concurrency.Opening--;
                        if (stream != null) { concurrency.Streams++;
                            concurrency.MaxStreams = Math.Max(concurrency.MaxStreams, concurrency.Streams); }
                    }
                }
            using (stream)
            {
            try
            {
            using (SHA256 hash = SHA256.Create())
            {
                byte[] value = hash.ComputeHash(stream);
                StringBuilder result = new StringBuilder(value.Length * 2);
                foreach (byte item in value)
                {
                    result.Append(item.ToString("x2", CultureInfo.InvariantCulture));
                }
                return result.ToString();
            }
            }
            finally { if (phase != null) timing.ReadDigestMilliseconds += phase.Elapsed.TotalMilliseconds; }
            }
            }
            finally { if (stream != null && concurrency != null) lock (concurrency) { concurrency.Streams--; } }
        }

        private static string FindNodeExecutable()
        {
            List<string> candidates = new List<string>();
            string pathValue = Environment.GetEnvironmentVariable("PATH") ?? String.Empty;
            foreach (string raw in pathValue.Split(Path.PathSeparator))
            {
                string directory = Environment.ExpandEnvironmentVariables(raw.Trim().Trim('"'));
                if (directory.Length > 0)
                {
                    candidates.Add(Path.Combine(directory, "node.exe"));
                }
            }
            string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            if (!String.IsNullOrWhiteSpace(programFiles))
            {
                candidates.Add(Path.Combine(programFiles, "nodejs", "node.exe"));
            }
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!String.IsNullOrWhiteSpace(localAppData))
            {
                candidates.Add(Path.Combine(localAppData, "Programs", "nodejs", "node.exe"));
            }
            foreach (string candidate in candidates)
            {
                if (File.Exists(candidate))
                {
                    return candidate;
                }
            }
            throw new FileNotFoundException("Node.js executable was not found");
        }

        private static void InstallLocalBrowserShortcut(string runtimeRoot)
        {
            string shortcut = Path.Combine(runtimeRoot, "Agent Hub.lnk");
            if (File.Exists(shortcut)) return;
            try { WriteShortcut(runtimeRoot, shortcut, "--open-local"); }
            catch (Exception error) { WriteFailure(runtimeRoot, error); }
        }

        private static void InstallChromiumAppShortcuts(string runtimeRoot)
        {
            try
            {
                WithChromiumShortcutGate(runtimeRoot, delegate {
                    InstallChromiumAppShortcut(runtimeRoot, runtimeRoot, ChromiumAppShortcutProof, false);
                    string desktop = ChromiumAppDesktopDirectory(runtimeRoot);
                    if (!String.IsNullOrEmpty(desktop))
                        InstallChromiumAppShortcut(runtimeRoot, desktop, ChromiumDesktopShortcutProof, true);
                    return 0;
                });
            }
            catch (Exception error) { WriteFailure(runtimeRoot, error); }
        }

        private static string ChromiumAppDesktopDirectory(string root)
        {
            bool isolated = Environment.GetEnvironmentVariable("AGENT_HUB_ISOLATED_ACCEPTANCE") == "1" ||
                ReadAcceptanceMarker(root) != null;
            return isolated ? Path.Combine(root, "data", "acceptance-desktop")
                : Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        }

        private static int WithChromiumShortcutGate(string root, Func<int> operation)
        {
            string physicalRoot = Path.GetDirectoryName(StableHostImage(root));
            using (var gate = new Mutex(false, AcceptanceObjectName(physicalRoot) + ".chromium-shortcuts"))
            {
                bool held;
                try { held = gate.WaitOne(0); } catch (AbandonedMutexException) { held = true; }
                if (!held) return 2;
                try { return operation(); }
                finally { gate.ReleaseMutex(); }
            }
        }

        private static int ClaimChromiumAppFirstOpen(string root)
        {
            string proof = Path.Combine(root, ChromiumDesktopShortcutProof);
            if (!File.Exists(proof) || !HasBrowserDesktop()) return 2;
            return WithChromiumShortcutGate(root, delegate {
                EnsureRegularFile(proof, "Agent Hub Desktop shortcut proof is missing or unsafe");
                if (new FileInfo(proof).Length != 64 + ChromiumFirstOpenPending.Length) return 2;
                string marker = File.ReadAllText(proof, Encoding.ASCII);
                if (!marker.EndsWith(ChromiumFirstOpenPending, StringComparison.Ordinal)) return 2;
                string desktop = ChromiumAppDesktopDirectory(root);
                if (String.IsNullOrEmpty(desktop)) return 2;
                string shortcut = Path.Combine(desktop, ChromiumAppShortcutName);
                string digest = marker.Substring(0, 64);
                if (!MatchesChromiumShortcut(shortcut, digest)) return 2;

                // Claim before requesting the visible effect. An interrupted
                // first open cannot be replayed by the next Hub startup.
                WriteChromiumShortcutProof(proof, digest, true);
                return 0;
            });
        }

        private static bool MatchesChromiumShortcut(string file, string digest)
        {
            if (!ChromiumShortcutExists(file)) return false;
            EnsureRegularFile(file, "Agent Hub shortcut is unsafe");
            return new FileInfo(file).Length <= 64 * 1024 && ComputeSha256(file) == digest;
        }

        private static bool ChromiumShortcutExists(string file)
        {
            try { File.GetAttributes(file); return true; }
            catch (FileNotFoundException) { return false; }
        }

        private static string StagedChromiumShortcut(string directory, string id)
        {
            return Path.Combine(directory, ".agent-hub-window-" + id + ".lnk");
        }

        private static void WriteChromiumShortcutProof(string proof, string marker, bool replace)
        {
            string staged = proof + "-" + Guid.NewGuid().ToString("N");
            try
            {
                File.WriteAllText(staged, marker, Encoding.ASCII);
                if (!MoveFileExW(staged, proof, replace ? 1U : 0U)) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            finally { File.Delete(staged); }
        }

        private static void FinishChromiumDesktopShortcut(string directory, string shortcut, string proof)
        {
            EnsureRegularFile(proof, "Agent Hub Desktop shortcut proof is unsafe");
            if (new FileInfo(proof).Length > 128) return;
            Match publication = ChromiumShortcutPublication.Match(File.ReadAllText(proof, Encoding.ASCII));
            if (!publication.Success) return; // A published shortcut can be removed by the user.
            string digest = publication.Groups[1].Value;
            string staged = StagedChromiumShortcut(directory, publication.Groups[2].Value);
            bool stagedMatches = MatchesChromiumShortcut(staged, digest);
            if (!ChromiumShortcutExists(shortcut) && stagedMatches)
            {
                File.Move(staged, shortcut);
                stagedMatches = false;
            }

            // If the staged file was already moved and the user removed the
            // shortcut, there is nothing left to publish or open.
            bool published = MatchesChromiumShortcut(shortcut, digest);
            WriteChromiumShortcutProof(proof, digest + (published ? ChromiumFirstOpenPending : String.Empty), true);
            if (stagedMatches && MatchesChromiumShortcut(staged, digest)) File.Delete(staged);
        }

        private static void InstallChromiumAppShortcut(string runtimeRoot, string directory, string proofName, bool once)
        {
            string shortcut = Path.Combine(directory, ChromiumAppShortcutName);
            string proof = Path.Combine(runtimeRoot, proofName);
            if (once && File.Exists(proof))
            {
                FinishChromiumDesktopShortcut(directory, shortcut, proof);
                return;
            }
            if (File.Exists(shortcut)) return;
            string id = Guid.NewGuid().ToString("N");
            string stagedShortcut = StagedChromiumShortcut(directory, id);
            string marker = null;
            bool proofPublished = false;
            bool linkPublished = false;
            try
            {
                Directory.CreateDirectory(directory);
                WriteShortcut(runtimeRoot, stagedShortcut, "--open-chromium-app", ChromiumWindowIconResource);
                string digest = ComputeSha256(stagedShortcut);
                marker = once ? digest + "\npublishing:" + id + "\n" : digest;
                WriteChromiumShortcutProof(proof, marker, !once);
                proofPublished = true;
                if (once) FinishChromiumDesktopShortcut(directory, shortcut, proof);
                else
                {
                    File.Move(stagedShortcut, shortcut);
                    linkPublished = true;
                }
            }
            catch (Exception error) { WriteFailure(runtimeRoot, error); }
            finally
            {
                try
                {
                    // The Desktop path is recoverable once the proof names its staged file.
                    if (!once || !proofPublished) File.Delete(stagedShortcut);
                    if (!once && proofPublished && !linkPublished && File.ReadAllText(proof) == marker) File.Delete(proof);
                }
                catch (Exception error) { WriteFailure(runtimeRoot, error); }
            }
        }

        private static void InstallAutostart(string runtimeRoot)
        {
            string startup = Environment.GetFolderPath(Environment.SpecialFolder.Startup);
            WriteShortcut(runtimeRoot, Path.Combine(startup, AutostartShortcutName), String.Empty);
        }

        private static void WriteShortcut(string runtimeRoot, string shortcutPath, string arguments, string iconResource = ",0")
        {
            string executable = Assembly.GetExecutingAssembly().Location;
            if (!String.Equals(
                Path.GetDirectoryName(executable).TrimEnd(Path.DirectorySeparatorChar),
                runtimeRoot,
                StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("RuntimeHost must be installed before creating a shortcut");
            }

            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null)
            {
                throw new InvalidOperationException("Windows shortcut service is unavailable");
            }
            object shell = null;
            object shortcut = null;
            try
            {
                shell = Activator.CreateInstance(shellType);
                shortcut = shellType.InvokeMember(
                    "CreateShortcut",
                    BindingFlags.InvokeMethod,
                    null,
                    shell,
                    new object[] { shortcutPath });
                Type shortcutType = shortcut.GetType();
                shortcutType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { executable });
                shortcutType.InvokeMember("Arguments", BindingFlags.SetProperty, null, shortcut, new object[] { arguments });
                shortcutType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { runtimeRoot });
                shortcutType.InvokeMember("WindowStyle", BindingFlags.SetProperty, null, shortcut, new object[] { 7 });
                shortcutType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { "Agent Hub" });
                shortcutType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { executable + iconResource });
                shortcutType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
            }
            finally
            {
                if (shortcut != null && Marshal.IsComObject(shortcut)) Marshal.FinalReleaseComObject(shortcut);
                if (shell != null && Marshal.IsComObject(shell)) Marshal.FinalReleaseComObject(shell);
            }
            if (!File.Exists(shortcutPath))
            {
                throw new InvalidOperationException("Agent Hub shortcut was not created");
            }
        }

        private static void DeleteLegacyLaunchers(string runtimeRoot)
        {
            foreach (string legacy in new[] { "launch.vbs", "runtime-launch.vbs", "launch.ps1" })
            {
                string target = Path.Combine(runtimeRoot, legacy);
                if (File.Exists(target)) File.Delete(target);
            }
        }

        private static string QuoteArgument(string value)
        {
            return "\"" + value.Replace("\"", "\\\"") + "\"";
        }

        private static void WriteFailure(string runtimeRoot, Exception error)
        {
            try
            {
                Directory.CreateDirectory(runtimeRoot);
                File.AppendAllText(
                    Path.Combine(runtimeRoot, "launcher-error.log"),
                    DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) + " " + error + Environment.NewLine,
                    Encoding.UTF8);
            }
            catch
            {
                // The launcher must fail closed even when diagnostics cannot be written.
            }
        }
    }
}
