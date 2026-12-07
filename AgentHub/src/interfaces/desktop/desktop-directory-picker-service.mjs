import { readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { hasHubOwnerAccess } from "./desktop-control-router.mjs";
import { pickWindowsDirectory } from "../../infrastructure/process/windows-directory-picker.mjs";

const LOCAL_PICKER_SOURCES = new Set([
  "desktop-control",
  "local-mini-app",
  "local-vscode-webview",
  "vscode",
]);

export class DesktopDirectoryPickerService {
  #pickDirectory;
  #projectRoot;

  constructor({ pickDirectory = pickWindowsDirectory, projectRoot = process.cwd() } = {}) {
    if (typeof pickDirectory !== "function") throw new TypeError("pickDirectory is required");
    this.#pickDirectory = pickDirectory;
    this.#projectRoot = projectRoot;
  }

  async browse(params = {}, context = {}) {
    const initialPath = String(params.initialPath ?? "").trim();
    if (initialPath.length > 1_000) throw new Error("Путь к каталогу слишком длинный");
    if (params.list === true) {
      if (!hasHubOwnerAccess(context)) throw new Error("Команда доступна владельцу Agent Hub");
      const requestedPath = initialPath || this.#projectRoot;
      if (!path.isAbsolute(requestedPath)) throw new Error("Укажите абсолютный путь к каталогу на машине Hub");
      const current = await realpath(requestedPath);
      const entries = (await readdir(current, { withFileTypes: true }))
        .filter(entry => entry.isDirectory())
        .sort((left, right) => left.name.localeCompare(right.name));
      const offset = Number.isSafeInteger(params.offset) && params.offset > 0 ? params.offset : 0;
      const end = offset + 100;
      const parent = path.dirname(current);
      return {
        current,
        parent: parent === current ? null : parent,
        directories: entries.slice(offset, end).map(entry => ({ name: entry.name, path: path.join(current, entry.name) })),
        nextOffset: end < entries.length ? end : null,
      };
    }
    const source = String(context?.source ?? "").trim();
    if (!LOCAL_PICKER_SOURCES.has(source)) {
      const error = new Error("Выбор каталога через Проводник доступен только в локальном Agent Hub");
      error.code = "directory-picker-unavailable";
      throw error;
    }
    return this.#pickDirectory({ initialPath });
  }
}
