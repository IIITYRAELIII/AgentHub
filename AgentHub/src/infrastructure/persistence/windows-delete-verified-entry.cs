using System;
using System.Globalization;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

// Invoked only by the work-log backup retention owner. Never delete by a
// pathname after checking it: the ancestor can become a junction meanwhile.
// Win32 contract: GetFileInformationByHandle + SetFileInformationByHandle
// FileDispositionInfo (Microsoft Learn, fileapi.h). The open handle, not the
// caller's earlier pathname, is the authority for the destructive syscall.
public static class AgentHubVerifiedEntryDeletion {
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetProcessTimes(IntPtr handle, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll")]
  private static extern bool CloseHandle(IntPtr handle);

  // Read-only lifetime proof. PID reuse retires the recorded creator, never
  // grants authority over the unrelated new process. Access denied is unknown.
  public static bool ProcessRetired(int pid, string expectedBirth) {
    IntPtr handle = OpenProcess(0x00101000, false, pid);
    if (handle == IntPtr.Zero) {
      int code = Marshal.GetLastWin32Error();
      if (code == 87) return true;
      throw new IOException("Installer worker query unavailable: " + code);
    }
    try {
      uint state = WaitForSingleObject(handle, 0);
      if (state == 0) return true;
      if (state != 258) throw new IOException("Installer worker wait unavailable");
      long created, exited, kernel, user;
      if (!GetProcessTimes(handle, out created, out exited, out kernel, out user)) {
        if (WaitForSingleObject(handle, 0) == 0) return true;
        throw new IOException("Installer worker birth unavailable");
      }
      return created.ToString(CultureInfo.InvariantCulture) != expectedBirth || WaitForSingleObject(handle, 0) == 0;
    } finally { CloseHandle(handle); }
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct FILETIME { public uint Low; public uint High; }

  [StructLayout(LayoutKind.Sequential)]
  private struct FILE_INFORMATION {
    public uint Attributes;
    public FILETIME Creation;
    public FILETIME Access;
    public FILETIME Write;
    public uint Volume;
    public uint SizeHigh;
    public uint SizeLow;
    public uint Links;
    public uint IndexHigh;
    public uint IndexLow;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct FILE_DISPOSITION_INFO { public byte DeleteFile; }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern SafeFileHandle CreateFileW(
    string path, uint access, uint share, IntPtr security,
    uint creation, uint flags, IntPtr template);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandle(
    SafeFileHandle handle, out FILE_INFORMATION info);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int informationClass, IntPtr buffer, uint size);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetFileInformationByHandle(
    SafeFileHandle handle, int informationClass,
    ref FILE_DISPOSITION_INFO information, uint size);

  public static void Delete(
    string path, string expectedVolume, string expectedIndex,
    string expectedSize, bool directory, string testBarrier) {
    const uint DELETE = 0x00010000;
    const uint FILE_READ_ATTRIBUTES = 0x00000080;
    const uint SHARE_READ_WRITE_DELETE = 0x00000007;
    const uint OPEN_EXISTING = 3;
    const uint OPEN_REPARSE_POINT = 0x00200000;
    const uint BACKUP_SEMANTICS = 0x02000000;
    const uint REPARSE_POINT = 0x00000400;
    const uint DIRECTORY = 0x00000010;
    uint flags = OPEN_REPARSE_POINT | (directory ? BACKUP_SEMANTICS : 0);
    using (SafeFileHandle handle = CreateFileW(path, DELETE | FILE_READ_ATTRIBUTES,
      SHARE_READ_WRITE_DELETE, IntPtr.Zero, OPEN_EXISTING, flags, IntPtr.Zero)) {
      if (handle.IsInvalid) throw new IOException("Verified entry open failed: " + Marshal.GetLastWin32Error());
      FILE_INFORMATION found;
      if (!GetFileInformationByHandle(handle, out found))
        throw new IOException("Verified entry identity read failed: " + Marshal.GetLastWin32Error());
      ulong index = ((ulong)found.IndexHigh << 32) | found.IndexLow;
      ulong size = ((ulong)found.SizeHigh << 32) | found.SizeLow;
      if ((found.Attributes & REPARSE_POINT) != 0
          || ((found.Attributes & DIRECTORY) != 0) != directory)
        throw new IOException("Verified entry identity mismatch: type");
      if (found.Links != 1) throw new IOException("Verified entry identity mismatch: links");
      if (found.Volume != uint.Parse(expectedVolume, CultureInfo.InvariantCulture))
        throw new IOException("Verified entry identity mismatch: volume");
      if (index != ulong.Parse(expectedIndex, CultureInfo.InvariantCulture))
        throw new IOException("Verified entry identity mismatch: index");
      if (!directory && size != ulong.Parse(expectedSize, CultureInfo.InvariantCulture))
        throw new IOException("Verified entry identity mismatch: size");

      // Only injected by isolated tests. The same open handle remains the
      // deletion authority while the test swaps ancestor pathnames.
      if (!String.IsNullOrEmpty(testBarrier)) {
        File.WriteAllText(testBarrier + ".ready", "ready");
        DateTime deadline = DateTime.UtcNow.AddSeconds(10);
        while (!File.Exists(testBarrier + ".go") && DateTime.UtcNow < deadline)
          System.Threading.Thread.Sleep(10);
        if (!File.Exists(testBarrier + ".go")) throw new IOException("Verified entry test barrier timed out");
      }
      FILE_DISPOSITION_INFO disposition = new FILE_DISPOSITION_INFO { DeleteFile = 1 };
      if (!SetFileInformationByHandle(handle, 4, ref disposition, 1))
        throw new IOException("Verified entry delete failed: " + Marshal.GetLastWin32Error());
    }
  }

  private static void LegacyIdentity(SafeFileHandle handle, string volume, string index, string size, bool directory) {
    FILE_INFORMATION info;
    if (!GetFileInformationByHandle(handle, out info)) throw new IOException("Legacy identity unavailable");
    if ((info.Attributes & 0x400) != 0 || ((info.Attributes & 0x10) != 0) != directory
        || info.Volume != uint.Parse(volume, CultureInfo.InvariantCulture)
        || (((ulong)info.IndexHigh << 32) | info.IndexLow) != ulong.Parse(index, CultureInfo.InvariantCulture)
        || !directory && (info.Links != 1 || (((ulong)info.SizeHigh << 32) | info.SizeLow) != ulong.Parse(size, CultureInfo.InvariantCulture)))
      throw new IOException("Legacy identity changed");
    if (!directory) {
      IntPtr buffer = Marshal.AllocHGlobal(65536);
      try {
        if (!GetFileInformationByHandleEx(handle, 7, buffer, 65536)
            || Marshal.ReadInt32(buffer, 0) != 0 || Marshal.ReadInt32(buffer, 4) != 14
            || Marshal.PtrToStringUni(IntPtr.Add(buffer, 24), 7) != "::$DATA") throw new IOException("Legacy named streams refused");
      } finally { Marshal.FreeHGlobal(buffer); }
    }
  }

  private static FileStream LegacyFile(string path, string volume, string index, string size, string hash, bool deletion,
      List<SafeFileHandle> handles, List<FileStream> streams) {
    SafeFileHandle handle = CreateFileW(path, 0x80000080U | (deletion ? 0x10000U : 0), deletion ? 0U : 1U,
      IntPtr.Zero, 3, 0x00200000, IntPtr.Zero);
    handles.Add(handle);
    if (handle.IsInvalid) throw new IOException("Legacy exclusive file open refused: " + Marshal.GetLastWin32Error());
    LegacyIdentity(handle, volume, index, size, false);
    FileStream stream = new FileStream(handle, FileAccess.Read, 65536, false); streams.Add(stream);
    using (SHA256 digest = SHA256.Create()) {
      string actual = BitConverter.ToString(digest.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
      if (actual != hash) throw new IOException("Legacy full hash changed");
    }
    LegacyIdentity(handle, volume, index, size, false);
    return stream;
  }

  public static void DeleteLegacySnapshot(string path, string volume, string index, string size, string hash,
      string[] anchorPaths, string[] anchorVolumes, string[] anchorIndices, string[] anchorSizes, string[] anchorHashes,
      string[] parentPaths, string[] parentVolumes, string[] parentIndices) {
    if (anchorPaths.Length != 3 || anchorVolumes.Length != 3 || anchorIndices.Length != 3
        || anchorSizes.Length != 3 || anchorHashes.Length != 3 || parentPaths.Length == 0
        || parentPaths.Length != parentVolumes.Length || parentPaths.Length != parentIndices.Length)
      throw new IOException("Legacy exact retained anchors required");
    List<SafeFileHandle> handles = new List<SafeFileHandle>();
    List<FileStream> streams = new List<FileStream>();
    try {
      for (int n = 0; n < parentPaths.Length; n++) {
        // Allow normal sibling I/O, deny delete/rename of verified ancestors.
        SafeFileHandle parent = CreateFileW(parentPaths[n], 0x80, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
        handles.Add(parent);
        if (parent.IsInvalid) throw new IOException("Legacy parent open refused");
        LegacyIdentity(parent, parentVolumes[n], parentIndices[n], "0", true);
      }
      for (int n = 0; n < 3; n++)
        LegacyFile(anchorPaths[n], anchorVolumes[n], anchorIndices[n], anchorSizes[n], anchorHashes[n], false, handles, streams);
      FileStream target = LegacyFile(path, volume, index, size, hash, true, handles, streams);
      FILE_DISPOSITION_INFO disposition = new FILE_DISPOSITION_INFO { DeleteFile = 1 };
      if (!SetFileInformationByHandle(target.SafeFileHandle, 4, ref disposition, 1))
        throw new IOException("Legacy verified deletion failed: " + Marshal.GetLastWin32Error());
    } finally {
      for (int n = streams.Count - 1; n >= 0; n--) streams[n].Dispose();
      for (int n = handles.Count - 1; n >= 0; n--) handles[n].Dispose();
    }
  }
}
