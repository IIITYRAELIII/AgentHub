import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import path from "node:path";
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

export async function upgradePanelAfterLocalLaunch({
  runtimeRoot, releaseId = process.env.AGENT_HUB_RELEASE_ID,
  operationId = process.env.AGENT_HUB_LOCAL_START_OPERATION_ID,
} = {}) {
  if (process.platform !== "win32" || !path.isAbsolute(runtimeRoot ?? "") ||
      !releaseId?.startsWith("local-branch-") || !operationIdPattern.test(operationId ?? "")) return false;
  const { root, dataDir, currentFile } = runtimeLayout(runtimeRoot);
  const directory = path.join(dataDir, "local-window");
  const candidate = runtimeReleaseDirectory(root, releaseId);
  const initial = await readRuntimePointer(root);
  if (initial.current !== releaseId || !initial.localWindowRelease || initial.localWindowRelease === releaseId) return false;

  // The old panel owns dispatch until it writes the original Ready receipt.
  return withInterprocessLocks([path.join(directory, "dispatch")], dispatch =>
    withRuntimeInstallationLease(root, async lease => {
      const pointer = await readRuntimePointer(root);
      const previous = pointer.localWindowRelease;
      if (pointer.current !== releaseId || previous !== initial.localWindowRelease) return false;
      const receipt = JSON.parse(await readFile(path.join(directory, operationId + ".json"), "utf8"));
      if (receipt.id !== operationId || !isLocalBranchLaunch(receipt.action) ||
          receipt.phase !== "ready" || receipt.release !== releaseId) return false;
      const { manifest: selected } = await readRuntimeManifest(candidate);
      if (receipt.commit !== selected.publicationRevision ||
          !declares(selected, panelEntry) || !declares(selected, browserEntry)) return false;
      const { manifest: installed } = await readRuntimeManifest(runtimeReleaseDirectory(root, previous));
      if (!declares(installed, panelEntry) || declares(installed, browserEntry)) return false;
      const helper = path.join(candidate, "AgentHub.RuntimeHost.exe");
      await dispatch.assertOwned();
      await lease.assertOwned();
      try {
        await writeRuntimePointer(root, { ...pointer, localWindowRelease: releaseId });
        await protectRuntimeConfig(currentFile);
        await execute(helper, ["--local-window-worker", root, "--local-window-panel-upgrade",
          operationId, releaseId, previous], { cwd: root, windowsHide: true, timeout: 55_000, maxBuffer: 8 * 1024 });
      } catch (error) {
        await lease.assertOwned();
        await writeRuntimePointer(root, pointer);
        await protectRuntimeConfig(currentFile);
        await startPanel(root);
        throw error;
      }
      await startPanel(root);
      return true;
    }));
}
