using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

// Holds the exact checkout and its ancestors through Git's exit. A Windows
// delete-pending directory cannot be renamed or used as a new checkout.
public sealed class LocalWindowSourceRetirement : IDisposable {
  [StructLayout(LayoutKind.Sequential)]
  private struct FileTime { public uint Low, High; }
  [StructLayout(LayoutKind.Sequential)]
  private struct EntryInfo {
    public uint Attributes;
    public FileTime Creation, Access, Write;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
    IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out EntryInfo info);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int type, ref uint value, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int type, ref byte value, uint length);

  private const uint DirectoryBit = 0x10, ReparseBit = 0x400;
  private const uint Attributes = 0x80, Delete = 0x10000, ShareReadWrite = 3;
  private const uint OpenExisting = 3, OpenEntry = 0x02200000;
  private readonly List<SafeFileHandle> pinned = new List<SafeFileHandle>();
  private readonly SafeFileHandle checkout;
  private readonly string root;

  private static string LongPath(string path) {
    return path.StartsWith(@"\\", StringComparison.Ordinal) ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + path;
  }

  private static SafeFileHandle Open(string path, uint access) {
    SafeFileHandle handle = CreateFileW(path, access, ShareReadWrite, IntPtr.Zero, OpenExisting, OpenEntry, IntPtr.Zero);
    if (!handle.IsInvalid) return handle;
    int error = Marshal.GetLastWin32Error();
    handle.Dispose();
    throw new IOException("Could not pin Local Window source entry: " + error);
  }

  private static EntryInfo Info(SafeFileHandle handle) {
    EntryInfo info;
    if (!GetFileInformationByHandle(handle, out info))
      throw new IOException("Could not read Local Window source identity: " + Marshal.GetLastWin32Error());
    return info;
  }

  private void PinDirectories(string last) {
    var names = new Stack<string>();
    for (string current = last; current != null; current = Path.GetDirectoryName(current)) names.Push(current);
    foreach (string name in names) {
      SafeFileHandle handle = Open(LongPath(name), Attributes);
      pinned.Add(handle);
      if ((Info(handle).Attributes & (DirectoryBit | ReparseBit)) != DirectoryBit)
        throw new IOException("Local Window source ancestor is not a physical directory");
    }
  }

  private static ulong Join(uint high, uint low) { return ((ulong)high << 32) | low; }

  public LocalWindowSourceRetirement(string directory, string repository, string volume, string index, string birthtimeNs) {
    AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
    AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
    string full = Path.GetFullPath(directory);
    if (!Path.IsPathRooted(directory) || Path.GetFileName(Path.GetDirectoryName(full)) != "local-window-builds")
      throw new IOException("Local Window source is outside its build directory");
    root = LongPath(full);
    try {
      PinDirectories(Path.GetDirectoryName(full));
      if (!String.IsNullOrEmpty(repository)) PinDirectories(Path.GetFullPath(repository));
      checkout = Open(root, Delete | Attributes);
      pinned.Add(checkout);
      EntryInfo found = Info(checkout);
      ulong birth = (ulong)(decimal.Truncate(decimal.Parse(birthtimeNs, CultureInfo.InvariantCulture) / 100m)
        + 116444736000000000m);
      if ((found.Attributes & (DirectoryBit | ReparseBit)) != DirectoryBit
          || found.Volume != uint.Parse(volume, CultureInfo.InvariantCulture)
          || Join(found.IndexHigh, found.IndexLow) != ulong.Parse(index, CultureInfo.InvariantCulture)
          || Join(found.Creation.High, found.Creation.Low) != birth)
        throw new IOException("Build checkout no longer matches the created directory");
    } catch {
      Dispose();
      throw;
    }
  }

  private static void DeleteContents(string directory) {
    foreach (string entry in System.IO.Directory.EnumerateFileSystemEntries(directory)) {
      using (SafeFileHandle handle = Open(entry, Delete | Attributes)) {
        if ((Info(handle).Attributes & (DirectoryBit | ReparseBit)) == DirectoryBit)
          DeleteContents(entry);
        // Unlink the opened entry, including junctions themselves; never walk their targets.
        uint disposition = 0x13; // delete, POSIX semantics, ignore read-only
        if (!SetFileInformationByHandle(handle, 21, ref disposition, 4))
          throw new IOException("Could not retire Local Window source entry: " + Marshal.GetLastWin32Error());
      }
    }
  }

  public void Retire() {
    DeleteContents(root);
    // Keep the name occupied in delete-pending state until we close the handle.
    // Git recognizes the checkout as absent and removes only its registration.
    byte deleted = 1;
    if (!SetFileInformationByHandle(checkout, 4, ref deleted, 1))
      throw new IOException("Could not retire Local Window checkout: " + Marshal.GetLastWin32Error());
  }

  public void Dispose() {
    for (int i = pinned.Count - 1; i >= 0; i--) pinned[i].Dispose();
    pinned.Clear();
  }
}
