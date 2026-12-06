import { createHash, randomBytes, randomUUID } from "node:crypto";
import { link, lstat, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { protectRuntimeConfig } from "../infrastructure/filesystem/runtime-security.mjs";
import { planUsageSyncServerSetting } from "../infrastructure/filesystem/usage-sync-settings-migration.mjs";
import { writeTextAtomic } from "../infrastructure/persistence/state-store.mjs";

async function optionalText(file) {
  return readFile(file, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function createSourceSecret(root, relative, lease) {
  const parent = await realpath(path.dirname(path.resolve(root, relative)));
  const within = path.relative(await realpath(root), parent);
  if (path.isAbsolute(within) || within.split(path.sep)[0] === "..") {
    throw new Error("Shared Dashboard bot secret file must stay inside the Agent Hub runtime");
  }
  const file = path.join(parent, path.basename(relative));
  const existing = await lstat(file).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing?.isFile()) return null;
  if (existing) throw new Error("Shared Dashboard bot secret is not a regular file");
  const temporary = `${file}.install-${randomUUID()}`;
  const payload = randomBytes(48).toString("base64url") + "\n";
  try {
    await writeFile(temporary, payload, { flag: "wx", flush: true, mode: 0o600 });
    await protectRuntimeConfig(temporary);
    await lease.assertOwned();
    await link(temporary, file);
    return { file, payload };
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export async function withSourceInstallationConfiguration({
  layout, sourceConfiguration, previousReleaseId, lease,
}, commit) {
  const { config, previousSha256, secretFile = null } = sourceConfiguration;
  if (!config || typeof config !== "object" || Array.isArray(config)
      || (previousSha256 !== null && !/^[a-f0-9]{64}$/u.test(previousSha256 ?? ""))
      || (secretFile !== null && (typeof secretFile !== "string" || !secretFile || path.isAbsolute(secretFile)))) {
    throw new Error("Invalid source installer configuration");
  }
  const target = layout.configFile;
  const previous = await optionalText(target);
  const digest = previous === null ? null : createHash("sha256").update(previous).digest("hex");
  if (digest !== previousSha256) throw new Error("Configuration changed during source installation");
  const settings = await planUsageSyncServerSetting({ layout, previousReleaseId, config });
  const next = JSON.stringify(settings.config, null, 2) + "\n";
  let createdSecret;
  let applyingConfig = false;
  try {
    if (secretFile) createdSecret = await createSourceSecret(layout.root, secretFile, lease);
    await lease.assertOwned();
    if (await optionalText(target) !== previous) throw new Error("Configuration changed during source installation");
    applyingConfig = true;
    await writeTextAtomic(target, next);
    await protectRuntimeConfig(target);
    return await commit();
  } catch (error) {
    if (!applyingConfig && !createdSecret) throw error;
    try {
      await lease.assertOwned();
      const current = await optionalText(target);
      if (applyingConfig && current === next) {
        if (previous === null) await rm(target);
        else await writeTextAtomic(target, previous);
      } else if (applyingConfig && current !== previous) {
        throw new Error("Configuration changed before installer rollback");
      }
      if (createdSecret && await optionalText(createdSecret.file) === createdSecret.payload) {
        await rm(createdSecret.file);
      }
    } catch (rollback) {
      throw new AggregateError([error, rollback], "Source installation configuration rollback is incomplete", { cause: error });
    }
    throw error;
  }
}
