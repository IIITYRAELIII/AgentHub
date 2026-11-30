import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { trustedWindowsPowerShellPath } from "../process/system-boot-identity.mjs";
import { executeScopedBackupDeletion } from "../filesystem/sealed-runtime-executor.mjs";

const source = fileURLToPath(new URL("./windows-delete-verified-entry.cs", import.meta.url));
// Keep this caller's reviewed native body immutable through all admitted files.
// The new explicit path compiles this captured text, never rereads a mutable
// source pathname after admission. Existing receipt deletion remains unchanged.
const legacyNativeBody = readFileSync(source, "utf8");
export function queryInstallerWorkerRetired(worker) {
  if (process.platform !== "win32" || !Number.isSafeInteger(worker?.pid) || worker.pid <= 0 || !/^\d+$/u.test(worker.created ?? ""))
    return Promise.reject(Error("Installer worker native identity is required"));
  const script = "$ErrorActionPreference='Stop'; Add-Type -Path $env:AGENT_HUB_VERIFIED_DELETE_SOURCE; "
    + "[AgentHubVerifiedEntryDeletion]::ProcessRetired([int]$env:AGENT_HUB_WORKER_PID,$env:AGENT_HUB_WORKER_BIRTH)";
  return new Promise((resolve, reject) => execFile(trustedWindowsPowerShellPath(process.env),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      env: { ...process.env, AGENT_HUB_VERIFIED_DELETE_SOURCE: source, AGENT_HUB_WORKER_PID: String(worker.pid), AGENT_HUB_WORKER_BIRTH: worker.created },
      windowsHide: true, timeout: 20000, maxBuffer: 4096, encoding: "utf8",
    }, (error, stdout) => error ? reject(error) : /^(True|False)\s*$/u.test(stdout)
      ? resolve(stdout.trim() === "True") : reject(Error("Installer worker native reply unavailable"))));
}
const script = [
  "$ErrorActionPreference='Stop'",
  "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)",
  "Add-Type -Path $env:AGENT_HUB_VERIFIED_DELETE_SOURCE",
  "[AgentHubVerifiedEntryDeletion]::Delete($env:AGENT_HUB_VERIFIED_DELETE_PATH,",
  "  $env:AGENT_HUB_VERIFIED_DELETE_VOLUME, $env:AGENT_HUB_VERIFIED_DELETE_INDEX,",
  "  $env:AGENT_HUB_VERIFIED_DELETE_SIZE,",
  "  [bool]::Parse($env:AGENT_HUB_VERIFIED_DELETE_DIRECTORY),",
  "  $env:AGENT_HUB_VERIFIED_DELETE_TEST_BARRIER)",
  "'deleted'",
].join("\n");

export function deleteVerifiedWindowsEntry(target, identity, {
  execFileImpl = execFile,
  testBarrier = "",
  operationId = null,
} = {}) {
  if (process.platform !== "win32") {
    return Promise.reject(new Error("Handle-bound backup pruning requires Windows"));
  }
  if (!identity || !/^\d+$/u.test(String(identity.dev))
      || !/^\d+$/u.test(String(identity.ino))
      || !/^\d+$/u.test(String(identity.size))) {
    return Promise.reject(new Error("Verified deletion requires exact numeric receipt identity"));
  }
  const powershell = trustedWindowsPowerShellPath(process.env);
  const environment = { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, PATH: process.env.PATH };
  const entry = { path: path.resolve(target), dev: String(identity.dev), ino: String(identity.ino),
    size: String(identity.size), directory: Boolean(identity.directory) };
  const validate = reply => {
    if (reply !== "deleted") throw new Error("Verified deletion returned no receipt");
  };
  if (operationId && !testBarrier && execFileImpl === execFile) {
    const scoped = executeScopedBackupDeletion(source, powershell, environment, operationId, entry, validate);
    if (scoped) return scoped;
  }
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return new Promise((resolve, reject) => {
    execFileImpl(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      env: {
        ...environment,
        AGENT_HUB_VERIFIED_DELETE_SOURCE: source,
        AGENT_HUB_VERIFIED_DELETE_PATH: entry.path,
        AGENT_HUB_VERIFIED_DELETE_VOLUME: entry.dev,
        AGENT_HUB_VERIFIED_DELETE_INDEX: entry.ino,
        AGENT_HUB_VERIFIED_DELETE_SIZE: entry.size,
        AGENT_HUB_VERIFIED_DELETE_DIRECTORY: String(entry.directory),
        AGENT_HUB_VERIFIED_DELETE_TEST_BARRIER: String(testBarrier),
      },
      timeout: 20_000,
      maxBuffer: 16 * 1024,
      windowsHide: true,
      encoding: "utf8",
    }, (error, stdout) => {
      if (error) reject(error);
      else if (String(stdout).trim() !== "deleted") reject(new Error("Verified deletion returned no receipt"));
      else resolve();
    });
  });
}

