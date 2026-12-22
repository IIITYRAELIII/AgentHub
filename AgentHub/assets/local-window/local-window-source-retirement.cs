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
  [StructLayout(LayoutKind.Sequential)]
  private struct UnicodeName { public ushort Length, MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)]
  private struct ObjectAttributes {
    public int Length;
    public IntPtr Root, Name;
    public uint Attributes;
    public IntPtr Security, QualityOfService;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct IoStatus { public IntPtr Status; public UIntPtr Information; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
    IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out EntryInfo info);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int type, ref uint value, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int type, ref byte value, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int type, IntPtr buffer, uint length);
  [DllImport("ntdll.dll")]
  private static extern int NtCreateFile(out SafeFileHandle handle, uint access, ref ObjectAttributes attributes,
    out IoStatus status, IntPtr allocationSize, uint fileAttributes, uint share, uint disposition,
    uint options, IntPtr extra, uint extraLength);
  [DllImport("ntdll.dll")]
  private static extern int NtSetInformationFile(SafeFileHandle handle, out IoStatus status,
    IntPtr value, uint length, int informationClass);

  private const uint DirectoryBit = 0x10, ReparseBit = 0x400;
  private const uint ListDirectory = 1, Attributes = 0x80, Delete = 0x10000, Synchronize = 0x100000;
  private const uint ShareRead = 1, ShareReadWrite = 3, FileOpen = 1, FileCreate = 2;
  private const uint OpenRelativeEntry = 0x00200020, DirectoryOnly = 1;
  private const uint OpenExisting = 3, OpenEntry = 0x02200000;
  private const int FileRenameInformation = 10, DispositionInfo = 4, DispositionInfoEx = 21;
  private const int FullDirectoryInfo = 14, FullDirectoryRestartInfo = 15, NoMoreFiles = 18;
  private const int DirectoryEntryNameLength = 60, DirectoryEntryName = 68;
  private readonly List<SafeFileHandle> pinned = new List<SafeFileHandle>();
  private readonly SafeFileHandle parent, checkout;
  private readonly string parentPath, originalName;
  private SafeFileHandle placeholder;
  private string stagedName;

  public string StagedPath { get { return stagedName == null ? null : Path.Combine(parentPath, stagedName); } }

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

  private static SafeFileHandle OpenChild(SafeFileHandle directory, string name, uint access,
      uint disposition, uint options = 0, uint share = ShareRead) {
    if (name.Length == 0 || name == "." || name == ".." || name.IndexOfAny(new[] {'\\', '/', ':'}) >= 0)
      throw new IOException("Invalid Local Window entry name");
    IntPtr chars = Marshal.StringToHGlobalUni(name);
    IntPtr native = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeName)));
    try {
      ushort bytes = checked((ushort)(name.Length * 2));
      Marshal.StructureToPtr(new UnicodeName { Length = bytes, MaximumLength = bytes, Buffer = chars }, native, false);
      var binding = new ObjectAttributes {
        Length = Marshal.SizeOf(typeof(ObjectAttributes)), Root = directory.DangerousGetHandle(),
        Name = native, Attributes = 0x40 // OBJ_CASE_INSENSITIVE
      };
      SafeFileHandle handle;
      IoStatus status;
      int result = NtCreateFile(out handle, access | Synchronize, ref binding, out status, IntPtr.Zero,
        0, share, disposition, OpenRelativeEntry | options, IntPtr.Zero, 0);
      if (result >= 0) return handle;
      if (handle != null) handle.Dispose();
      throw new IOException("Could not pin Local Window source entry: 0x" + result.ToString("x8"));
    } finally {
      Marshal.FreeHGlobal(native);
      Marshal.FreeHGlobal(chars);
    }
  }

  private static EntryInfo Info(SafeFileHandle handle) {
    EntryInfo info;
    if (!GetFileInformationByHandle(handle, out info))
      throw new IOException("Could not read Local Window source identity: " + Marshal.GetLastWin32Error());
    return info;
  }

  private SafeFileHandle PinDirectories(string last) {
    var names = new Stack<string>();
    for (string current = last; current != null; current = Path.GetDirectoryName(current)) names.Push(current);
    SafeFileHandle directory = null;
    foreach (string name in names) {
      SafeFileHandle handle = directory == null ? Open(LongPath(name), Attributes | ListDirectory)
        : OpenChild(directory, Path.GetFileName(name), Attributes | ListDirectory, FileOpen, DirectoryOnly, ShareReadWrite);
      pinned.Add(handle);
      if ((Info(handle).Attributes & (DirectoryBit | ReparseBit)) != DirectoryBit)
        throw new IOException("Local Window source ancestor is not a physical directory");
      directory = handle;
    }
    return directory;
  }

  private static ulong Join(uint high, uint low) { return ((ulong)high << 32) | low; }

  public LocalWindowSourceRetirement(string directory, string repository, string volume, string index, string birthtimeNs) {
    AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
    AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
    string full = Path.GetFullPath(directory);
    if (!Path.IsPathRooted(directory) || Path.GetFileName(Path.GetDirectoryName(full)) != "local-window-builds")
      throw new IOException("Local Window source is outside its build directory");
    parentPath = Path.GetDirectoryName(full);
    originalName = Path.GetFileName(full);
    try {
      parent = PinDirectories(parentPath);
      if (!String.IsNullOrEmpty(repository)) PinDirectories(Path.GetFullPath(repository));
      checkout = OpenChild(parent, originalName, Delete | Attributes | ListDirectory, FileOpen, DirectoryOnly);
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

  private static List<string> Children(SafeFileHandle directory) {
    const int capacity = 64 * 1024;
    IntPtr buffer = Marshal.AllocHGlobal(capacity);
    List<string> names = new List<string>();
    try {
      int type = FullDirectoryRestartInfo;
      while (GetFileInformationByHandleEx(directory, type, buffer, capacity)) {
        type = FullDirectoryInfo;
        int next, offset = 0;
        do {
          IntPtr entry = IntPtr.Add(buffer, offset);
          next = Marshal.ReadInt32(entry);
          int size = Marshal.ReadInt32(entry, DirectoryEntryNameLength);
          if (size <= 0 || (size & 1) != 0 || size > capacity - offset - DirectoryEntryName)
            throw new IOException("Invalid Local Window directory entry");
          string name = Marshal.PtrToStringUni(IntPtr.Add(entry, DirectoryEntryName), size / 2);
          if (name != "." && name != "..") names.Add(name);
          if (next != 0 && (next < DirectoryEntryName + size || next > capacity - offset - DirectoryEntryName))
            throw new IOException("Invalid Local Window directory entry offset");
          offset += next;
        } while (next != 0);
      }
      int error = Marshal.GetLastWin32Error();
      if (error != NoMoreFiles)
        throw new IOException("Could not enumerate Local Window directory: " + error);
      return names;
    } finally {
      Marshal.FreeHGlobal(buffer);
    }
  }

  private static void DeleteContents(SafeFileHandle directory) {
    foreach (string entry in Children(directory)) {
      using (SafeFileHandle handle = OpenChild(directory, entry, Delete | Attributes | ListDirectory, FileOpen)) {
        if ((Info(handle).Attributes & (DirectoryBit | ReparseBit)) == DirectoryBit)
          DeleteContents(handle);
        // Unlink the opened entry, including junctions themselves; never walk their targets.
        uint disposition = 0x13; // delete, POSIX semantics, ignore read-only
        if (!SetFileInformationByHandle(handle, DispositionInfoEx, ref disposition, 4))
          throw new IOException("Could not retire Local Window source entry: " + Marshal.GetLastWin32Error());
      }
    }
  }

  private void RenameCheckout(string name) {
    byte[] bytes = System.Text.Encoding.Unicode.GetBytes(name);
    int nameOffset = IntPtr.Size * 2 + 4;
    int size = nameOffset + bytes.Length + 2;
    IntPtr buffer = Marshal.AllocHGlobal(size);
    try {
      Marshal.WriteInt32(buffer, 0, 0); // Never replace an entry.
      Marshal.WriteIntPtr(buffer, IntPtr.Size, parent.DangerousGetHandle());
      Marshal.WriteInt32(buffer, IntPtr.Size * 2, bytes.Length);
      Marshal.Copy(bytes, 0, IntPtr.Add(buffer, nameOffset), bytes.Length);
      Marshal.WriteInt16(buffer, nameOffset + bytes.Length, 0);
      IoStatus status;
      int result = NtSetInformationFile(checkout, out status, buffer, (uint)size, FileRenameInformation);
      if (result < 0)
        throw new IOException("Could not move Local Window checkout: 0x" + result.ToString("x8"));
    } finally {
      Marshal.FreeHGlobal(buffer);
    }
  }

  private static void MarkDeletePending(SafeFileHandle directory) {
    byte deleted = 1;
    if (!SetFileInformationByHandle(directory, DispositionInfo, ref deleted, 1))
      throw new IOException("Could not retire Local Window checkout: " + Marshal.GetLastWin32Error());
  }

  public void StageForGit() {
    string name = ".retire-" + originalName + "-" + Guid.NewGuid().ToString("N");
    RenameCheckout(name);
    stagedName = name;
    // Keep the registered name occupied while Git removes only its registration.
    // No contents have been discarded if Git refuses the operation.
    placeholder = OpenChild(parent, originalName, Delete | Attributes, FileCreate, DirectoryOnly);
    MarkDeletePending(placeholder);
  }

  public void RestoreAfterGitRefusal() {
    ReleasePlaceholder();
    if (stagedName == null) return;
    RenameCheckout(originalName);
    stagedName = null;
  }

  private void ReleasePlaceholder() {
    if (placeholder == null) return;
    placeholder.Dispose();
    placeholder = null;
  }

  public void Retire() {
    DeleteContents(checkout);
    MarkDeletePending(checkout);
  }

  public void Dispose() {
    ReleasePlaceholder();
    for (int i = pinned.Count - 1; i >= 0; i--) pinned[i].Dispose();
    pinned.Clear();
  }
}
