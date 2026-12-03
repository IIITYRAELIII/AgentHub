import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { runtimeLayout, runtimeReleaseDirectory } from "../infrastructure/filesystem/runtime-layout.mjs";
import {
  readRuntimeManifest, readRuntimePointer, withRuntimeInstallationLease, writeRuntimePointer,
} from "../infrastructure/filesystem/runtime-installation-custody.mjs";
import { protectRuntimeConfig } from "../infrastructure/filesystem/runtime-security.mjs";
import { withInterprocessLocks } from "../infrastructure/process/interprocess-lock.mjs";
import { isLocalBranchLaunch } from "./local-window-control.mjs";

const execute = promisify(execFile);
const operationIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const panelEntry = "src/composition/local-window-web/panel-server.mjs";
const browserEntry = "src/composition/local-window-web/browser-entry.mjs";
const declares = (manifest, entry) => manifest.files.some(file => file.path === entry);

async function startPanel(root) {
  const child = spawn(path.join(root, "AgentHub.RuntimeHost.exe"), ["--local-window-web"], {
    cwd: root, detached: true, windowsHide: true, stdio: "ignore",
  });
  await once(child, "spawn");
  child.unref();
}

async function retirePanel({ root, candidate, operationId, releaseId, previous }) {
  const helper = path.join(candidate, "AgentHub.RuntimeHost.exe");
  await execute(helper, ["--local-window-worker", root, "--local-window-panel-upgrade",
    operationId, releaseId, previous], { cwd: root, windowsHide: true, timeout: 55_000, maxBuffer: 8 * 1024 });
}

export async function upgradePanelAfterLocalLaunch({
  runtimeRoot, releaseId = process.env.AGENT_HUB_RELEASE_ID,
  operationId = process.env.AGENT_HUB_LOCAL_START_OPERATION_ID,
  retire = retirePanel, openPanel = startPanel,
} = {}) {
  if (process.platform !== "win32" || !path.isAbsolute(runtimeRoot ?? "") ||
      !releaseId?.startsWith("local-branch-") || !operationIdPattern.test(operationId ?? "")) return false;
  const { root, dataDir, currentFile } = runtimeLayout(runtimeRoot);
  const directory = path.join(dataDir, "local-window");
  const candidate = runtimeReleaseDirectory(root, releaseId);
  const initial = await readRuntimePointer(root);
  if (initial.current !== releaseId || !initial.localWindowRelease || initial.localWindowRelease === releaseId) return false;
  const previous = initial.localWindowRelease;
  const priorDirectory = runtimeReleaseDirectory(root, previous);
  const { manifest: selected, sha256: selectedHash } = await readRuntimeManifest(candidate);
  const { manifest: installed, sha256: priorHash } = await readRuntimeManifest(priorDirectory);
  if (!declares(selected, panelEntry) || !declares(selected, browserEntry)
      || !declares(installed, panelEntry) || declares(installed, browserEntry)) return false;

  const stillSelected = async () => {
    const pointer = await readRuntimePointer(root);
    return pointer.current === releaseId && pointer.localWindowRelease === previous ? pointer : null;
  };
  const readOriginal = async () => {
    const receipt = JSON.parse(await readFile(path.join(directory, operationId + ".json"), "utf8"));
    return receipt.id === operationId && isLocalBranchLaunch(receipt.action) && receipt.release === releaseId
      && receipt.commit === selected.publicationRevision ? receipt : null;
  };

  // A lost launch reply can leave UNKNOWN until the old panel reconciles it
  // under dispatch. Observe without taking the lock until the receipt is Ready.
  for (;;) {
    if (!await stillSelected()) return false;
    const original = await readOriginal();
    if (original?.phase === "ready") break;
    if (original?.phase !== "starting" && original?.phase !== "unknown") return false;
    await delay(1_000, undefined, { ref: false });
  }
  return withInterprocessLocks([path.join(directory, "dispatch")], dispatch =>
    withRuntimeInstallationLease(root, async lease => {
      const pointer = await stillSelected();
      if (!pointer || (await readOriginal())?.phase !== "ready") return false;
      if ((await readRuntimeManifest(candidate)).sha256 !== selectedHash
          || (await readRuntimeManifest(priorDirectory)).sha256 !== priorHash) return false;
      await dispatch.assertOwned();
      await lease.assertOwned();
      try {
        await writeRuntimePointer(root, { ...pointer, localWindowRelease: releaseId });
        await protectRuntimeConfig(currentFile);
        await retire({ root, candidate, operationId, releaseId, previous });
      } catch (error) {
        await lease.assertOwned();
        await writeRuntimePointer(root, pointer);
        await protectRuntimeConfig(currentFile);
        await openPanel(root);
        throw error;
      }
      await openPanel(root);
      return true;
    }));
}