// The explicit legacy backup owner supplies all retained anchor and ancestor
// identities. The existing native backup helper verifies/hash-pins those open
// handles through deletion; no transport/evidence owner is substituted.
export function deleteVerifiedLegacySnapshot(target, identity, anchors) {
  if (process.platform !== "win32") return Promise.reject(Error("Legacy snapshot deletion requires Windows"));
  const records = [identity, ...anchors];
  if (records.some(r => !/^\d+$/u.test(r.dev) || !/^\d+$/u.test(r.ino)
    || !/^\d+$/u.test(r.size) || !/^[a-f0-9]{64}$/u.test(r.sha256))) {
    return Promise.reject(Error("Legacy snapshot requires exact sealed identities/hashes"));
  }
  const parents = [...new Map(records.flatMap(r => r.parents).map(r => [path.resolve(r.path).toLowerCase(), r])).values()];
  const code = ["$ErrorActionPreference='Stop'", "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)",
    "Add-Type -TypeDefinition $env:AGENT_HUB_LEGACY_NATIVE_BODY", "$a=ConvertFrom-Json $env:AGENT_HUB_LEGACY_ANCHORS",
    "$p=ConvertFrom-Json $env:AGENT_HUB_LEGACY_PARENTS",
    "[AgentHubVerifiedEntryDeletion]::DeleteLegacySnapshot($env:AGENT_HUB_VERIFIED_DELETE_PATH,",
    "$env:AGENT_HUB_VERIFIED_DELETE_VOLUME,$env:AGENT_HUB_VERIFIED_DELETE_INDEX,$env:AGENT_HUB_VERIFIED_DELETE_SIZE,",
    "$env:AGENT_HUB_LEGACY_SHA,[string[]]@($a.path),[string[]]@($a.dev),[string[]]@($a.ino),[string[]]@($a.size),[string[]]@($a.sha256),",
    "[string[]]@($p.path),[string[]]@($p.dev),[string[]]@($p.ino))", "'deleted'"].join("\n");
  return new Promise((resolve, reject) => execFile(trustedWindowsPowerShellPath(process.env),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(code, "utf16le").toString("base64")], {
      windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024,
      // No execution deadline abandons an admitted destructive child.
      env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, PATH: process.env.PATH,
        AGENT_HUB_VERIFIED_DELETE_SOURCE: source, AGENT_HUB_VERIFIED_DELETE_PATH: path.resolve(target),
        AGENT_HUB_VERIFIED_DELETE_VOLUME: identity.dev, AGENT_HUB_VERIFIED_DELETE_INDEX: identity.ino,
        AGENT_HUB_VERIFIED_DELETE_SIZE: identity.size, AGENT_HUB_LEGACY_SHA: identity.sha256,
        AGENT_HUB_LEGACY_NATIVE_BODY: legacyNativeBody,
        AGENT_HUB_LEGACY_ANCHORS: JSON.stringify(anchors.map(({ path, dev, ino, size, sha256 }) => ({ path, dev, ino, size, sha256 }))),
        AGENT_HUB_LEGACY_PARENTS: JSON.stringify(parents) },
    }, (error, stdout) => error ? reject(error) : String(stdout).trim() === "deleted" ? resolve() : reject(Error("Legacy deletion reply unknown"))));
}
