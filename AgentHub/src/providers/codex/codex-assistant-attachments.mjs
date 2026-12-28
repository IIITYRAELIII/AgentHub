import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { attachmentMetadataFromId } from "../../domain/attachment-files.mjs";
import { pathInsideOrSame } from "../../infrastructure/filesystem/config.mjs";
import { generatedImagePathIdentity } from "./codex-generated-image-path.mjs";

const IMAGE_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".bmp", "image/bmp"],
]);

const DATA_URL = /^data:(image\/(?:png|jpeg|webp|gif|bmp));base64,([a-z0-9+/]+={0,2})$/iu;
const IMAGE_FILE = /\.(?:png|jpe?g|webp|gif|bmp)$/iu;
const CLIPBOARD_FILE = /^codex-clipboard-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:png|jpe?g|webp|gif|bmp)$/iu;

function descriptor(id, extension, {
  missing = false,
  privateName = false,
  displayName = "",
  contentType = "",
} = {}) {
  return {
    id,
    name: displayName || (privateName ? "Изображение" : id),
    type: contentType || IMAGE_TYPES.get(extension) || "application/octet-stream",
    ...(missing ? { missing: true } : {}),
  };
}

function privateFileName(prefix, source, extension) {
  return `${prefix}-${createHash("sha256").update(source).digest("hex")}${extension}`;
}

async function copyGeneratedImage(source, target) {
  // History may start reading while the live item is being imported.
  const pending = `${target}.${randomUUID()}.tmp`;
  try {
    await copyFile(source, pending);
    await rename(pending, target);
  } finally {
    await rm(pending, { force: true }).catch(() => {});
  }
}

function usableImage(info, maxBytes) {
  return info?.isFile() && info.size > 0 && info.size <= maxBytes;
}

async function retainedGeneratedImage(root, key, extension, maxBytes) {
  const drive = /^[a-z]:[\\/]/u.test(key);
  const canonical = drive ? `${key[0].toUpperCase()}${key.slice(1)}` : key;
  const name = privateFileName("codex-generated", canonical, extension);
  const target = path.join(root, name);
  const info = await stat(target).catch(() => null);
  if (drive && !usableImage(info, maxBytes)) {
    // Older imports used the incoming drive case in the stored attachment ID.
    const previousName = privateFileName("codex-generated", key, extension);
    const previousTarget = path.join(root, previousName);
    const previousInfo = await stat(previousTarget).catch(() => null);
    if (usableImage(previousInfo, maxBytes)) {
      return { name: previousName, target: previousTarget, info: previousInfo };
    }
  }
  return { name, target, info };
}

