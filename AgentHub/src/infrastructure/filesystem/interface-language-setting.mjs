import { readFile, rename } from "node:fs/promises";
import path from "node:path";
import { interfaceLocalization } from "../../../assets/web-app/interface-language/index.mjs";
import { writeTextAtomic } from "../persistence/state-store.mjs";
import { protectRuntimeConfig } from "./runtime-security.mjs";

const { isPreference, localeFor, preference } = interfaceLocalization;

export async function loadInterfaceLanguageSetting(configPath, initialValue, {
  systemLanguage = () => Intl.DateTimeFormat().resolvedOptions().locale,
  protect = protectRuntimeConfig,
} = {}) {
  const file = path.join(path.dirname(configPath), "interface-language.json");
  const saved = await readFile(file, "utf8").then(JSON.parse).catch(error => {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  });
  const system = localeFor("system", systemLanguage());
  let value = isPreference(saved?.value) ? saved.value : preference(initialValue);
  let revision = Number.isSafeInteger(saved?.revision) && saved.revision >= 0 ? saved.revision : 0;
  let tail = Promise.resolve();
  const snapshot = () => ({ value, language: value === "system" ? system : value, revision });

  return Object.freeze({
    snapshot,
    update(next) {
      if (!isPreference(next)) throw new RangeError("Invalid interface language");
      const mutation = tail.then(async () => {
        if (value === next) return { changed: false, ...snapshot() };
        const nextRevision = revision + 1;
        await writeTextAtomic(file, JSON.stringify({ value: next, revision: nextRevision }) + "\n", {
          renameImpl: async (temporary, target) => {
            await protect(temporary);
            await rename(temporary, target);
          },
        });
        value = next;
        revision = nextRevision;
        return { changed: true, ...snapshot() };
      });
      tail = mutation.catch(() => {});
      return mutation;
    },
  });
}
