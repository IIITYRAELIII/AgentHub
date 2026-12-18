import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import { writeTextAtomic } from "./state-store.mjs";

export const AGENT_HUB_GUIDE_MAXIMUM_BYTES = 64 * 1024;
export const GLOBAL_PRE_TURN_MAXIMUM_BYTES = 32 * 1024;

function byteLength(content) {
  return Buffer.byteLength(String(content ?? ""), "utf8");
}

function documentSnapshot(content, maximumBytes, exists = true) {
  return {
    content,
    bytes: byteLength(content),
    maximumBytes,
    exists,
  };
}

async function readOptionalText(file) {
  try {
    return { content: await readFile(file, "utf8"), exists: true };
  } catch (error) {
    if (error?.code === "ENOENT") return { content: "", exists: false };
    throw error;
  }
}

function splitGuide(content) {
  const headings = [...content.matchAll(/^##[ \t]+([^\r\n]+)\r?$/gmu)];
  const title = content.match(/^#[ \t]+[^\r\n]+\r?\n/u)?.[0] ?? "";
  const intro = content.slice(title.length, headings[0]?.index ?? content.length);
  const sections = [
    ...(intro.trim() ? [{ id: "intro", title: "Об Agent Hub", source: intro }] : []),
    ...headings.map((heading, index) => ({
      id: heading[1].trim().toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, ""),
      title: heading[1].trim(),
      source: content.slice(heading.index, headings[index + 1]?.index),
    })),
  ];
  return { title, sections };
}

export class PreTurnInstructionStore {
  #guideDocument = null;
  #guideParts = null;
  #disabledGuideSections = new Set();

  constructor({ guideFile, globalFile } = {}) {
    if (!String(guideFile ?? "").trim()) throw new TypeError("guideFile is required");
    if (!String(globalFile ?? "").trim()) throw new TypeError("globalFile is required");
    this.guideFile = path.resolve(guideFile);
    this.globalFile = path.resolve(globalFile);
    this.guideSettingsFile = path.join(path.dirname(this.globalFile), "hub-guide-disabled-sections.json");
  }

  async loadGuide() {
    const content = await readFile(this.guideFile, "utf8");
    const bytes = byteLength(content);
    if (!content.trim()) throw new Error("Agent Hub Guide is empty");
    if (bytes > AGENT_HUB_GUIDE_MAXIMUM_BYTES) throw new Error("Agent Hub Guide exceeds its size limit");
    this.#guideDocument = Object.freeze(documentSnapshot(content, AGENT_HUB_GUIDE_MAXIMUM_BYTES));
    this.#guideParts = splitGuide(content);
    const settings = await readOptionalText(this.guideSettingsFile);
    const ids = settings.exists ? JSON.parse(settings.content) : [];
    this.#disabledGuideSections = new Set(Array.isArray(ids) ? ids : []);
    return { ...this.#guideDocument };
  }

  guide() {
    if (!this.#guideDocument) throw new Error("Agent Hub Guide is not loaded");
    if (this.#guideParts.sections.some(section => this.#disabledGuideSections.has(section.id))) {
      const included = this.#guideParts.sections.filter(section => !this.#disabledGuideSections.has(section.id));
      const content = included.length ? this.#guideParts.title + included.map(section => section.source).join("") : "";
      return { ...documentSnapshot(content, AGENT_HUB_GUIDE_MAXIMUM_BYTES), disabled: !included.length };
    }
    return { ...this.#guideDocument };
  }

  guideSections() {
    return this.#guideParts.sections.map(({ id, title, source }) => ({
      id, title, content: (id === "intro" ? source : source.replace(/^[^\n]*(?:\n|$)/u, "")).trim(),
      enabled: !this.#disabledGuideSections.has(id),
    }));
  }

  async setGuideSection({ id, enabled } = {}) {
    if (typeof enabled !== "boolean" || !this.#guideParts.sections.some(section => section.id === id)) {
      throw new Error("Раздел Hub Agent Guide не найден.");
    }
    if (enabled === !this.#disabledGuideSections.has(id)) return this.guideSections();
    const disabled = new Set(this.#disabledGuideSections);
    if (enabled) disabled.delete(id);
    else disabled.add(id);
    await mkdir(path.dirname(this.guideSettingsFile), { recursive: true });
    await writeTextAtomic(this.guideSettingsFile, JSON.stringify([...disabled]) + "\n");
    this.#disabledGuideSections = disabled;
    return this.guideSections();
  }

  async global() {
    const document = await readOptionalText(this.globalFile);
    const snapshot = documentSnapshot(
      document.content,
      GLOBAL_PRE_TURN_MAXIMUM_BYTES,
      document.exists,
    );
    if (snapshot.bytes > GLOBAL_PRE_TURN_MAXIMUM_BYTES) {
      throw new Error("Global pre-turn instructions exceed their size limit");
    }
    return snapshot;
  }

  async snapshot() {
    const global = await this.global();
    const guide = this.guide();
    return { guide, global, guideSections: this.guideSections() };
  }

  async updateGlobal(content) {
    const value = String(content ?? "");
    if (byteLength(value) > GLOBAL_PRE_TURN_MAXIMUM_BYTES) {
      throw new Error("Global pre-turn instructions exceed their size limit");
    }
    await mkdir(path.dirname(this.globalFile), { recursive: true });
    await writeTextAtomic(this.globalFile, value);
    return documentSnapshot(value, GLOBAL_PRE_TURN_MAXIMUM_BYTES);
  }
}
