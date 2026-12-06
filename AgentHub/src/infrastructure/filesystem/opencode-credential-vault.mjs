import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicAccountFile, windowsAccountCrypt } from "./github-account-vault.mjs";
import { protectRuntimeDirectory } from "./runtime-security.mjs";

export const openCodeProviderId = value => typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,79}$/u.test(value);

export class OpenCodeCredentialVault {
  constructor(directory, { crypt = windowsAccountCrypt } = {}) {
    this.directory = directory;
    this.file = path.join(directory, "credentials.json");
    this.crypt = crypt;
  }

  async read() {
    try {
      const { version, keys } = JSON.parse(await readFile(this.file, "utf8"));
      if (version !== 1 || !keys || Array.isArray(keys) || typeof keys !== "object"
        || Object.entries(keys).some(([id, secret]) => !openCodeProviderId(id)
          || (secret !== null && (typeof secret !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/u.test(secret))))) throw new Error();
      return keys;
    } catch (error) {
      if (error.code === "ENOENT") return {};
      throw new Error("Не удалось прочитать защищённое хранилище OpenCode");
    }
  }

  async credentials(keys) {
    const entries = await Promise.all(Object.entries(keys)
      .filter(([, secret]) => secret !== null)
      .map(async ([id, secret]) => [id, (await this.crypt(Buffer.from(secret, "base64"), true)).toString("utf8")]));
    return new Map(entries);
  }

  async update(id, key) {
    if (!openCodeProviderId(id)) throw new Error("Некорректный API-провайдер OpenCode");
    const keys = await this.read();
    try {
      // A tombstone prevents a deleted legacy key from returning on restart.
      keys[id] = key === null ? null : (await this.crypt(Buffer.from(key))).toString("base64");
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await protectRuntimeDirectory(this.directory);
      await atomicAccountFile(this.file, JSON.stringify({ version: 1, keys }));
    } catch {
      throw new Error("Не удалось обновить защищённое хранилище OpenCode");
    }
  }
}
