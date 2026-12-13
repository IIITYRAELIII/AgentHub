import { createHash } from "node:crypto";
import { createReadStream, renameSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { authenticodeCommonName, compareCodexVersions, verifyWindowsAuthenticode } from "../../infrastructure/process/codex-executable.mjs";
import { downloadVerifiedCliFile } from "../../infrastructure/process/verified-cli-download.mjs";
import { captureProcess } from "../../infrastructure/process/process-capture.mjs";
import { writeTextAtomic } from "../../infrastructure/persistence/state-store.mjs";

const versionPattern = /^\d+\.\d+\.\d+$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const origin = "https://downloads.claude.ai/claude-code-releases";
const maxExecutableBytes = 512 * 1024 * 1024;

function isOptOut(value) {
  return ["1", "true", "yes", "on"].includes(String(value ?? "").toLowerCase());
}

async function settingsChannel(environment) {
  const directory = environment.CLAUDE_CONFIG_DIR || path.join(environment.USERPROFILE || environment.HOME || "", ".claude");
  const file = await readFile(path.join(directory, "settings.json"), "utf8").catch(error => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const settings = JSON.parse(file);
  if (isOptOut(environment.DISABLE_AUTOUPDATER) || isOptOut(environment.DISABLE_UPDATES)
    || isOptOut(settings.env?.DISABLE_AUTOUPDATER) || isOptOut(settings.env?.DISABLE_UPDATES)) return null;
  return settings.autoUpdatesChannel === "stable" ? "stable" : "latest";
}

async function officialResponse(request, url, signal) {
  const response = await request(url, { signal, redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Claude Code release metadata unavailable");
  }
  return response;
}

async function executableHash(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

const verifyPublisher = executable => verifyWindowsAuthenticode(executable,
  subject => authenticodeCommonName(subject) === "anthropic, pbc");

async function matchesRelease(root, release, verifySignature) {
  if (!versionPattern.test(release?.version) || !digestPattern.test(release?.sha256)) return false;
  const command = path.join(root, release.version, "claude.exe");
  try {
    return (await lstat(command)).isFile()
      && path.relative(await realpath(root), await realpath(command)).toLowerCase() === path.join(release.version, "claude.exe")
      && await executableHash(command) === release.sha256 && (await verifySignature(command)).valid;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function probeClaude(command, version, directory, signal) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(?:PATH|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC|PATHEXT|OS)$/iu.test(name)));
  Object.assign(env, { USERPROFILE: directory, CLAUDE_CONFIG_DIR: directory,
    DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1" });
  const options = { cwd: directory, env, signal, maxOutputBytes: 64 * 1024, timeoutMs: 20_000 };
  const versionResult = await captureProcess(command, ["--version"], options);
  const helpResult = await captureProcess(command, ["--help"], options);
  if (versionResult.code !== 0 || versionResult.stdout.trim().split(/\s+/u)[0] !== version
    || helpResult.code !== 0 || !["--print", "--resume", "--session-id", "--input-format", "--output-format"]
      .every(flag => helpResult.stdout.includes(flag))) {
    throw new Error("Claude Code CLI compatibility check failed");
  }
}

export function createClaudeExecutableUpdates({ config, environment = process.env, platform = process.platform,
  arch = process.arch, request = fetch, verifySignature = verifyPublisher, runProbe = probeClaude,
  writeState = writeTextAtomic } = {}) {
  if (platform !== "win32" || arch !== "x64" || (config.claudeExecutable || "claude") !== "claude"
      || config.claudeExecutableArgs?.length || !path.isAbsolute(environment.LOCALAPPDATA || "")) return null;
  const root = path.join(environment.LOCALAPPDATA, "AgentHub", "toolchains", "claude");
  const stateFile = path.join(config.dataDir, "claude-executable-state.json");
  let active;
  let prepared;
  let failedVersion;
  let nextCheck = 0;
  let status = "installed";
  const invocation = () => active && ({
    command: path.join(root, active.version, "claude.exe"), prefixArgs: [], version: active.version, source: "managed",
  });

  async function restore() {
    try {
      const current = JSON.parse(await readFile(stateFile, "utf8"));
      if (await matchesRelease(root, current, verifySignature)) {
        active = current;
        status = "current";
      } else {
        status = "recorded-unavailable";
      }
    } catch (error) {
      if (error.code !== "ENOENT") status = "recorded-unavailable";
    }
  }

  async function prepare({ installedVersion, signal: stopSignal }) {
    const channel = await settingsChannel(environment);
    if (!channel || Date.now() < nextCheck || prepared || stopSignal.aborted) return;
    const signal = AbortSignal.any([stopSignal, AbortSignal.timeout(240_000)]);
    const response = await officialResponse(request, origin + "/" + channel, signal);
    const version = (await response.text()).trim();
    if (!versionPattern.test(version)) throw new Error("Unexpected Claude Code release version");
    nextCheck = Date.now() + 6 * 60 * 60_000;
    const minimum = active?.version || installedVersion;
    if (version === failedVersion || (minimum && versionPattern.test(minimum)
      && compareCodexVersions(version, minimum) <= 0)) return;

    const url = origin + "/" + version;
    const manifest = await (await officialResponse(request, url + "/manifest.json", signal)).json();
    const asset = manifest?.platforms?.["win32-x64"];
    if (manifest.version !== version || asset?.binary !== "claude.exe" || !digestPattern.test(asset?.checksum)
      || !Number.isSafeInteger(asset?.size) || asset.size <= 0 || asset.size > maxExecutableBytes) {
      throw new Error("Unexpected Claude Code Windows manifest");
    }
    const candidate = { version, sha256: asset.checksum };
    await mkdir(root, { recursive: true });
    const stage = await mkdtemp(path.join(root, ".install-"));
    const directory = path.join(stage, "package");
    const executable = path.join(directory, "claude.exe");
    const probeDirectory = path.join(stage, "canary");
    try {
      const installed = await matchesRelease(root, candidate, verifySignature);
      await mkdir(probeDirectory);
      if (installed) {
        await runProbe(path.join(root, version, "claude.exe"), version, probeDirectory, signal);
      } else {
        await mkdir(directory);
        await downloadVerifiedCliFile(request, url + "/win32-x64/claude.exe", executable, {
          digest: candidate.sha256, size: asset.size, maximumBytes: maxExecutableBytes, signal,
        });
        if (!(await verifySignature(executable)).valid) throw new Error("Claude Code signature not trusted");
        await runProbe(executable, version, probeDirectory, signal);
        signal.throwIfAborted();
        try { await rename(directory, path.join(root, version)); }
        catch (error) { if (!await matchesRelease(root, candidate, verifySignature)) throw error; }
      }
      signal.throwIfAborted();
      prepared = candidate;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  async function tick({ installedVersion, isIdle, signal }) {
    try {
      await prepare({ installedVersion, signal });
      if (!prepared || signal.aborted || !await settingsChannel(environment)) return;
      if (!isIdle()) {
        status = "deferred-active-runs";
        return;
      }
      const candidate = prepared;
      if (!await matchesRelease(root, candidate, verifySignature)) throw new Error("Prepared Claude Code changed");
      const deferred = new Error("Claude run entered before executable publication");
      await writeState(stateFile, JSON.stringify(candidate), { renameImpl: (temporary, canonical) => {
        signal.throwIfAborted();
        if (!isIdle()) throw deferred;
        // The atomic rename and selection share one event-loop step. New runs
        // can enter during the asynchronous staging write, but not between these.
        renameSync(temporary, canonical);
        active = candidate;
        prepared = null;
        status = "current";
      } }).catch(error => {
        if (error !== deferred) throw error;
        status = "deferred-active-runs";
      });
    } catch {
      if (!signal.aborted) {
        failedVersion = prepared?.version ?? failedVersion;
        prepared = null;
        nextCheck = Date.now() + 5 * 60_000;
        status = "update-failed";
      }
    }
  }

  return { restore, tick, invocation, diagnostics: () => ({ status, activeVersion: active?.version, candidateVersion: prepared?.version }) };
}

export function claudeInvocationEnvironment(invocation, environment) {
  return invocation.source === "managed" ? { ...environment, DISABLE_AUTOUPDATER: "1" } : environment;
}
