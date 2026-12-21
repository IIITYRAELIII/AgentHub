import { createHash } from "node:crypto";
import { createReadStream, renameSync } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { authenticodeCommonName, compareCodexVersions, isCodexExecutablePathMissing,
  verifyWindowsAuthenticode } from "../../infrastructure/process/codex-executable.mjs";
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

async function settingsChannel(environment, manual = false) {
  const directory = environment.CLAUDE_CONFIG_DIR || path.join(environment.USERPROFILE || environment.HOME || "", ".claude");
  const file = await readFile(path.join(directory, "settings.json"), "utf8").catch(error => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const settings = JSON.parse(file);
  if (!manual && (isOptOut(environment.DISABLE_AUTOUPDATER) || isOptOut(environment.DISABLE_UPDATES)
    || isOptOut(settings.env?.DISABLE_AUTOUPDATER) || isOptOut(settings.env?.DISABLE_UPDATES))) return null;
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
  const requested = config.claudeExecutable || "claude";
  const supportsManualUpdates = requested === "claude" && !config.claudeExecutableArgs?.length;
  if (platform !== "win32" || arch !== "x64" || !path.isAbsolute(environment.LOCALAPPDATA || "")
      || (!supportsManualUpdates && !path.isAbsolute(requested))) return null;
  const root = path.join(environment.LOCALAPPDATA, "AgentHub", "toolchains", "claude");
  const manualRoot = path.join(config.dataDir, "claude-executables");
  const stateFile = path.join(config.dataDir, "claude-executable-state.json");
  const rootFor = release => release?.location === "hub-data" ? manualRoot : root;
  let active;
  let backups = [];
  let prepared;
  let failedVersion;
  let nextCheck = 0;
  let status = "installed";
  let displayedVersion;
  const invocation = () => active && ({
    command: path.join(rootFor(active), active.version, "claude.exe"), prefixArgs: [], version: active.version, source: "managed",
  });

  async function restore() {
    try {
      const current = JSON.parse(await readFile(stateFile, "utf8"));
      const { backups: savedBackups = [], ...selection } = current;
      backups = Array.isArray(savedBackups) ? savedBackups.slice(0, 2) : [];
      if (await matchesRelease(rootFor(current), current, verifySignature)) {
        active = selection;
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

    prepared = await install(await releaseMetadata(version, signal), signal);
  }

  async function releaseMetadata(version, signal) {
    if (!versionPattern.test(version)) throw new Error("Invalid Claude Code release version");
    const url = origin + "/" + version;
    const manifest = await (await officialResponse(request, url + "/manifest.json", signal)).json();
    const asset = manifest?.platforms?.["win32-x64"];
    if (manifest.version !== version || asset?.binary !== "claude.exe" || !digestPattern.test(asset?.checksum)
      || !Number.isSafeInteger(asset?.size) || asset.size <= 0 || asset.size > maxExecutableBytes) {
      throw new Error("Unexpected Claude Code Windows manifest");
    }
    return { version, sha256: asset.checksum, size: asset.size };
  }

  async function install({ version, sha256, size }, signal, targetRoot = root, repair = false) {
    const url = origin + "/" + version;
    const candidate = { version, sha256, ...(targetRoot === manualRoot && { location: "hub-data" }) };
    await mkdir(targetRoot, { recursive: true });
    const stage = await mkdtemp(path.join(targetRoot, ".install-"));
    const directory = path.join(stage, "package");
    const executable = path.join(directory, "claude.exe");
    const probeDirectory = path.join(stage, "canary");
    try {
      const installed = await matchesRelease(targetRoot, candidate, verifySignature);
      await mkdir(probeDirectory);
      if (installed) {
        await runProbe(path.join(targetRoot, version, "claude.exe"), version, probeDirectory, signal);
      } else {
        await mkdir(directory);
        await downloadVerifiedCliFile(request, url + "/win32-x64/claude.exe", executable, {
          digest: candidate.sha256, size, maximumBytes: maxExecutableBytes, signal,
        });
        if (!(await verifySignature(executable)).valid) throw new Error("Claude Code signature not trusted");
        await runProbe(executable, version, probeDirectory, signal);
        signal.throwIfAborted();
        try {
          const target = path.join(targetRoot, version);
          if (repair) {
            await mkdir(target, { recursive: true });
            const canonicalRoot = await realpath(targetRoot);
            if (path.relative(canonicalRoot, await realpath(target)) !== version) {
              throw new Error("Claude Code repair target changed");
            }
            await link(executable, path.join(target, "claude.exe"));
          } else {
            await rename(directory, target);
          }
        }
        catch (error) { if (!await matchesRelease(targetRoot, candidate, verifySignature)) throw error; }
      }
      signal.throwIfAborted();
      return candidate;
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

  async function inspectInvocation(installed, signal, { allowMissing = false } = {}) {
    if (!installed?.command) return null;
    const file = installed.target ?? installed.command;
    if (allowMissing && path.isAbsolute(file) && await isCodexExecutablePathMissing(file)) return null;
    const result = await captureProcess(installed.command, [...(installed.prefixArgs ?? []), "--version"], {
      env: claudeInvocationEnvironment(installed, environment), timeoutMs: 10_000, maxOutputBytes: 4096, signal,
    });
    if (allowMissing && result.error?.code === "ENOENT") return null;
    const version = result.stdout.trim().split(/\s+/u)[0];
    if (result.code !== 0 || !versionPattern.test(version)) throw new Error("Не удалось определить версию Claude Code");
    return version;
  }

  async function installedVersion(installed, signal) {
    return versionPattern.test(installed?.version) ? installed.version : inspectInvocation(installed, signal);
  }

  async function recommendedStatus(installed, signal, { missingOnly = false } = {}) {
    if (!supportsManualUpdates && installed?.source === "configured") {
      // The explicit command stays in charge if Windows can resolve it.
      const version = await inspectInvocation(installed, signal, { allowMissing: true });
      return version === null ? { missing: true } : { supported: false };
    }
    if (missingOnly && path.isAbsolute(installed?.target ?? installed?.command ?? "")) {
      const file = await lstat(installed.target ?? installed.command).catch(error => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        return null;
      });
      if (file?.isFile()) return { missing: false };
    }
    const activeVersion = await inspectInvocation(installed, signal, { allowMissing: true });
    return { activeVersion, missing: activeVersion === null };
  }

  async function checkManual(installed, signal) {
    const current = active?.version ?? await installedVersion(installed, signal);
    const channel = await settingsChannel(environment, true);
    const response = await officialResponse(request, origin + "/" + channel, signal);
    const version = (await response.text()).trim();
    if (!versionPattern.test(version)) throw new Error("Unexpected Claude Code release version");
    return current && compareCodexVersions(version, current) <= 0 ? null : releaseMetadata(version, signal);
  }

  async function backupInstalled(installed, signal) {
    const version = await installedVersion(installed, signal);
    if (!version) return null;
    // A native installation can be retained byte-for-byte. An npm wrapper is
    // represented by the signed official native package of that same version.
    if (!path.isAbsolute(installed.command) || installed.prefixArgs?.length || !/\.exe$/iu.test(installed.command)) {
      return install(await releaseMetadata(version, signal), signal, manualRoot);
    }
    const sha256 = await executableHash(installed.command);
    const backup = { version, sha256, location: "hub-data" };
    if (await matchesRelease(manualRoot, backup, verifySignature)) return backup;
    await mkdir(manualRoot, { recursive: true });
    const stage = await mkdtemp(path.join(manualRoot, ".backup-"));
    try {
      const executable = path.join(stage, "claude.exe");
      await copyFile(installed.command, executable);
      if (await executableHash(executable) !== sha256 || !(await verifySignature(executable)).valid) {
        throw new Error("Не удалось проверить резервную копию Claude Code");
      }
      signal.throwIfAborted();
      try { await rename(stage, path.join(manualRoot, version)); }
      catch (error) { if (!await matchesRelease(manualRoot, backup, verifySignature)) throw error; }
      return backup;
    } finally { await rm(stage, { recursive: true, force: true }); }
  }

  async function prepareManual(release, { previous, installed, signal, missing = false }) {
    const current = missing ? null : active?.location === "hub-data" ? active : await backupInstalled(installed, signal);
    if (previous) {
      for (const backup of backups) {
        if (await matchesRelease(rootFor(backup), backup, verifySignature)) return { current, candidate: backup };
      }
      throw new Error("Резервная копия Claude Code недоступна");
    }
    return { current, candidate: await install(release, signal, manualRoot) };
  }

  async function applyManual({ current, candidate }, { isIdle, signal }) {
    if (!isIdle()) return false;
    if (!await matchesRelease(rootFor(candidate), candidate, verifySignature)) throw new Error("Prepared Claude Code changed");
    const previousBackups = backups;
    const nextBackups = [current, ...backups].filter(Boolean).filter((entry, index, values) =>
      entry.version !== candidate.version && values.findIndex(value => value.version === entry.version) === index).slice(0, 2);
    const deferred = new Error("Claude run entered before executable publication");
    try {
      await writeState(stateFile, JSON.stringify({ ...candidate, backups: nextBackups }), {
        renameImpl: (temporary, canonical) => {
          signal.throwIfAborted();
          if (!isIdle()) throw deferred;
          renameSync(temporary, canonical);
          active = candidate;
          backups = nextBackups;
          status = "current";
        },
      });
    } catch (error) {
      if (error !== deferred) throw error;
      return false;
    }
    for (const backup of previousBackups) {
      if (backup.location !== "hub-data" || !versionPattern.test(backup.version)
        || candidate.version === backup.version || nextBackups.some(value => value.version === backup.version)) continue;
      const directory = path.join(manualRoot, backup.version);
      const canonical = await realpath(directory).catch(() => null);
      if (canonical === directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
    return true;
  }

  async function manualStatus(installed) {
    let version = active?.version ?? installed?.version;
    if (!version && installed?.command) {
      const key = JSON.stringify([installed.command, installed.prefixArgs]);
      if (displayedVersion?.key !== key || Date.now() >= displayedVersion.until) {
        displayedVersion = { key, until: Date.now() + 30_000,
          result: installedVersion(installed).catch(() => undefined) };
      }
      const observed = await displayedVersion.result;
      version = active?.version ?? observed;
    }
    for (const backup of backups) {
      if (!versionPattern.test(backup?.version)) continue;
      if ((await lstat(path.join(rootFor(backup), backup.version, "claude.exe")).catch(() => null))?.isFile()) {
        return { activeVersion: version, previousVersion: backup.version };
      }
    }
    return { activeVersion: version };
  }

  async function publishMissing(candidate, installed, signal) {
    if (!(await recommendedStatus(installed, signal, { missingOnly: true })).missing) return;
    signal.throwIfAborted();
    await applyManual({ current: null, candidate }, { isIdle: () => !signal.aborted, signal });
  }

  return {
    restore, tick, invocation, manualStatus, checkManual, prepareManual, applyManual, supportsManualUpdates,
    recommendedStatus, exactRelease: (version, { signal }) => releaseMetadata(version, signal),
    async restoreLocal({ signal, installed }) {
      for (const backup of backups) {
        if (await matchesRelease(rootFor(backup), backup, verifySignature)) {
          await publishMissing(backup, installed, signal);
          return true;
        }
      }
      return false;
    },
    async recoverMissing(release, { signal, installed }) {
      const candidate = await install(release, signal, manualRoot, true);
      await publishMissing(candidate, installed, signal);
    },
    diagnostics: () => ({ status, activeVersion: active?.version, candidateVersion: prepared?.version,
      previousVersion: backups[0]?.version }),
  };
}

export function claudeInvocationEnvironment(invocation, environment) {
  return { ...environment, DISABLE_AUTOUPDATER: "1" };
}
