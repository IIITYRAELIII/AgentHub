import { fstatSync, lstatSync, openSync } from "node:fs";
import { commitNativeLinkedCheckpoint } from "../persistence/maintenance-operation-store.mjs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { trustedWindowsPowerShellPath } from "../process/system-boot-identity.mjs";

export const nativeLinkedCheckpointWorkerPath = fileURLToPath(import.meta.url);
const source = fileURLToPath(new URL("./sealed-native-capture.cs", import.meta.url));

function unproven(message = "Owned object links changed before completion") {
  return Object.assign(new Error(message), { code: "NATIVE_OBJECT_STORAGE_UNPROVEN" });
}

function assertLink(fd, entry) {
  const stat = fstatSync(fd, { bigint: true });
  if (!(entry.directory ? stat.isDirectory() : stat.isFile()) ||
      String(stat.dev) !== entry.dev || String(stat.ino) !== entry.ino || String(stat.birthtimeNs) !== entry.birthtimeNs ||
      (!entry.directory && (String(stat.size) !== entry.bytes ||
        String(stat.mtimeNs) !== entry.mtimeNs || String(stat.ctimeNs) !== entry.ctimeNs))) {
    throw unproven();
  }
  return stat;
}

function holdLinkMetadata(inventory) {
  const opened = new Map();
  const directories = new Map();
  for (const entry of inventory) {
    const identity = entry.dev + ":" + entry.ino;
    if (!opened.has(identity)) {
      // These descriptors are opened once while native custody holds the names.
      // The process owns both sets of handles until it exits.
      const fd = openSync(entry.path, "r");
      assertLink(fd, entry);
      opened.set(identity, { fd, entry });
    }
    if (entry.directory) directories.set(entry.path, opened.get(identity));
  }
  return { links: [...opened.values()], directories };
}

function prepareAlternatesFence(alternates, directories) {
  const info = directories.get(path.dirname(alternates));
  if (!info || path.basename(alternates) !== "alternates") throw unproven();
  const before = assertLink(info.fd, info.entry);
  if (lstatSync(alternates, { throwIfNoEntry: false })) throw unproven("Native consumer cannot borrow objects");
  return () => {
    const current = assertLink(info.fd, info.entry);
    if (current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs) {
      throw unproven("Native consumer alternates directory changed before completion");
    }
  };
}

function assertOwner(ownerPid) {
  try {
    if (!process.connected || process.ppid !== ownerPid) throw unproven();
    process.kill(ownerPid, 0);
  } catch {
    throw unproven("Native linked checkpoint owner is unavailable");
  }
}

function transferNativeObjectLinks(inventory) {
  const script = [
    "$ErrorActionPreference='Stop'", "$ProgressPreference='SilentlyContinue'",
    "$net=[System.Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()",
    "Add-Type -Path $env:AGENT_HUB_CAPTURE_SOURCE -ReferencedAssemblies @((Join-Path $net 'System.Web.Extensions.dll'),(Join-Path $net 'System.dll'))",
    "$reader=[IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.UTF8Encoding]::new($false,$true),$false)",
    "$lease=$null",
    "try {",
    "  $ownerPid=[int]$reader.ReadLine()",
    "  $lease=[AgentHubSealedNativeCapture+ObjectLinkLease]::Acquire($reader.ReadLine(),$ownerPid)",
    "  $lease.TransferToCheckpoint()",
    "  [Console]::WriteLine('transferred')",
    "} finally { if ($null -ne $lease) { $lease.Dispose() }; $reader.Dispose() }",
  ].join("\n");
  return new Promise((resolve, reject) => {
    const helper = spawn(trustedWindowsPowerShellPath(process.env), ["-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
        AGENT_HUB_CAPTURE_SOURCE: source } });
    let stdout = "", failed = false;
    helper.stdout.on("data", bytes => {
      if (stdout.length + bytes.length <= 64) stdout += bytes.toString("utf8");
      else failed = true;
    });
    helper.stderr.on("data", () => { failed = true; });
    helper.on("error", () => { failed = true; });
    helper.stdin.on("error", () => { failed = true; });
    helper.once("close", (code, signal) => {
      if (failed || code !== 0 || signal || stdout.trim() !== "transferred") reject(unproven());
      else resolve();
    });
    helper.stdin.end(process.pid + "\n" + JSON.stringify(inventory) + "\n", "utf8");
  });
}

function serveCheckpoint() {
  process.once("message", async initial => {
    try {
      const { ownerPid } = initial;
      assertOwner(ownerPid);
      await transferNativeObjectLinks(initial.inventory);
      const { links, directories } = holdLinkMetadata(initial.inventory);
      process.on("message", ({ database, alternates, transition }) => {
        try {
          assertOwner(ownerPid);
          const assertAlternates = prepareAlternatesFence(alternates, directories);
          const result = commitNativeLinkedCheckpoint(database, transition, () => {
            for (const { fd, entry } of links) assertLink(fd, entry);
            assertAlternates();
            assertOwner(ownerPid);
          });
          process.send({ result });
        } catch (error) {
          process.send({ error: { code: error.code, errcode: error.errcode, message: error.message } });
        }
      });
      if (process.connected) process.send({ result: "held" });
    } catch (error) {
      if (process.connected) process.send({ error: { code: error.code, message: error.message } });
    }
  });
  // All duplicated kernel handles terminate with this dedicated process.
  process.on("disconnect", () => process.exit(0));
}

if (process.send && process.argv[1] && path.resolve(process.argv[1]) === nativeLinkedCheckpointWorkerPath) {
  serveCheckpoint();
}