export function createCodexAssistantAttachmentImporter({
  attachmentRoot,
  temporaryRoot,
  generatedImageRoot,
  viewImageRoots = [],
  maxFiles = 8,
  maxBytes = 20 * 1024 * 1024,
}) {
  const targetRoot = path.resolve(attachmentRoot);
  const tempRoot = path.resolve(temporaryRoot);
  const generatedRoot = path.resolve(generatedImageRoot);
  const allowedViewRoots = [...new Set(viewImageRoots.map((value) => path.resolve(value)))];

  return async function importCodexAssistantAttachments(values, { onGeneratedImageReady, onGeneratedImageFiles } = {}) {
    const imported = [];
    const generatedKeys = new Set();
    await mkdir(targetRoot, { recursive: true });
    for (const item of Array.isArray(values) ? values.slice(0, maxFiles) : []) {
      if (item?.type === "data") {
        const match = DATA_URL.exec(String(item.value ?? ""));
        if (!match) continue;
        const bytes = Buffer.from(match[2], "base64");
        if (bytes.length <= 0 || bytes.length > maxBytes) continue;
        const extension = match[1].toLowerCase() === "image/jpeg"
          ? ".jpg"
          : `.${match[1].slice("image/".length).toLowerCase()}`;
        const name = `codex-inline-${createHash("sha256").update(bytes).digest("hex")}${extension}`;
        const target = path.join(targetRoot, name);
        await writeFile(target, bytes, { flag: "wx" }).catch((error) => {
          if (error?.code !== "EEXIST") throw error;
        });
        imported.push(descriptor(name, extension, { privateName: true }));
        continue;
      }

      const generated = item?.type === "generated-path";
      const displayed = item?.type === "display-path";
      const viewed = item?.type === "view-path" || displayed;
      const clipboard = item?.type === "path";
      if (!generated && !viewed && !clipboard) continue;
      const source = path.resolve(String(item.value ?? ""));
      const sourceName = path.basename(source);
      const extension = path.extname(sourceName).toLowerCase();
      const hubMetadata = clipboard && pathInsideOrSame(source, targetRoot)
        ? attachmentMetadataFromId(sourceName)
        : null;
      if (hubMetadata) {
        let sourceInfo = null;
        try {
          sourceInfo = await stat(source);
        } catch {
          // The descriptor below keeps history explicit when a retained file is missing.
        }
        imported.push(descriptor(sourceName, extension, {
          displayName: String(item.name ?? "").trim() || hubMetadata.name,
          contentType: hubMetadata.type,
          missing: !sourceInfo?.isFile() || sourceInfo.size <= 0 || sourceInfo.size > maxBytes,
        }));
        continue;
      }
      if (!IMAGE_FILE.test(sourceName)) continue;
      if (generated) {
        if (!pathInsideOrSame(source, generatedRoot)) continue;
        const key = generatedImagePathIdentity(source);
        if (generatedKeys.has(key)) continue;
        generatedKeys.add(key);
        const sourceInfo = await stat(source).catch(() => null);
        if (sourceInfo && !usableImage(sourceInfo, maxBytes)) continue;
        if (sourceInfo) onGeneratedImageReady?.(sourceInfo.mtimeMs);
        const { name, target, info } = await retainedGeneratedImage(targetRoot, key, extension, maxBytes);
        if (sourceInfo && (!info?.isFile() || info.size !== sourceInfo.size)) await copyGeneratedImage(source, target);
        if (sourceInfo) onGeneratedImageFiles?.(source, target);
        imported.push(descriptor(name, extension, {
          privateName: true, missing: !sourceInfo && !usableImage(info, maxBytes),
        }));
        continue;
      }
      if (viewed && !allowedViewRoots.some((root) => pathInsideOrSame(source, root))) continue;
      if (clipboard && (!pathInsideOrSame(source, tempRoot) || !CLIPBOARD_FILE.test(sourceName))) continue;

      const privateName = viewed;
      const name = displayed
          ? privateFileName("codex-displayed", source, extension)
          : viewed
          ? privateFileName("codex-viewed", source, extension)
          : sourceName;
      const target = path.join(targetRoot, name);
      let sourceInfo;
      try {
        sourceInfo = await stat(source);
      } catch {
        let durableInfo = null;
        try {
          durableInfo = await stat(target);
        } catch {
          // A source can disappear after the first history read; the private copy remains canonical.
        }
        if (durableInfo?.isFile() && durableInfo.size > 0 && durableInfo.size <= maxBytes) {
          imported.push(descriptor(name, extension, { privateName: true }));
        } else if (privateName) {
          imported.push(descriptor(name, extension, { missing: true, privateName: true }));
        }
        continue;
      }
      if (!sourceInfo.isFile() || sourceInfo.size <= 0 || sourceInfo.size > maxBytes) continue;
      let targetInfo = null;
      try {
        targetInfo = await stat(target);
      } catch {
        // The first history read creates the private durable copy.
      }
      if (!targetInfo?.isFile() || targetInfo.size !== sourceInfo.size) {
        await copyFile(source, target);
      }
      imported.push(descriptor(name, extension, { privateName }));
    }
    return imported;
  };
}
