import { readFile } from "node:fs/promises";
import path from "node:path";
import { recommendedProviderCli } from "./recommended-provider-cli-versions.mjs";
import { readRuntimePointer } from "../infrastructure/filesystem/runtime-installation-custody.mjs";
import { runtimePreviousRelease } from "../infrastructure/filesystem/runtime-release-retention-policy.mjs";
import { writeTextAtomic } from "../infrastructure/persistence/state-store.mjs";

export async function applyInstalledReleaseCliRecommendations({
  runtimeRoot, releaseId, dataDir, update, versions = recommendedProviderCli,
}) {
  if (!runtimeRoot || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,159}$/u.test(releaseId ?? "")) return;
  const pointer = await readRuntimePointer(runtimeRoot);
  if (pointer?.current !== releaseId || !runtimePreviousRelease(pointer)
    || runtimePreviousRelease(pointer) === releaseId) return;
  const file = path.join(dataDir, `provider-cli-update-${releaseId}.json`);
  const previous = await readFile(file, "utf8").then(JSON.parse, error => {
    if (error.code !== "ENOENT") throw error;
    return {};
  });
  const results = await Promise.all(Object.entries(versions)
    .filter(([provider, version]) => version && previous[provider]?.version !== version)
    .map(async ([provider, version]) => [provider, version, await update(provider, version)]));
  const completed = results.filter(([, , result]) => result !== "retry");
  if (completed.length) {
    const receipt = Object.fromEntries(completed.map(([provider, version, result]) => [provider, { version, result }]));
    await writeTextAtomic(file, JSON.stringify({ ...previous, ...receipt }));
  }
  return results;
}
