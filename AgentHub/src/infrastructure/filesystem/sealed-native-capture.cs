using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

// Native capture owner effect boundary. External plan is an immutable archive
// receipt, never discovery/deletion authority by itself. Caller holds original
// Task/process/installation/maintenance leases and verified archive custody.
public static class AgentHubSealedNativeCapture {
  [StructLayout(LayoutKind.Sequential)] private struct FT { public uint Low, High; }
  [StructLayout(LayoutKind.Sequential)] private struct Info {
    public uint Attributes; public FT Creation, Access, Write;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern SafeFileHandle CreateFileW(string p,uint a,uint s,IntPtr sec,uint c,uint f,IntPtr t);
  [DllImport("kernel32.dll",SetLastError=true)] private static extern bool GetFileInformationByHandle(SafeFileHandle h,out Info i);
  [DllImport("kernel32.dll",SetLastError=true)] private static extern bool GetFileInformationByHandleEx(SafeFileHandle h,int c,IntPtr b,uint n);
  [DllImport("kernel32.dll",SetLastError=true)] private static extern bool SetFileInformationByHandle(SafeFileHandle h,int c,ref uint d,uint n);
  [DllImport("kernel32.dll",SetLastError=true)] private static extern bool DeviceIoControl(SafeFileHandle h,uint control,IntPtr input,uint inputBytes,byte[] output,uint outputBytes,out uint returned,IntPtr overlapped);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] private static extern uint GetFileAttributesW(string path);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] private static extern uint GetFinalPathNameByHandleW(SafeFileHandle h,StringBuilder name,uint size,uint flags);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] private static extern IntPtr FindFirstFileNameW(string path,uint flags,ref uint size,StringBuilder name);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] private static extern bool FindNextFileNameW(IntPtr search,ref uint size,StringBuilder name);
  [DllImport("kernel32.dll")] private static extern bool FindClose(IntPtr search);
  private const uint Read=0x80000000, Delete=0x10000, Attr=0x80, Reparse=0x400, DirBit=0x10;
  private const string DependencyJunction="AgentHub/node_modules";
  private static readonly StringComparer Case=StringComparer.OrdinalIgnoreCase;
  private sealed class Dir { public string Path,Relative; public SafeFileHandle Handle; }
  private sealed class Asset { public string Path,Hash; public ulong Volume,Index,Birth,Write,Change; public long Bytes; public bool Shared,EnforceTimes; }
  private static ulong Number(uint hi,uint lo) { return ((ulong)hi<<32)|lo; }
  private static string Long(string p) { return p.StartsWith(@"\\?\",StringComparison.Ordinal)?p:p.StartsWith(@"\\",StringComparison.Ordinal)?@"\\?\UNC\"+p.Substring(2):@"\\?\"+p; }
  private static Info Information(SafeFileHandle h,bool allowReparse=false) {
    Info i;if(h.IsInvalid||!GetFileInformationByHandle(h,out i))throw new IOException("capture-handle-unavailable:"+Marshal.GetLastWin32Error());
    if(!allowReparse&&(i.Attributes&Reparse)!=0)throw new IOException("capture-reparse-refused");return i;
  }
  private static void Streams(SafeFileHandle h,bool directory) {
    IntPtr b=Marshal.AllocHGlobal(65536);
    try {
      bool ok=GetFileInformationByHandleEx(h,7,b,65536);int e=Marshal.GetLastWin32Error();
      if(!ok){if(directory&&e==38)return;throw new IOException("capture-streams-unavailable:"+e);}
      if(Marshal.ReadInt32(b,0)!=0||Marshal.ReadInt32(b,4)!=14||Marshal.PtrToStringUni(IntPtr.Add(b,24),7)!="::$DATA"
        ||(directory&&Marshal.ReadInt64(b,8)!=0))throw new IOException("capture-extra-stream");
    }finally{Marshal.FreeHGlobal(b);}
  }
  private static long Allocated(SafeFileHandle h) {
    IntPtr b=Marshal.AllocHGlobal(24);
    try {if(!GetFileInformationByHandleEx(h,1,b,24))throw new IOException("capture-allocation-unavailable");return Marshal.ReadInt64(b);}
    finally{Marshal.FreeHGlobal(b);}
  }
  private static ulong ChangeTime(SafeFileHandle h) {
    IntPtr b=Marshal.AllocHGlobal(40);
    try {if(!GetFileInformationByHandleEx(h,0,b,40))throw new IOException("capture-change-time-unavailable");return (ulong)Marshal.ReadInt64(b,24);}
    finally{Marshal.FreeHGlobal(b);}
  }
  private static SafeFileHandle Open(string p,bool directory,bool destructive,bool shared) {
    SafeFileHandle h=CreateFileW(p,Attr|(directory?0:Read)|(destructive?Delete:0),destructive?1u:3u,IntPtr.Zero,3,0x200000|(directory?0x2000000u:0),IntPtr.Zero);
    try {Info i=Information(h);if(((i.Attributes&DirBit)!=0)!=directory||(!directory&&i.Links!=1&&!shared))throw new IOException("capture-type-or-hardlink-refused");Streams(h,directory);return h;}
    catch{h.Dispose();throw;}
  }
  private static string Hash(Stream stream) {using(SHA256 h=SHA256.Create())return BitConverter.ToString(h.ComputeHash(stream)).Replace("-","").ToLowerInvariant();}
  private static void DisposeEntry(SafeFileHandle h) {uint f=0x13;if(!SetFileInformationByHandle(h,21,ref f,4))throw new IOException("capture-disposition-refused:"+Marshal.GetLastWin32Error());}
  private static SafeFileHandle OpenDeadDependencyJunction(string name,Dictionary<string,object> proof,bool destructive) {
    // Open the mount-point entry itself, deny retargeting/rename while held,
    // and use the same verified handle for disposition.
    var h=CreateFileW(name,Attr|(destructive?Delete:0),1,IntPtr.Zero,3,0x2200000,IntPtr.Zero);
    try {
      Info entry=Information(h,true);
      if((entry.Attributes&(DirBit|Reparse))!=(DirBit|Reparse)||entry.Links!=1)throw new IOException("capture-dependency-junction-type");
      Match(entry,Map(proof["identity"]));
      byte[] raw=new byte[16384];uint returned;
      const uint GetReparsePoint=0x000900a8, MountPointTag=0xa0000003;
      if(!DeviceIoControl(h,GetReparsePoint,IntPtr.Zero,0,raw,(uint)raw.Length,out returned,IntPtr.Zero)
        ||returned<16||BitConverter.ToUInt32(raw,0)!=MountPointTag
        ||returned!=8+BitConverter.ToUInt16(raw,4))throw new IOException("capture-dependency-mount-point-refused");
      int offset=16+BitConverter.ToUInt16(raw,8),length=BitConverter.ToUInt16(raw,10);
      string target=(string)proof["target"];
      if(length==0||length%2!=0||offset%2!=0||offset+length>returned
        ||!Case.Equals(Encoding.Unicode.GetString(raw,offset,length),@"\??\"+target))
        throw new IOException("capture-dependency-junction-target-changed");
      uint attributes=GetFileAttributesW(Full(target));
      int error=Marshal.GetLastWin32Error();
      if(attributes!=uint.MaxValue||(error!=2&&error!=3))throw new IOException("capture-dependency-junction-target-present-or-unknown");
      Streams(h,true);
      return h;
    }catch{h.Dispose();throw;}
  }
  // NTFS link names are relative to the file's volume. Anchor the pool prefix
  // to the opened data directory so drive aliases do not change classification.
  private sealed class PoolAliases : IDisposable {
    private readonly SafeFileHandle data;
    private readonly uint volume;
    private readonly string prefix;
    private readonly StringBuilder name=new StringBuilder(32768);
    public PoolAliases(string dataDir) {
      data=CreateFileW(Full(dataDir),Attr,3,IntPtr.Zero,3,0x2200000,IntPtr.Zero);
      try {
        Info i=Information(data);
        if((i.Attributes&DirBit)==0)throw new IOException("capture-pool-anchor-refused");
        volume=i.Volume;
        const uint volumeNameNone=4;
        uint length=GetFinalPathNameByHandleW(data,name,(uint)name.Capacity,volumeNameNone);
        if(length==0||length>=name.Capacity||name[0]!='\\')throw new IOException("capture-pool-anchor-unavailable");
        prefix=name.ToString().TrimEnd('\\')+@"\native-git-objects\sha1\";
      }catch{data.Dispose();throw;}
    }
    public bool Contains(string target,Info file) {
      if(file.Links<2||file.Volume!=volume)return false;
      uint size=(uint)name.Capacity;
      IntPtr search=FindFirstFileNameW(target,0,ref size,name);
      if(search==new IntPtr(-1))throw new IOException("capture-hardlink-names-unavailable:"+Marshal.GetLastWin32Error());
      try {
        uint count=0;
        do {
          if(name.ToString().StartsWith(prefix,StringComparison.OrdinalIgnoreCase))return true;
          if(++count>file.Links)throw new IOException("capture-hardlink-names-changed");
          size=(uint)name.Capacity;
        }while(FindNextFileNameW(search,ref size,name));
        if(Marshal.GetLastWin32Error()!=38||count!=file.Links)throw new IOException("capture-hardlink-names-changed");
        return false;
      }finally{FindClose(search);}
    }
    public void Dispose(){data.Dispose();}
  }
  private static string Full(string value) {
    string full=Path.GetFullPath(value).TrimEnd('\\','/');
    if(!Path.IsPathRooted(value)||Case.Equals(full,Path.GetPathRoot(full).TrimEnd('\\','/')))throw new IOException("capture-root-refused");return Long(full);
  }
  private static string Relative(string v) {
    if(String.IsNullOrEmpty(v)||Path.IsPathRooted(v)||v.Contains("\\")||v.Contains(":"))throw new IOException("capture-relative-refused");
    foreach(char c in v)if(Char.IsControl(c)||"<>\"|?*".IndexOf(c)>=0)throw new IOException("capture-relative-refused");
    foreach(string n in v.Split('/'))if(n==""||n=="."||n==".."||n.EndsWith(".")||n.EndsWith(" "))throw new IOException("capture-relative-refused");
    return v;
  }
  private static List<SafeFileHandle> Ancestors(string root) {
    var result=new List<SafeFileHandle>();var names=new List<string>();string parent=Path.GetDirectoryName(root);
    while(!String.IsNullOrEmpty(parent)){names.Add(parent);string n=Path.GetDirectoryName(parent);if(n==parent)break;parent=n;}
    names.Reverse();
    try {
      foreach(string n in names){var h=CreateFileW(n,Attr,3,IntPtr.Zero,3,0x2200000,IntPtr.Zero);result.Add(h);if((Information(h).Attributes&DirBit)==0)throw new IOException("capture-ancestor-refused");}
      return result;
    }catch{foreach(var h in result)h.Dispose();throw;}
  }
  private static Dictionary<string,object> Map(object v) {var d=v as Dictionary<string,object>;if(d==null)throw new IOException("capture-plan-malformed");return d;}
  private static ulong U(object v) {return ulong.Parse(Convert.ToString(v,CultureInfo.InvariantCulture),CultureInfo.InvariantCulture);}
  private static long L(object v) {return long.Parse(Convert.ToString(v,CultureInfo.InvariantCulture),CultureInfo.InvariantCulture);}
  private static ulong Time(object value) {return Convert.ToUInt64(decimal.Truncate(decimal.Parse(Convert.ToString(value,CultureInfo.InvariantCulture),CultureInfo.InvariantCulture)/100m)+116444736000000000m);}
  private static ulong Birth(Dictionary<string,object> d) {return Time(d["birthtimeNs"]);}
  private static void Match(Info i,Dictionary<string,object> d) {
    if(i.Volume!=U(d["dev"])||Number(i.IndexHigh,i.IndexLow)!=U(d["ino"])||Number(i.Creation.High,i.Creation.Low)!=Birth(d))throw new IOException("capture-physical-identity-changed");
  }
  private static void Match(SafeFileHandle h,Asset a) {
    Info i=Information(h);
    if(i.Volume!=a.Volume||Number(i.IndexHigh,i.IndexLow)!=a.Index||Number(i.Creation.High,i.Creation.Low)!=a.Birth
      ||Number(i.SizeHigh,i.SizeLow)!=(ulong)a.Bytes||(!a.Shared&&i.Links!=1))throw new IOException("capture-file-identity-changed");
    if(a.EnforceTimes&&(Number(i.Write.High,i.Write.Low)!=a.Write||ChangeTime(h)!=a.Change))throw new IOException("capture-file-content-time-changed");
  }
  private static bool Empty(string p) {using(var e=Directory.EnumerateFileSystemEntries(p).GetEnumerator())return !e.MoveNext();}
  private static void Mode() {AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling",false);AppContext.SetSwitch("Switch.System.IO.BlockLongPaths",false);}
  private static JavaScriptSerializer Serializer() {return new JavaScriptSerializer{MaxJsonLength=int.MaxValue,RecursionLimit=128};}

  // Per-invocation diagnostics only. The single verified producer serializes
  // requests; this carries no target handle, verification or deletion authority.
  private sealed class RetirementTiming {
    public readonly Dictionary<string,object> Values=new Dictionary<string,object>{{"version",1},{"planMs",0.0},{"prevalidateMs",0.0},{"hashUnlinkMs",0.0},{"directoryCleanupMs",0.0},
      {"planFiles",0},{"planDirectories",0},{"validatedFiles",0},{"validatedDirectories",0},{"hashedFiles",0},{"hashedBytes",0L},{"unlinkedFiles",0}};
    private readonly System.Diagnostics.Stopwatch total=System.Diagnostics.Stopwatch.StartNew();
    private readonly System.Diagnostics.Stopwatch phase=System.Diagnostics.Stopwatch.StartNew();
    private string current="planMs";
    public void Next(string name){Values[current]=(double)Values[current]+phase.Elapsed.TotalMilliseconds;phase.Restart();current=name;}
    public void Increment(string name){Values[name]=Convert.ToInt64(Values[name])+1L;}
    public string Finish(){Values[current]=(double)Values[current]+phase.Elapsed.TotalMilliseconds;Values["nativeMs"]=total.Elapsed.TotalMilliseconds;return Serializer().Serialize(Values);}
  }
  private static string lastRetirementTimings="{}";
  public static string LastRetirementTimings(){return lastRetirementTimings;}

  public static string Retire(string selectedRoot,string planPath,string planHash,bool allowPartial) {
    var timing=new RetirementTiming();lastRetirementTimings="{}";
    try{return RetireCore(selectedRoot,planPath,planHash,allowPartial,timing,false);}
    finally{lastRetirementTimings=timing.Finish();}
  }
  public static string DisposeConsumable(string selectedRoot,string planPath,string planHash,bool allowPartial,string batchKind,string dataDir,string remainderJson) {
    var timing=new RetirementTiming();lastRetirementTimings="{}";
    try {
      if(batchKind!=""&&batchKind!="ordinary"&&batchKind!="shared-git")throw new IOException("capture-disposal-batch-kind");
      var checkpoint=String.IsNullOrEmpty(remainderJson)?null:Map(Serializer().DeserializeObject(remainderJson));
      if(checkpoint!=null&&(!allowPartial||batchKind==""))throw new IOException("capture-remainder-authority-missing");
      using(var pool=batchKind==""?null:new PoolAliases(dataDir))
        return RetireCore(selectedRoot,planPath,planHash,allowPartial,timing,true,batchKind,pool,checkpoint);
    }
    finally{lastRetirementTimings=timing.Finish();}
  }
  // Every positive batch consumes the next names in this native sort order.
  // Infer a legacy prefix from the receipt alone, before looking at survivors.
  private static int RemovedPrefix(List<string> ordered,Dictionary<string,Asset> files,bool junction,Dictionary<string,object> checkpoint) {
    long batches=L(checkpoint["batches"]),logicalBytes=L(checkpoint["logicalBytes"]),lastBytes=L(checkpoint["lastBytes"]);
    int lastFiles=Convert.ToInt32(checkpoint["lastFiles"]),junctionCount=junction?1:0;
    int lastNamedFiles=lastFiles-(batches==1?junctionCount:0);
    int saved=checkpoint.ContainsKey("removedPrefix")?Convert.ToInt32(checkpoint["removedPrefix"]):-1;
    if(batches<1||logicalBytes<0||lastBytes<0||lastFiles<1||lastFiles>64||lastNamedFiles<0
      ||batches>ordered.Count+(long)junctionCount||saved>ordered.Count)throw new IOException("capture-remainder-checkpoint-invalid");
    var prefixBytes=new long[ordered.Count+1];
    int match=-1;
    for(int count=0;count<=ordered.Count;count++) {
      if(count>0)prefixBytes[count]=checked(prefixBytes[count-1]+files[ordered[count-1]].Bytes);
      if(prefixBytes[count]>logicalBytes)break;
      long previousEffects=count+(long)junctionCount-lastFiles;
      if((saved>=0&&count!=saved)||prefixBytes[count]!=logicalBytes||count<lastNamedFiles
        ||previousEffects<batches-1||previousEffects>64*(batches-1)
        ||prefixBytes[count]-prefixBytes[count-lastNamedFiles]!=lastBytes)continue;
      if(match>=0)throw new IOException("capture-remainder-checkpoint-ambiguous");
      match=count;
    }
    if(match<0)throw new IOException("capture-remainder-checkpoint-mismatch");
    return match;
  }
  private static string RetireCore(string selectedRoot,string planPath,string planHash,bool allowPartial,RetirementTiming timing,bool disposal,string batchKind="",PoolAliases pool=null,Dictionary<string,object> checkpoint=null) {
    Mode();string root=Full(selectedRoot);var ancestors=Ancestors(root);var dirs=new List<Dir>();
    try {
      Dictionary<string,object> plan;
      // Hold the external derivative proof file while deleting. Its hash binds
      // the original Git archive; it is outside the retiring root.
      using(var ph=Open(Full(planPath),false,false,false))
      using(var ps=new FileStream(ph,FileAccess.Read)) {
        if(Hash(ps)!=planHash)throw new IOException("capture-plan-hash-changed");ps.Position=0;
        using(var reader=new StreamReader(ps,new UTF8Encoding(false,true),true,4096,true))plan=Map(Serializer().DeserializeObject(reader.ReadToEnd()));
        bool disposalPlan=plan.ContainsKey("kind")&&Convert.ToString(plan["kind"])=="explicit-consumable-disposal-plan-v1";
        if(disposal!=disposalPlan)throw new IOException("capture-disposal-authority-mismatch");
        Dictionary<string,object> junction=plan.ContainsKey("deadDependencyJunction")?Map(plan["deadDependencyJunction"]):null;
        if(junction!=null&&(!disposal||batchKind==""))throw new IOException("capture-dependency-junction-authority-mismatch");
        if(!Case.Equals(Path.GetFullPath((string)plan["repository"]),Path.GetFullPath(selectedRoot)))throw new IOException("capture-plan-root-mismatch");
        timing.Next("prevalidateMs");
        var rh=Open(root,true,true,false);dirs.Add(new Dir{Path=root,Relative="",Handle=rh});Match(Information(rh),Map(plan["root"]));
        timing.Increment("validatedDirectories");
        var files=new Dictionary<string,Asset>(Case);var expectedDirs=new Dictionary<string,Dictionary<string,object>>(Case);
        foreach(object value in (object[])plan["files"]) {
          var f=Map(value);var id=Map(f["identity"]);string relative=Relative((string)f["path"]);
          string hash=(string)id["sha256"];if(hash.Length!=64)throw new IOException("capture-hash-malformed");
          bool shared=f.ContainsKey("sharedObject")&&Convert.ToBoolean(f["sharedObject"]);
          bool disposableLink=f.ContainsKey("disposableSharedLink")&&Convert.ToBoolean(f["disposableSharedLink"]);
          if(disposableLink&&!disposal)throw new IOException("capture-disposal-link-refused");
          if(shared&&(!f.ContainsKey("objectFile")||!Convert.ToBoolean(f["objectFile"])||!relative.StartsWith(".git/objects/",StringComparison.Ordinal)))throw new IOException("capture-shared-object-refused");
          bool objectFile=f.ContainsKey("objectFile")&&Convert.ToBoolean(f["objectFile"]);
          files.Add(relative,new Asset{Path=relative,Hash=hash,Volume=U(id["dev"]),Index=U(id["ino"]),Birth=Birth(id),Bytes=L(id["bytes"]),Shared=shared||disposableLink,
            EnforceTimes=disposal?!disposableLink:!objectFile,Write=objectFile&&!disposal?0:Time(f["writeTimeNs"]),Change=objectFile&&!disposal?0:Time(f["changeTimeNs"])});
        }
        foreach(object value in (object[])plan["directories"]){var d=Map(value);string relative=(string)d["path"];if(relative!="")expectedDirs.Add(Relative(relative),Map(d["identity"]));}
        var ordered=new List<string>(files.Keys);ordered.Sort(Case);
        int prefix=checkpoint==null?0:RemovedPrefix(ordered,files,junction!=null,checkpoint);
        var expectedRemainder=checkpoint==null?null:new HashSet<string>(ordered.GetRange(prefix,ordered.Count-prefix),Case);
        timing.Values["planFiles"]=files.Count;timing.Values["planDirectories"]=expectedDirs.Count+1;
        int found=0,foundDirs=0;string junctionName=null;
        for(int n=0;n<dirs.Count;n++)foreach(string child in Directory.EnumerateFileSystemEntries(dirs[n].Path)) {
          string relative=child.Substring(root.Length+1).Replace('\\','/');var attrs=File.GetAttributes(child);
          if((attrs&FileAttributes.ReparsePoint)!=0){
            if(checkpoint!=null&&relative==DependencyJunction)throw new IOException("capture-remainder-junction-restored");
            if(junction==null||relative!=DependencyJunction)throw new IOException("capture-reparse-refused");
            using(OpenDeadDependencyJunction(child,junction,false)){}
            junctionName=child;continue;
          }
          if((attrs&FileAttributes.Directory)!=0){
            Dictionary<string,object> id;if(!expectedDirs.TryGetValue(relative,out id))throw new IOException("capture-unexpected-directory");
            var h=Open(child,true,true,false);dirs.Add(new Dir{Path=child,Relative=relative,Handle=h});Match(Information(h),id);foundDirs++;timing.Increment("validatedDirectories");
          }else{
            Asset a;if(!files.TryGetValue(relative,out a))throw new IOException("capture-unexpected-file");
            if(expectedRemainder!=null&&(relative!=a.Path||!expectedRemainder.Remove(relative)))throw new IOException("capture-remainder-file-unexpected");
            using(var h=Open(child,false,true,a.Shared))Match(h,a);found++;timing.Increment("validatedFiles");
          }
        }
        if(expectedRemainder!=null&&expectedRemainder.Count!=0)throw new IOException("capture-remainder-file-missing");
        if(!allowPartial&&(found!=files.Count||foundDirs!=expectedDirs.Count||(junction!=null&&junctionName==null)))throw new IOException("capture-missing-without-original");
        timing.Next("hashUnlinkMs");
        int removed=0,sharedRemoved=0;long bytes=0,allocation=0;var clock=System.Diagnostics.Stopwatch.StartNew();
        string nextBatch=null;
        if(junctionName!=null&&batchKind=="ordinary"){
          using(var h=OpenDeadDependencyJunction(junctionName,junction,true))DisposeEntry(h);
          removed++;timing.Increment("unlinkedFiles");
        }
        for(int index=prefix;index<ordered.Count;index++) {
          string relative=ordered[index];
          Asset a=files[relative];string target=root+"\\"+relative.Replace('/','\\');
          if(!File.Exists(target)){if(allowPartial&&checkpoint==null)continue;throw new IOException("capture-file-disappeared");}
          if(removed>=64||(removed>0&&(bytes+a.Bytes>256L*1024*1024||clock.ElapsedMilliseconds>=10000))){
            if(batchKind=="shared-git")nextBatch=batchKind;
            break;
          }
          using(var h=Open(target,false,true,a.Shared))using(var stream=new FileStream(h,FileAccess.Read)) {
            Match(h,a);
            if(batchKind!=""){
              string kind=pool.Contains(target,Information(h))?"shared-git":"ordinary";
              if(kind!=batchKind){nextBatch=kind;break;}
            }
            string digest=Hash(stream);timing.Increment("hashedFiles");timing.Values["hashedBytes"]=Convert.ToInt64(timing.Values["hashedBytes"])+a.Bytes;
            if(digest!=a.Hash)throw new IOException("capture-file-hash-changed");Match(h,a);
            Info i=Information(h);
            if(batchKind=="ordinary"&&pool.Contains(target,i)){nextBatch="shared-git";break;}
            if(i.Links==1)allocation+=Allocated(h);else sharedRemoved++;
            DisposeEntry(h);
            timing.Increment("unlinkedFiles");
          }
          removed++;bytes+=a.Bytes;
        }
        timing.Next("directoryCleanupMs");
        // A shared Git batch owns only names in the pool's effect window.
        // Ordinary batches finish empty-directory removal outside its lease.
        bool complete=false;
        if(batchKind!="shared-git"&&(removed>0||nextBatch==null)){
          for(int n=dirs.Count-1;n>0;n--)if(Empty(dirs[n].Path)){Streams(dirs[n].Handle,true);DisposeEntry(dirs[n].Handle);dirs[n].Handle.Dispose();}
          complete=Empty(root);
        }
        if(batchKind=="shared-git"&&nextBatch==null)nextBatch="ordinary";
        if(complete&&checkpoint!=null&&prefix+removed!=ordered.Count)throw new IOException("capture-remainder-file-missing");
        if(complete){Streams(rh,true);Match(Information(rh),Map(plan["root"]));DisposeEntry(rh);}
        var result=new Dictionary<string,object>{{"status",complete?"complete":"partial"},{"files",removed},{"logicalBytes",bytes},{"allocatedBytesUnlinked",allocation},{"sharedObjectsUnlinked",sharedRemoved}};
        if(checkpoint!=null)result.Add("removedPrefix",prefix+removed);
        if(nextBatch!=null)result.Add("nextBatch",nextBatch);
        return Serializer().Serialize(result);
      }
    }finally{for(int n=dirs.Count-1;n>=0;n--)dirs[n].Handle.Dispose();for(int n=ancestors.Count-1;n>=0;n--)ancestors[n].Dispose();}
  }

  // Exact selected roots only, no filesystem discovery policy or deletion.
  public static string Measure(string rootsJson){return Measure(rootsJson,"");}
  public static string Measure(string rootsJson,string junctionJson) {
    Mode();var roots=(object[])Serializer().DeserializeObject(rootsJson);var unique=new Dictionary<string,long>();var records=new List<object>();long logical=0;int count=0;
    var junction=String.IsNullOrEmpty(junctionJson)?null:Map(Serializer().DeserializeObject(junctionJson));
    if(junction!=null&&roots.Length!=1)throw new IOException("capture-measure-junction-root");
    foreach(string selected in roots) {
      string root=Full(selected);var ancestors=Ancestors(root);var dirs=new List<Dir>();long local=0;
      bool foundJunction=false;
      try{
        dirs.Add(new Dir{Path=root,Relative="",Handle=Open(root,true,false,false)});
        for(int n=0;n<dirs.Count;n++)foreach(string child in Directory.EnumerateFileSystemEntries(dirs[n].Path)){
          var attrs=File.GetAttributes(child);
          if((attrs&FileAttributes.ReparsePoint)!=0){
            if(junction==null||child.Substring(root.Length+1).Replace('\\','/')!=DependencyJunction)throw new IOException("capture-measure-reparse");
            using(OpenDeadDependencyJunction(child,junction,false)){}
            foundJunction=true;continue;
          }
          if((attrs&FileAttributes.Directory)!=0)dirs.Add(new Dir{Path=child,Handle=Open(child,true,false,false)});
          else using(var h=Open(child,false,false,true)){Info i=Information(h);long size=(long)Number(i.SizeHigh,i.SizeLow);long allocated=Allocated(h);string id=i.Volume+":"+Number(i.IndexHigh,i.IndexLow);if(unique.ContainsKey(id)&&unique[id]!=allocated)throw new IOException("capture-allocation-drift");unique[id]=allocated;logical+=size;local+=size;count++;}
        }
        if(junction!=null&&!foundJunction)throw new IOException("capture-measure-dependency-junction-missing");
        records.Add(new Dictionary<string,object>{{"root",selected},{"logicalBytes",local}});
      }finally{for(int n=dirs.Count-1;n>=0;n--)dirs[n].Handle.Dispose();foreach(var h in ancestors)h.Dispose();}
    }
    long total=0;foreach(long n in unique.Values)total+=n;
    return Serializer().Serialize(new Dictionary<string,object>{{"files",count},{"uniqueFiles",unique.Count},{"logicalBytes",logical},{"uniqueAllocatedBytes",total},{"roots",records}});
  }
  public static string UnlinkObjectAlias(string selected,string identityJson) {
    Mode();string target=Full(selected);var ancestors=Ancestors(target);
    try{
      var id=Map(Serializer().DeserializeObject(identityJson));var a=new Asset{Volume=U(id["dev"]),Index=U(id["ino"]),Birth=Birth(id),Bytes=L(id["bytes"]),Hash=(string)id["sha256"],Shared=true};
      using(var h=Open(target,false,true,true))using(var stream=new FileStream(h,FileAccess.Read)){
        Match(h,a);if(Information(h).Links<2||Hash(stream)!=a.Hash)throw new IOException("capture-object-alias-unproven");
        Match(h,a);DisposeEntry(h);
      }
      return "{\"status\":\"unlinked\"}";
    }finally{foreach(var h in ancestors)h.Dispose();}
  }
}
