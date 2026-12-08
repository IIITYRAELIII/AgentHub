import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { trustedWindowsPowerShellPath } from "../process/system-boot-identity.mjs";
import { executeScopedCaptureRetirement, withSealedRuntimeExecutor } from "./sealed-runtime-executor.mjs";
import { measureTaskOperation, recordTaskOperationTiming } from "../process/task-operation-timing.mjs";
const source = fileURLToPath(new URL("./sealed-native-capture.cs", import.meta.url));
function run(mode, input) {
  if (process.platform !== "win32") return Promise.reject(new Error("native-capture-platform-unavailable"));
  const script = [
    "$ErrorActionPreference='Stop'", "$ProgressPreference='SilentlyContinue'",
    "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)",
    "$net=[System.Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()",
    "Add-Type -Path $env:AGENT_HUB_CAPTURE_SOURCE -ReferencedAssemblies @((Join-Path $net 'System.Web.Extensions.dll'),(Join-Path $net 'System.dll'))",
    "$b=ConvertFrom-Json $env:AGENT_HUB_CAPTURE_INPUT",
    mode === "measure" ? "[AgentHubSealedNativeCapture]::Measure([string]$b.roots,[string]$b.junction)"
      : mode === "alias" ? "[AgentHubSealedNativeCapture]::UnlinkObjectAlias([string]$b.path,[string]$b.identity)"
      : "[AgentHubSealedNativeCapture]::Retire([string]$b.root,[string]$b.plan,[string]$b.sha256,[bool]$b.allowPartial)",
  ].join("\n");
  return new Promise((resolve, reject) => {
    const child = spawn(trustedWindowsPowerShellPath(process.env), ["-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
        AGENT_HUB_CAPTURE_SOURCE: source, AGENT_HUB_CAPTURE_INPUT: JSON.stringify(input) } });
    const stdout = [], stderr = [];
    let stdoutBytes = 0, stderrBytes = 0, overflow = false, failure;
    child.stdout.on("data", bytes => {
      stdoutBytes += bytes.length;
      if (stdoutBytes > 128 * 1024) overflow = true;
      else stdout.push(bytes);
    });
    child.stderr.on("data", bytes => {
      stderrBytes += bytes.length;
      if (stderrBytes > 64 * 1024) overflow = true;
      else stderr.push(bytes);
    });
    child.on("error", e => { failure = e; });
    // Always drain/join the destructive child. No transport timeout kills it.
    child.on("close", (code, signal) => {
      if (failure) return reject(failure);
      const diagnostic = Buffer.concat(stderr).toString("utf8");
      if (code !== 0 || signal || diagnostic.trim() || overflow) return reject(new Error("native-capture-outcome-unknown:" + code + ":" + diagnostic.slice(0, 4096)));
      try { resolve(JSON.parse(Buffer.concat(stdout).toString("utf8"))); } catch { reject(new Error("native-capture-outcome-unknown:invalid-result")); }
    });
  });
}
export async function retireSealedNativeCapture(root, plan, sha256, {
  allowPartial = false, onProducerClose, explicitDisposal = false, batchKind = "", dataDir, remainder,
} = {}) {
  if (!path.isAbsolute(root) || !path.isAbsolute(plan) || !/^[a-f0-9]{64}$/u.test(sha256) || typeof allowPartial !== "boolean" || typeof explicitDisposal !== "boolean") throw new TypeError("Exact native capture proof required");
  if (!["", "ordinary", "shared-git"].includes(batchKind)
      || (batchKind && (!explicitDisposal || !path.isAbsolute(dataDir ?? "")))) throw new TypeError("Invalid disposal batch kind");
  if (remainder !== undefined && (!allowPartial || !batchKind || !remainder
      || !["batches", "logicalBytes", "lastFiles", "lastBytes"].every(key => Number.isSafeInteger(remainder[key]) && remainder[key] >= 0)
      || remainder.batches < 1 || remainder.lastFiles < 1 || remainder.lastFiles > 64
      || (remainder.removedPrefix !== undefined && (!Number.isSafeInteger(remainder.removedPrefix) || remainder.removedPrefix < 0)))) {
    throw new TypeError("Invalid disposal remainder checkpoint");
  }
  const validate = raw => {
    const result = JSON.parse(raw);
    if (!["complete", "partial"].includes(result.status) || !Number.isSafeInteger(result.files) || result.files < 0 || result.files > 64
        || !["logicalBytes", "allocatedBytesUnlinked", "sharedObjectsUnlinked"].every(k => Number.isSafeInteger(result[k]) && result[k] >= 0)
        || (remainder !== undefined && (!Number.isSafeInteger(result.removedPrefix) || result.removedPrefix < result.files
          || (remainder.removedPrefix !== undefined && result.removedPrefix !== remainder.removedPrefix + result.files)))
        || (result.nextBatch !== undefined && (!batchKind || result.status !== "partial"
          || !["ordinary", "shared-git"].includes(result.nextBatch)))) throw new Error("native-capture-outcome-unknown:invalid-metrics");
    return result;
  };
  return measureTaskOperation("native-retire:native-call", () => withSealedRuntimeExecutor(async () => {
    try {
      const result = await executeScopedCaptureRetirement(source, trustedWindowsPowerShellPath(process.env), {
        SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
        AGENT_HUB_CAPTURE_SOURCE: source, AGENT_HUB_CAPTURE_INPUT: JSON.stringify({ root, plan, sha256, allowPartial, explicitDisposal, batchKind, dataDir,
          remainder: remainder === undefined ? undefined : JSON.stringify(remainder) }),
      }, validate, onProducerClose);
      recordTaskOperationTiming("native-retire:native-phases", { ...result.nativeTelemetry, owningBatch: Boolean(onProducerClose) });
      return result;
    } catch (error) {
      if (error.nativeTelemetry) recordTaskOperationTiming("native-retire:native-phases", { ...error.nativeTelemetry, owningBatch: Boolean(onProducerClose), outcome: "error" });
      throw error;
    }
  }));
}
export function measureNativeCaptureAllocation(roots, deadDependencyJunction) {
  if (!Array.isArray(roots) || !roots.length || roots.some(r => !path.isAbsolute(r))) throw new TypeError("Exact selected roots required");
  if (deadDependencyJunction && roots.length !== 1) throw new TypeError("Exact dependency junction root required");
  return run("measure", { roots: JSON.stringify(roots), junction: deadDependencyJunction ? JSON.stringify(deadDependencyJunction) : "" });
}
export async function unlinkOwnedNativeObjectAlias(file, identity) {
  if (!path.isAbsolute(file) || !/^[a-f0-9]{64}$/u.test(identity?.sha256)) throw new TypeError("Exact immutable object alias required");
  const result = await run("alias", { path: file, identity: JSON.stringify(identity) });
  if (result.status !== "unlinked") throw new Error("native-capture-outcome-unknown:alias");
}
