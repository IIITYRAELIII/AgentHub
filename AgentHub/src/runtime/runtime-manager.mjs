import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { execFile, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { artifactVersionIdentity } from "../domain/agent-hub-version.mjs";
import { localWindowPanelLevel } from "../domain/local-window-panel-package.mjs";
import { configuredRuntimeDataDir, defaultRuntimeRoot, runtimeLayout, runtimeReleaseDirectory } from "../infrastructure/filesystem/runtime-layout.mjs";
import { verifyRuntimeManifest } from "../infrastructure/filesystem/runtime-manifest-verifier.mjs";
import { readReleaseToolPackage } from "../infrastructure/process/release-tool-package.mjs";
import { protectRuntimeConfig, protectRuntimeDirectory } from "../infrastructure/filesystem/runtime-security.mjs";
import { processIsAlive } from "../infrastructure/process/process-liveness.mjs";
import { withInterprocessLocks } from "../infrastructure/process/interprocess-lock.mjs";
import { CHROMIUM_DESKTOP_SHORTCUT_PROOF, notifyChromiumAppFirstOpen } from "../infrastructure/process/open-chromium-app.mjs";
import { writeTextAtomic } from "../infrastructure/persistence/state-store.mjs";
import { assertLegacyTerminalOutboxPayloads } from "../infrastructure/persistence/terminal-outbox-payload-maintenance.mjs";
import { migrateUsageSyncServerSetting } from "../infrastructure/filesystem/usage-sync-settings-migration.mjs";
import { captureRuntimeReleaseBinding, readRuntimeManifest, readRuntimePointer, withRuntimeInstallationLease } from "../infrastructure/filesystem/runtime-installation-custody.mjs";
import { guardRuntimePreviousRelease, runtimePointerTransition, runtimePreviousRelease, runtimeRollbackPointer } from "../infrastructure/filesystem/runtime-release-retention-policy.mjs";
import { prepareManagedOpenCode } from "../providers/opencode/opencode-installation.mjs";
import { prepareRequiredRuntimeDependencies } from "./required-python-dependencies.mjs";
import { withSourceInstallationConfiguration } from "./source-installation-configuration.mjs";

export { prepareRequiredRuntimeDependencies };

const SOURCE_ROOT = path.resolve(import.meta.dirname, "..", "..");
const declaresFile = (manifest, filename) => manifest?.files.some(file => file.path === filename) === true;
const openCodeReleaseModule = "src/providers/opencode/opencode-release.mjs";
const chromiumAppEntry = "src/infrastructure/process/open-chromium-app.mjs";
const chromiumAppShortcutName = "Agent Hub Window.lnk";
const execute = promisify(execFile);

async function exists(target) {
  return access(target).then(() => true, () => false);
}

async function atomicJson(target, value) {
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeTextAtomic(target, `${JSON.stringify(value, null, 2)}\n`, {
    temporaryFile: temporary,
    exchangeBlockedTarget: process.platform === "win32",
  });
  await chmod(target, 0o600).catch(() => {});
}

async function hashFile(target) {
  return createHash("sha256").update(await readFile(target)).digest("hex");
}

async function matchesObsoleteFile(target, digest, maxBytes = Infinity) {
  try {
    const file = await lstat(target);
    return file.isFile() && file.size <= maxBytes && await hashFile(target) === digest;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function recordedObsoleteShortcut(target, proof, { optional = false } = {}) {
  try {
    const marker = await lstat(proof);
    if (!marker.isFile() || marker.size > 128) return [];
    const proofBytes = await readFile(proof);
    const recorded = proofBytes.toString("utf8");
    const match = /^([a-f0-9]{64})(?:\n(?:publishing:([a-f0-9]{32})|open-on-ready)\n)?$/u.exec(recorded);
    if (!match) return [];
    const [, obsoleteHash, publicationId] = match;
    const shortcuts = [];
    const targets = [target];
    if (publicationId) targets.push(path.join(path.dirname(target), `.agent-hub-window-${publicationId}.lnk`));
    for (const candidate of targets) {
      const maxBytes = 64 * 1024;
      if (await matchesObsoleteFile(candidate, obsoleteHash, maxBytes)) {
        shortcuts.push({ target: candidate, obsoleteHash, maxBytes, optional });
      }
    }
    if (!shortcuts.length) return [];
    return [...shortcuts, { target: proof, obsoleteHash: createHash("sha256").update(proofBytes).digest("hex"),
      maxBytes: 128, optional, after: shortcuts }];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function windowsDesktopDirectory(layout) {
  if (process.env.AGENT_HUB_ISOLATED_ACCEPTANCE === "1"
      || await exists(path.join(layout.root, ".agent-hub-release-acceptance.json"))) {
    return path.join(layout.dataDir, "acceptance-desktop");
  }
  const windows = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const powershell = path.join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await execute(powershell, ["-NoProfile", "-NonInteractive", "-Command",
    "[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes([Environment]::GetFolderPath('DesktopDirectory')))"],
  { windowsHide: true, timeout: 5000 });
  return Buffer.from(stdout.trim(), "base64").toString("utf16le");
}

async function obsoleteChromiumAppShortcuts(layout, targetManifest) {
  if (process.platform !== "win32" || declaresFile(targetManifest, chromiumAppEntry)) return [];
  const files = await recordedObsoleteShortcut(path.join(layout.root, chromiumAppShortcutName),
    path.join(layout.root, ".agent-hub-window-shortcut.sha256"));
  const desktopProof = path.join(layout.root, CHROMIUM_DESKTOP_SHORTCUT_PROOF);
  try {
    if (await exists(desktopProof)) {
      const desktop = await windowsDesktopDirectory(layout);
      if (path.isAbsolute(desktop)) {
        files.push(...await recordedObsoleteShortcut(path.join(desktop, chromiumAppShortcutName), desktopProof, { optional: true }));
      }
    }
  } catch (error) {
    console.warn(`Cannot inspect the Agent Hub Desktop shortcut during recovery: ${error.code ?? error.message}`);
  }
  return files;
}

async function installChromiumAppShortcuts(layout, manifest) {
  if (process.platform !== "win32" || !declaresFile(manifest, chromiumAppEntry)) return;
  try {
    await execute(layout.launcherFile, ["--install-chromium-app-shortcuts"], { windowsHide: true, timeout: 15_000 });
  } catch (error) {
    // The next ordinary startup can retry if the shell was unavailable here.
    console.warn(`Agent Hub Window shortcut setup returned ${error.code ?? "an error"}`);
    return;
  }
  // A ready runtime can open it right away. If it has not started yet, it
  // claims the same pending first open when it reaches Ready.
  await notifyChromiumAppFirstOpen(layout.root, manifest.releaseId).catch(() => {});
}

async function sameFileContents(left, right) {
  const [leftInfo, rightInfo] = await Promise.all([stat(left), stat(right)]);
  if (leftInfo.size !== rightInfo.size) return false;
  const [leftContents, rightContents] = await Promise.all([readFile(left), readFile(right)]);
  return leftContents.equals(rightContents);
}

async function pruneReplacedStableFiles(layout) {
  const entries = await readdir(layout.root, { withFileTypes: true });
  await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.startsWith(".stable-runtime-replaced-"))
    .map((entry) => rm(path.join(layout.root, entry.name), { force: true }).catch(() => {})));
}

export function stableRuntimeFiles(layout, releaseRoot) {
  const files = [{
    source: path.join(releaseRoot, "codex-stop-hook-launcher.mjs"),
    target: layout.codexHookLauncherFile,
    executable: process.platform !== "win32",
  }];
  if (process.platform === "win32") {
    files.push({
      source: path.join(releaseRoot, "AgentHub.RuntimeHost.exe"),
      target: layout.launcherFile,
    });
    files.push({
      source: path.join(releaseRoot, "AgentHub.RuntimeHost.source.sha256"),
      target: layout.runtimeHostSourceHashFile,
    });
    files.push({
      source: path.join(releaseRoot, "AgentHub.RuntimeHost.exe.sha256"),
      target: layout.runtimeHostBinaryHashFile,
    });
  } else {
    files.push({
      source: path.join(releaseRoot, "runtime-launch.sh"),
      target: layout.launcherFile,
      executable: true,
    });
  }
  return files;
}

async function installStableRuntimeFiles(layout, releaseRoot, {
  beforeCommit,
  obsolete = [],
  commitFile = (source, target) => cp(source, target, { force: true }),
} = {}) {
  const staging = path.join(layout.root, `.stable-runtime-${randomUUID()}`);
  const files = [...obsolete, ...stableRuntimeFiles(layout, releaseRoot)];
  await mkdir(staging, { recursive: true });
  let settled = false;
  const restoreObsolete = async (file, { retain = false } = {}) => {
    try {
      await copyFile(file.displaced, file.target, constants.COPYFILE_EXCL);
      if (!retain && await matchesObsoleteFile(file.displaced, file.obsoleteHash, file.maxBytes)) {
        await rm(file.displaced, { force: true });
        file.displaced = null;
      }
    } catch (error) {
      console.warn(`Retained previous ${path.basename(file.target)} at ${file.displaced}: ${error.code ?? error.message}`);
    }
  };
  const rollback = async () => {
    await Promise.all(files.map(async (file) => {
      if (!file.changed) return;
      if (file.displaced) {
        if (file.obsoleteHash) {
          await restoreObsolete(file);
          return;
        }
        await rm(file.target, { force: true }).catch(() => {});
        const restored = await rename(file.displaced, file.target).then(() => true, () => false);
        if (restored) file.displaced = null;
        return;
      }
      if (file.existed) await cp(file.backup, file.target, { force: true }).catch(() => {});
      else await rm(file.target, { force: true }).catch(() => {});
    }));
  };
  const cleanup = async ({ removeDisplaced = true } = {}) => {
    if (settled) return;
    settled = true;
    if (removeDisplaced) {
      for (const file of files) {
        if (!file.displaced || file.replacementRetained) continue;
        if (file.obsoleteHash) {
          const exact = await matchesObsoleteFile(file.displaced, file.obsoleteHash, file.maxBytes).catch(() => false);
          if (!exact || (file.after && !file.after.every(shortcut => shortcut.retired))) {
            await restoreObsolete(file, { retain: !exact });
            continue;
          }
        }
        file.retired = await rm(file.displaced, { force: true }).then(() => true, () => false);
      }
    }
    await rm(staging, { recursive: true, force: true });
  };
  try {
    for (const [index, file] of files.entries()) {
      if (file.obsoleteHash) continue;
      file.staged = path.join(staging, `new-${index}`);
      file.backup = path.join(staging, `old-${index}`);
      file.existed = await exists(file.target);
      await cp(file.source, file.staged, { force: false, errorOnExist: true });
      file.changed = !file.existed || !await sameFileContents(file.staged, file.target);
      if (file.existed && file.changed) {
        await cp(file.target, file.backup, { force: false, errorOnExist: true });
      }
    }
    await beforeCommit?.();
    try {
      for (const file of files) {
        if (file.obsoleteHash) {
          if (file.after && !file.after.every(shortcut => shortcut.changed)) continue;
          try {
            if (await matchesObsoleteFile(file.target, file.obsoleteHash, file.maxBytes)) {
              const displaced = path.join(path.dirname(file.target),
                `.agent-hub-recovery-${randomUUID()}${path.extname(file.target)}`);
              await rename(file.target, displaced);
              file.displaced = displaced;
              // The public name could have changed between the read and move.
              file.changed = await matchesObsoleteFile(displaced, file.obsoleteHash, file.maxBytes).catch(() => false);
              if (!file.changed) {
                file.replacementRetained = true;
                await restoreObsolete(file, { retain: true });
              }
            }
          } catch (error) {
            if (error.code !== "ENOENT") {
              if (!file.optional) throw error;
              console.warn(`Cannot retire the Agent Hub Desktop shortcut during recovery: ${error.code ?? error.message}`);
            }
          }
          continue;
        }
        if (!file.changed) continue;
        try {
          await commitFile(file.staged, file.target);
        } catch (error) {
          if (!["EBUSY", "EPERM", "EACCES"].includes(error?.code)) throw error;
          if (process.platform !== "win32" || !file.existed) throw error;
          file.displaced = path.join(
            layout.root,
            `.stable-runtime-replaced-${randomUUID()}${path.extname(file.target)}`,
          );
          try {
            await rename(file.target, file.displaced);
            await commitFile(file.staged, file.target);
          } catch (replacementError) {
            await rm(file.target, { force: true }).catch(() => {});
            await rename(file.displaced, file.target).catch(() => {});
            file.displaced = null;
            throw replacementError;
          }
        }
        if (file.executable) await chmod(file.target, 0o700);
        else await protectRuntimeConfig(file.target);
      }
    } catch (error) {
      await rollback();
      throw error;
    }
    return { rollback, cleanup };
  } catch (error) {
    await cleanup({ removeDisplaced: false });
    throw error;
  }
}

export async function prepareRuntime(options = {}) {
  const tool = await readReleaseToolPackage();
  const builder = await tool.module("src/runtime-build.mjs");
  return builder.prepareRuntime({ sourceRoot: SOURCE_ROOT, ...options });
}

export async function verifyInstalledRuntime({ runtimeRoot = defaultRuntimeRoot(), releaseId, releaseRoot }) {
  const layout = runtimeLayout(runtimeRoot);
  await verifyRuntimeManifest(releaseRoot, releaseId);
  const pointer = JSON.parse(await readFile(layout.currentFile, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  }));
  if (pointer.current !== releaseId) return false;
  for (const file of stableRuntimeFiles(layout, releaseRoot)) {
    if (!await exists(file.target) || !await sameFileContents(file.source, file.target)) return false;
  }
  return true;
}

export async function installPreparedRuntime(options = {}) {
  const runtimeRoot = options.runtimeRoot ?? defaultRuntimeRoot();
  const install = panelHandoff => withRuntimeInstallationLease(runtimeRoot, lease =>
    installPreparedRuntimeOwned({ ...options, runtimeRoot, lease, panelHandoff }));
  if (!options.panelHandoff) return install();
  const layout = runtimeLayout(runtimeRoot);
  return withInterprocessLocks([path.join(layout.dataDir, "local-window", "dispatch")], dispatch =>
    install({
      inspect: options.panelHandoff.inspect,
      async retire(binding, selected) {
        await dispatch.assertOwned();
        await options.panelHandoff.retire(binding, selected);
      },
    }));
}

async function installPreparedRuntimeOwned({
  runtimeRoot = defaultRuntimeRoot(), releaseId, releaseRoot = runtimeReleaseDirectory(runtimeRoot, releaseId),
  expectedManifestSha256, beforeStableLauncherCommit, beforePointerCommit, commitStableFile, lease, panelHandoff,
  sourceConfiguration,
  writePointer = atomicJson, protectPointer = protectRuntimeConfig,
  restorePointer = async (target, priorText) => {
    if (priorText === null) await rm(target, { force: true });
    else await writeTextAtomic(target, priorText);
  },
} = {}) {
  const layout = runtimeLayout(runtimeRoot);
  if (path.resolve(releaseRoot) !== path.resolve(runtimeReleaseDirectory(runtimeRoot, releaseId))) {
    throw new Error("Prepared runtime must belong to the target runtime release directory");
  }
  await verifyRuntimeManifest(releaseRoot, releaseId);
  const { manifest: targetManifest, sha256: targetManifestSha256 } = await readRuntimeManifest(releaseRoot);
  if (expectedManifestSha256 && targetManifestSha256 !== expectedManifestSha256) {
    throw new Error("Runtime manifest differs from the verified package");
  }
  await prepareRequiredRuntimeDependencies({ runtimeRoot, releaseRoot, manifest: targetManifest });
  const currentPointer = await readRuntimePointer(runtimeRoot);
  const commit = () => commitPreparedRuntime({
    runtimeRoot, layout, releaseId, releaseRoot, targetManifest, currentPointer, expectedManifestSha256,
    beforeStableLauncherCommit, beforePointerCommit, commitStableFile, lease, panelHandoff,
    writePointer, protectPointer, restorePointer, configurationIncludesMigration: Boolean(sourceConfiguration),
  });
  if (!sourceConfiguration) return commit();
  return withSourceInstallationConfiguration({
    layout, sourceConfiguration, previousReleaseId: currentPointer.current, lease,
  }, commit);
}

async function commitPreparedRuntime({
  runtimeRoot, layout, releaseId, releaseRoot, targetManifest, currentPointer, expectedManifestSha256,
  beforeStableLauncherCommit, beforePointerCommit, commitStableFile, lease, panelHandoff,
  writePointer, protectPointer, restorePointer, configurationIncludesMigration,
}) {
  if (declaresFile(targetManifest, openCodeReleaseModule)) {
    const { OPEN_CODE_MANAGED_RELEASE } = await import(pathToFileURL(path.join(releaseRoot, openCodeReleaseModule)).href);
    if (OPEN_CODE_MANAGED_RELEASE) await prepareManagedOpenCode(layout.configFile, OPEN_CODE_MANAGED_RELEASE);
  }
  const installedPanelRelease = currentPointer.localWindowRelease ?? currentPointer.current;
  const priorPanel = process.platform === "win32" && installedPanelRelease
    ? await readRuntimeManifest(runtimeReleaseDirectory(runtimeRoot, installedPanelRelease))
      .then(result => result.manifest, () => null)
    : null;
  const panelLevel = localWindowPanelLevel(targetManifest);
  const priorLevel = localWindowPanelLevel(priorPanel);
  const upgradePanel = priorLevel > 0 && panelLevel > priorLevel;
  // A local branch install runs inside the existing panel. The Ready Hub
  // performs that transfer using the original receipt once dispatch is free.
  const pinLocalWindow = process.platform === "win32" && panelLevel > 0 && currentPointer.localWindowRelease !== releaseId
    && (!priorLevel || (upgradePanel ? Boolean(panelHandoff) :
      panelLevel === priorLevel && !releaseId.startsWith("local-branch-")));
  const oldControlHash = panelLevel > 0 && declaresFile(priorPanel, "src/composition/local-window-control-stdio.mjs")
    ? priorPanel.files.find(file => file.path === "AgentHub.RuntimeHost.exe")?.sha256
    : null;
  const obsoleteControl = oldControlHash ? { target: path.join(layout.root, "AgentHub.Control.exe"), obsoleteHash: oldControlHash } : null;
  const obsoleteShortcuts = await obsoleteChromiumAppShortcuts(layout, targetManifest);
  const supportsReferences = manifestSupportsTerminalPayloadReferences(targetManifest);
  const protectConfigFiles = async () => {
    for (const entry of await readdir(layout.root, { withFileTypes: true })) {
      if (entry.isFile() && /^config(?:\\..+)?\\.json$/iu.test(entry.name)) {
        await protectRuntimeConfig(path.join(layout.root, entry.name));
      }
    }
  };
  if (configurationIncludesMigration) await protectConfigFiles();
  if (!pinLocalWindow && !obsoleteControl && !obsoleteShortcuts.length && currentPointer.current === releaseId
      && await guardTerminalPayloadRollbackPair(runtimeRoot, currentPointer, supportsReferences) === currentPointer
      && await verifyInstalledRuntime({ runtimeRoot, releaseId, releaseRoot })) {
    await installChromiumAppShortcuts(layout, targetManifest);
    return { layout, releaseId, releaseRoot, reused: true, stableUpdateDeferred: false, blockedStableTarget: null };
  }
  await pruneReplacedStableFiles(layout);

    // The stable launchers select current.json.  They must therefore be fully
    // staged and installed before publishing a pointer to this release.
    const priorPointerText = await readFile(layout.currentFile, "utf8").catch((error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    const previousPointer = JSON.parse(priorPointerText ?? "{}");
    const installed = await captureRuntimeReleaseBinding(releaseRoot, releaseId);
    if (expectedManifestSha256 && installed.manifestSha256 !== expectedManifestSha256) {
      throw new Error("Runtime manifest differs from the verified package");
    }
    const transition = runtimePointerTransition({ pointer: previousPointer, installed });
    const pointer = await guardTerminalPayloadRollbackPair(runtimeRoot, transition.pointer, supportsReferences);
    if (!configurationIncludesMigration) {
      await migrateUsageSyncServerSetting({ layout, previousReleaseId: previousPointer.current });
    }
    const watchPriorPanel = upgradePanel && pinLocalWindow;
    let panelBinding;
    const stableFiles = await installStableRuntimeFiles(layout, releaseRoot, {
      async beforeCommit() {
        await beforeStableLauncherCommit?.();
        if (watchPriorPanel) panelBinding = await panelHandoff.inspect(installedPanelRelease);
      },
      commitFile: commitStableFile,
      obsolete: [...(obsoleteControl ? [obsoleteControl] : []), ...obsoleteShortcuts],
    });
    if (pinLocalWindow) pointer.localWindowRelease = releaseId;
    else if (priorLevel && !pointer.localWindowRelease) pointer.localWindowRelease = installedPanelRelease;
    try {
      await beforePointerCommit?.({ layout, releaseId, releaseRoot, pointer });
      if (previousPointer.current !== releaseId && !supportsReferences) {
        await assertRuntimeRollbackDataCompatible(runtimeRoot);
      }
      await lease.assertOwned();
      await writePointer(layout.currentFile, pointer);
      await protectPointer(layout.currentFile);
      if (panelBinding) {
        await lease.assertOwned();
        await panelHandoff.retire(panelBinding, releaseId);
      }
      await stableFiles.cleanup();
    } catch (error) {
      const rollbackErrors = [];
      for (const rollback of [
        () => stableFiles.rollback(),
        () => stableFiles.cleanup({ removeDisplaced: false }),
        () => restorePointer(layout.currentFile, priorPointerText),
      ]) {
        try {
          await rollback();
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          `Runtime deployment failed and rollback was incomplete: ${error.message}`,
          { cause: error },
        );
      }
      throw error;
    }
    // Prepared, running, unpublished and legacy bodies are not disposable by
    // exclusion from two pointer IDs. The after-ready owner retires only exact
    // known bindings through its original durable maintenance operation.
    if (!configurationIncludesMigration) await protectConfigFiles();
    await installChromiumAppShortcuts(layout, targetManifest);
    return {
      layout,
      releaseId,
      releaseRoot,
      stableUpdateDeferred: false,
      blockedStableTarget: null,
      pruningDeferred: true,
      retentionReason: transition.deferred ?? "after-ready-runtime-owner",
    };
}

// Compatibility entry point for installers: the publication
// executor calls the two phases separately, with its persisted artifact proof.
export async function deployRuntime(options = {}) {
  const prepared = await prepareRuntime(options);
  return installPreparedRuntime({ ...options, ...prepared });
}

export async function prepareRuntimeConfig({
  sourceRoot = SOURCE_ROOT,
  runtimeRoot = defaultRuntimeRoot(),
  overwrite = false,
} = {}) {
  const layout = runtimeLayout(runtimeRoot);
  if (!overwrite && await exists(layout.configFile)) {
    await protectRuntimeConfig(layout.configFile);
    return layout.configFile;
  }
  const sourceConfig = path.join(sourceRoot, "config.json");
  const raw = JSON.parse(await readFile(sourceConfig, "utf8"));
  raw.dataDir = "data";
  const sourceWhisperPython = path.join(
    sourceRoot,
    ".venv-voice",
    process.platform === "win32" ? path.join("Scripts", "python.exe") : path.join("bin", "python"),
  );
  if (!raw.pythonExe && await exists(sourceWhisperPython)) {
    raw.pythonExe = path.join(
      layout.root,
      "voice-venv",
      process.platform === "win32" ? path.join("Scripts", "python.exe") : path.join("bin", "python"),
    );
  }
  raw.whisperModelDir = "data/models/whisper";
  raw.ttsCacheDir = "data/models/silero";
  await atomicJson(layout.configFile, raw);
  await protectRuntimeConfig(layout.configFile);
  return layout.configFile;
}

async function copyIfPresent(source, target) {
  if (!await exists(source) || await exists(target)) return false;
  await mkdir(path.dirname(target), { recursive: true });
  await cp(source, target, { recursive: true, force: false, errorOnExist: true });
  return true;
}

async function directoryContains(source, target) {
  const sourceInfo = await stat(source);
  const targetInfo = await stat(target).catch(() => null);
  if (!targetInfo || sourceInfo.isDirectory() !== targetInfo.isDirectory()) return false;
  if (!sourceInfo.isDirectory()) return (await readFile(source)).equals(await readFile(target));
  for (const entry of await readdir(source)) {
    if (!await directoryContains(path.join(source, entry), path.join(target, entry))) return false;
  }
  return true;
}

async function migrateDirectory(source, target, { replace = false } = {}) {
  if (!await exists(source)) return true;
  if (replace) {
    await replaceDirectory(source, target);
    return true;
  }
  if (!await exists(target)) return copyIfPresent(source, target);
  if (await directoryContains(source, target)) return true;
  throw new Error("Runtime data migration is incomplete; source data was preserved");
}

async function replaceDirectory(source, target) {
  const staging = `${target}.staging-${randomUUID()}`;
  const backup = `${target}.previous-${randomUUID()}`;
  await rm(staging, { recursive: true, force: true });
  if (await exists(source)) await cp(source, staging, { recursive: true, force: false, errorOnExist: true });
  else await mkdir(staging, { recursive: true });
  const hadTarget = await exists(target);
  if (hadTarget) await rename(target, backup);
  try {
    await rename(staging, target);
    if (hadTarget) await rm(backup, { recursive: true, force: true });
  } catch (error) {
    if (hadTarget && !await exists(target)) await rename(backup, target).catch(() => {});
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

async function retireLegacyArtifacts(sourceRoot, layout) {
  for (const name of [
    "config.json",
    "TGBotToken.txt",
  ]) {
    await rm(path.join(sourceRoot, name), { force: true });
  }
  for (const name of [
    "data",
    ".whisper-models",
    ".silero-models",
  ]) {
    await rm(path.join(sourceRoot, name), { recursive: true, force: true });
  }
}

export async function activateRuntime({
  sourceRoot = SOURCE_ROOT,
  runtimeRoot = defaultRuntimeRoot(),
  retireLegacyConfig = true,
  replaceData = false,
  retireWorkspaceRuntime = retireLegacyConfig,
} = {}) {
  const layout = runtimeLayout(runtimeRoot);
  const pointer = JSON.parse(await readFile(layout.currentFile, "utf8"));
  await prepareRuntimeConfig({ sourceRoot, runtimeRoot });
  await migrateDirectory(path.join(sourceRoot, "data"), layout.dataDir, { replace: replaceData });
  await migrateDirectory(path.join(sourceRoot, ".venv-voice"), path.join(layout.root, "voice-venv"));
  await migrateDirectory(path.join(sourceRoot, ".whisper-models"), path.join(layout.dataDir, "models", "whisper"));
  await migrateDirectory(path.join(sourceRoot, ".silero-models"), path.join(layout.dataDir, "models", "silero"));
  await atomicJson(layout.activationFile, {
    release: pointer.current,
    activatedAt: new Date().toISOString(),
    sourceRoot: path.resolve(sourceRoot),
  });
  if (retireWorkspaceRuntime) await retireLegacyArtifacts(sourceRoot, layout);
  else if (retireLegacyConfig) await rm(path.join(sourceRoot, "config.json"), { force: true });
  return { layout, releaseId: pointer.current };
}

export async function rollbackRuntime({ runtimeRoot = defaultRuntimeRoot() } = {}) {
  return withRuntimeInstallationLease(runtimeRoot, lease => rollbackRuntimeOwned(runtimeRoot, lease));
}

async function rollbackRuntimeOwned(runtimeRoot, lease) {
  const layout = runtimeLayout(runtimeRoot);
  const pointer = JSON.parse(await readFile(layout.currentFile, "utf8"));
  const previous = runtimePreviousRelease(pointer);
  if (!previous) throw new Error("No previous runtime release is available");
  const releaseRoot = runtimeReleaseDirectory(runtimeRoot, previous);
  await access(releaseRoot);
  const supportsReferences = await releaseSupportsTerminalPayloadReferences(releaseRoot);
  if (!supportsReferences) await assertRuntimeRollbackDataCompatible(runtimeRoot);
  const next = await guardTerminalPayloadRollbackPair(runtimeRoot, runtimeRollbackPointer({ pointer }), supportsReferences);
  await lease.assertOwned();
  await atomicJson(layout.currentFile, next);
  return { current: previous, previous: pointer.current };
}

export async function guardTerminalPayloadRollbackPair(runtimeRoot, pointer, currentSupportsReferences) {
  if (!pointer.previous) return pointer;
  const current = currentSupportsReferences
    ?? await releaseSupportsTerminalPayloadReferences(runtimeReleaseDirectory(runtimeRoot, pointer.current));
  // An old installer must not reactivate a reference writer and publish an
  // unguarded path back to the old reader.
  if (current || await releaseSupportsTerminalPayloadReferences(runtimeReleaseDirectory(runtimeRoot, pointer.previous))) {
    return guardRuntimePreviousRelease(pointer);
  }
  return pointer;
}

async function releaseSupportsTerminalPayloadReferences(releaseRoot) {
  const manifest = await readRuntimeManifest(releaseRoot).then(result => result.manifest, error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return manifestSupportsTerminalPayloadReferences(manifest);
}

function manifestSupportsTerminalPayloadReferences(manifest) {
  return manifest?.files?.some(entry => entry?.path?.replaceAll("\\", "/")
    === "src/infrastructure/persistence/terminal-outbox-payload-maintenance.mjs") ?? false;
}

async function assertRuntimeRollbackDataCompatible(runtimeRoot) {
  const dataDir = await configuredRuntimeDataDir(runtimeLayout(runtimeRoot));
  const databaseFile = path.join(dataDir, "runtime.sqlite");
  const databaseInfo = await stat(databaseFile).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!databaseInfo) return;
  const running = await runtimeStatus({ runtimeRoot, requireProcessEvidence: true, dataDir });
  if (running.running && (!running.runningRelease
    || await releaseSupportsTerminalPayloadReferences(runtimeReleaseDirectory(runtimeRoot, running.runningRelease)))) {
    throw new Error("Stop the runtime before checking rollback storage compatibility");
  }
  await assertLegacyTerminalOutboxPayloads(databaseFile);
}

export async function runtimeStatus({
  runtimeRoot = defaultRuntimeRoot(), requireProcessEvidence = false, dataDir,
} = {}) {
  const layout = runtimeLayout(runtimeRoot);
  const pointer = JSON.parse(await readFile(layout.currentFile, "utf8").catch(() => "{}"));
  const lockText = await readFile(path.join(dataDir ?? layout.dataDir, "bot.lock"), "utf8").catch((error) => {
    if (requireProcessEvidence && error.code !== "ENOENT") throw error;
    return null;
  });
  const lock = JSON.parse(lockText ?? "{}");
  if (requireProcessEvidence && lockText !== null && (!Number.isSafeInteger(lock.pid) || lock.pid <= 0)) {
    throw new Error("Agent Hub lock has no valid process identity");
  }
  const pid = Number.isSafeInteger(lock.pid) ? lock.pid : null;
  const running = pid !== null && processIsAlive(pid);
  const runningRelease = running ? String(lock.releaseId ?? "").trim() || null : null;
  return {
    root: layout.root,
    current: pointer.current ?? null,
    previous: runtimePreviousRelease(pointer),
    configured: await exists(layout.configFile),
    active: await exists(layout.activationFile),
    running,
    ready: running && lock.ready === true,
    pid: running ? pid : null,
    runningRelease,
    restartRequired: running && pointer.current != null && runningRelease !== pointer.current,
  };
}

export function parseRuntimeArguments(args) {
  const command = args[0] ?? "status";
  let runtimeRoot = defaultRuntimeRoot();
  let expectedReleaseVersion = null, publicationRevision = null;
  let sourceConfigurationPath = null;
  for (let index = 1; index < args.length; index += 1) {
    if (args[index] === "--runtime-root" && args[index + 1]) runtimeRoot = path.resolve(args[++index]);
    else if (args[index] === "--expected-release-version" && args[index + 1] && expectedReleaseVersion === null) expectedReleaseVersion = args[++index];
    else if (args[index] === "--publication-revision" && args[index + 1] && publicationRevision === null) publicationRevision = args[++index];
    else if (args[index] === "--source-configuration" && command === "deploy"
        && args[index + 1] && sourceConfigurationPath === null) sourceConfigurationPath = path.resolve(args[++index]);
    else throw new Error(`Unknown argument: ${args[index]}`);
  }
  if (expectedReleaseVersion !== null || publicationRevision !== null) {
    if (command !== "deploy" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(publicationRevision ?? "")) {
      throw new Error("Frozen deploy requires its original source and artifact version");
    }
    artifactVersionIdentity(expectedReleaseVersion);
  }
  return { command, runtimeRoot, expectedReleaseVersion, publicationRevision, sourceConfigurationPath };
}

export async function main(args = process.argv.slice(2)) {
  const { command, runtimeRoot, expectedReleaseVersion, publicationRevision, sourceConfigurationPath } = parseRuntimeArguments(args);
  if (command === "deploy") {
    let sourceConfiguration;
    if (sourceConfigurationPath) {
      try {
        sourceConfiguration = JSON.parse(await readFile(sourceConfigurationPath, "utf8"));
        if (!sourceConfiguration || typeof sourceConfiguration !== "object") throw new Error();
      } catch {
        throw new Error("Cannot read staged source installer configuration");
      }
    }
    const result = await deployRuntime({ runtimeRoot, expectedReleaseVersion, publicationRevision, sourceConfiguration });
    if (!sourceConfiguration) await prepareRuntimeConfig({ runtimeRoot });
    console.log(`Runtime release deployed: ${result.releaseId}`);
  } else if (command === "activate") {
    const result = await activateRuntime({ runtimeRoot });
    console.log(`Runtime activated: ${result.releaseId}`);
  } else if (command === "rollback") {
    const result = await rollbackRuntime({ runtimeRoot });
    console.log(`Runtime rolled back: ${result.current}`);
  } else if (command === "status") {
    console.log(JSON.stringify(await runtimeStatus({ runtimeRoot }), null, 2));
  } else {
    throw new Error(`Unknown command: ${command}`);
  }
}
