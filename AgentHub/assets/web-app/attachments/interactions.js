"use strict";

(() => {
  const imageLinkExtensions = new Set([
    "apng", "avif", "bmp", "cur", "dib", "gif", "ico", "jfif", "jpe", "jpeg", "jpg",
    "png", "svg", "webp",
  ]);
  const fileOnlyImageExtensions = new Set(["heic", "heif", "jp2", "j2k", "jxl", "psd", "tga", "tif", "tiff"]);
  const imageLinkMimeTypes = new Set([
    "image/*", "image/apng", "image/avif", "image/bmp", "image/gif", "image/jpeg",
    "image/pjpeg", "image/png", "image/svg+xml", "image/vnd.microsoft.icon", "image/webp",
    "image/x-icon", "image/x-ms-bmp",
  ]);
  const knownFileExtensions = new Set([
    ...imageLinkExtensions,
    ...fileOnlyImageExtensions,
    "avi", "bsl", "c", "cfe", "cf", "cmd", "cpp", "cs", "csproj", "css", "csv", "docx", "epf",
    "erf", "go", "h", "htm", "html", "ini", "java", "jpeg", "jpg", "js", "json", "jsx", "log", "m4v", "markdown",
    "md", "mjs", "mkv", "mov", "mp4", "pdf", "php", "png", "ps1", "py", "rb", "rs", "sh",
    "sql", "svg", "toml", "ts", "tsx", "tsv", "txt", "webm", "xml", "yaml", "yml",
  ]);
  const homeRelativeFolders = new Set([
    "appdata", "desktop", "documents", "downloads", "music", "pictures", "videos",
  ]);
  const uriSchemes = new Set([
    "callto", "data", "file", "ftp", "ftps", "javascript", "mailto", "sip", "sips", "sms", "ssh", "tel", "urn", "ws", "wss",
  ]);

  function windowsPathAbsolute(raw) {
    return /^\/?[A-Za-z]:[\\/]/u.test(String(raw ?? "").trim());
  }

  function normalizeWindowsPath(raw) {
    const source = String(raw ?? "").trim()
      .replace(/^\/(?=[A-Za-z]:[\\/])/u, "")
      .replaceAll("\\", "/");
    const match = source.match(/^([A-Za-z]):\/(.*)$/u);
    if (!match) return "";
    const segments = [];
    for (const segment of match[2].split("/")) {
      if (!segment || segment === ".") continue;
      if (segment === "..") {
        if (!segments.length) return "";
        segments.pop();
      } else {
        segments.push(segment);
      }
    }
    return `${match[1].toUpperCase()}:/${segments.join("/")}`;
  }

  function decodedUrlPart(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return String(value ?? "");
    }
  }

  function fileUriPath(raw) {
    const source = String(raw ?? "").trim();
    if (!/^file:/iu.test(source)) return "";
    const manual = source.match(/^file:\/\/(?<host>[^/?#]*)(?<pathname>\/[^?#]*)(?:[?#].*)?$/iu);
    if (manual?.groups) {
      const host = decodedUrlPart(manual.groups.host ?? "");
      const pathname = decodedUrlPart(manual.groups.pathname ?? "");
      if (!host || host.toLowerCase() === "localhost") return pathname;
      return `//${host}${pathname}`;
    }
    try {
      const url = new URL(source);
      if (url.protocol !== "file:") return "";
      const host = decodedUrlPart(url.hostname ?? "");
      const pathname = decodedUrlPart(url.pathname ?? "");
      if (!host || host.toLowerCase() === "localhost") return pathname;
      return `//${host}${pathname}`;
    } catch {
      return "";
    }
  }

  function wslMountWindowsPath(raw) {
    const source = String(raw ?? "").trim().replaceAll("\\", "/");
    const match = source.match(/^\/mnt\/([A-Za-z])\/(.*)$/u);
    return match ? `${match[1].toUpperCase()}:/${match[2]}` : "";
  }

  function normalizeFileReferenceValue(raw) {
    const source = String(raw ?? "").trim();
    const unwrapped = source.startsWith("<") && source.endsWith(">")
      ? source.slice(1, -1).trim()
      : source;
    const editorPath = /^vscode:\/\/file\/([^?#]+)(?:[?#].*)?$/iu.exec(unwrapped)?.[1];
    if (editorPath) {
      const decoded = decodedUrlPart(editorPath);
      const local = wslMountWindowsPath(decoded) || decoded;
      return windowsPathAbsolute(local) ? local : "";
    }
    const uriPath = fileUriPath(unwrapped);
    const localPath = uriPath || unwrapped;
    return wslMountWindowsPath(localPath) || localPath;
  }

  function appendUniquePath(paths, value) {
    const path = normalizeWindowsPath(value);
    if (!path) return;
    const key = path.toLowerCase();
    if (paths.some((entry) => entry.toLowerCase() === key)) return;
    paths.push(path);
  }

  function appendContextPath(paths, value) {
    if (Array.isArray(value)) {
      for (const item of value) appendContextPath(paths, item);
      return;
    }
    appendUniquePath(paths, value);
  }

  function fileReferenceBases(context = {}) {
    const paths = [];
    appendContextPath(paths, context.basePath);
    appendContextPath(paths, context.sessionCwd);
    appendContextPath(paths, context.projectRoot);
    appendContextPath(paths, context.workspaceRoots);
    appendContextPath(paths, context.projectRoots);
    appendContextPath(paths, context.roots);
    return paths;
  }

  function normalizedRelativeFile(file) {
    return String(file ?? "").trim().replaceAll("\\", "/").replace(/^\/+/u, "");
  }

  function homeRelativePath(file) {
    const normalized = normalizedRelativeFile(file);
    const first = normalized.split("/")[0]?.toLowerCase() ?? "";
    return homeRelativeFolders.has(first);
  }

  function resolveFileReference(raw, context = {}, options) {
    const reference = fileReferenceParts(raw, options);
    if (!reference) return null;
    const absolute = windowsPathAbsolute(reference.file);
    const candidates = [];
    if (absolute) {
      appendUniquePath(candidates, reference.file);
    } else if (homeRelativePath(reference.file) && !/^\.{1,2}[\\/]/u.test(reference.file)) {
      const homePath = normalizeWindowsPath(context.homePath ?? context.userProfile ?? "");
      if (homePath) appendUniquePath(candidates, `${homePath}/${normalizedRelativeFile(reference.file)}`);
    } else {
      for (const base of fileReferenceBases(context)) {
        appendUniquePath(candidates, `${base}/${normalizedRelativeFile(reference.file)}`);
      }
    }
    if (!candidates.length) return null;
    const suffix = reference.endLine ? `-${reference.endLine}`
      : reference.column ? `:${reference.column}` : "";
    const location = reference.line ? `:${reference.line}${suffix}` : "";
    return {
      ...reference,
      absolutePath: candidates[0],
      candidates,
      displayPath: reference.file,
      localPath: `${candidates[0]}${location}`,
    };
  }

  function fileReferenceParts(raw, { rejectExternalUris = false, markdownTarget = false } = {}) {
    const value = normalizeFileReferenceValue(raw);
    if (!value || /^(?:https?|vscode):/iu.test(value)) return null;
    const positioned = /^(?<file>.+?):(?<line>[1-9]\d*)(?::(?<column>[1-9]\d*)|-(?<endLine>[1-9]\d*))?$/u.exec(value);
    const file = String(positioned?.groups?.file ?? value).trim();
    const absolute = windowsPathAbsolute(file);
    const explicitlyRelative = /^\.{1,2}[\\/]/u.test(file);
    const name = file.replaceAll("\\", "/").split("/").at(-1) ?? "";
    const extension = name.match(/\.([^./\\\s:]+)$/u)?.[1]?.toLowerCase() ?? "";
    const markdownPath = markdownTarget && name && !/^[\\/]|[:?#]/u.test(file);
    const recognizableFile = knownFileExtensions.has(extension) || markdownPath;
    const scheme = rejectExternalUris ? value.match(/^([a-z][a-z0-9+.-]*):/iu)?.[1] : null;
    // A bare filename with a location can look like a URI, including README:2-3.
    if (scheme && !absolute
      && (scheme !== file || !recognizableFile || uriSchemes.has(scheme.toLowerCase()))) return null;
    if (!file || (!absolute && !explicitlyRelative && !positioned && !recognizableFile)) return null;
    const line = Number(positioned?.groups.line ?? 0);
    const column = Number(positioned?.groups.column ?? 0);
    const endLine = Number(positioned?.groups.endLine ?? 0);
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column)
      || (endLine && (!Number.isSafeInteger(endLine) || endLine < line))) return { file, line: 0, column: 0 };
    return endLine ? { file, line, column, endLine } : { file, line, column };
  }

  function vscodeFileHref(localPath) {
    const reference = fileReferenceParts(localPath);
    // VS Code's external file URI accepts a line and optional column.
    const target = reference?.endLine ? `${reference.file}:${reference.line}` : localPath;
    return `vscode://file/${encodeURI(target).replaceAll("#", "%23").replaceAll("?", "%3F")}`;
  }

  function isImageAttachment(value) {
    return Boolean(value?.isImage)
      || String(value?.type ?? "").toLowerCase().startsWith("image/");
  }

  function unavailableAttachmentError(error) {
    if (error?.attachmentUnavailable === true) return true;
    if (Number.isInteger(error?.statusCode)) return error.statusCode === 404;
    const code = String(error?.code ?? "").trim().toUpperCase();
    const message = String(error?.message ?? error ?? "").trim();
    return code === "ENOENT"
      || /\bENOENT\b/iu.test(message)
      || /\bHTTP 404\b/iu.test(message)
      || /(?:Файл|Миниатюра|Вложение)[^\r\n]*(?:недоступ|не найден)/iu.test(message);
  }

  function imageGallery(values) {
    return (Array.isArray(values) ? values : []).filter(isImageAttachment);
  }

  function attachmentPreviewSource(value, preferResourceUrl = false) {
    return String(
      value?.thumbnailUrl
      ?? value?.dataUrl
      ?? (preferResourceUrl ? value?.url : "")
      ?? "",
    ).trim();
  }

  function viewerGallery(values, preferResourceUrl = false) {
    return imageGallery(values).map((item) => {
      const resourceUrl = String(item?.url ?? "").trim();
      if (!preferResourceUrl || !resourceUrl || item?.dataUrl) return item;
      return { ...item, dataUrl: resourceUrl };
    });
  }

  function galleryIndex(value, length) {
    if (!Number.isFinite(Number(value)) || length <= 0) return 0;
    return Math.min(length - 1, Math.max(0, Math.trunc(Number(value))));
  }

  function moveGalleryIndex(index, direction, length) {
    const current = galleryIndex(index, length);
    if (direction < 0) return Math.max(0, current - 1);
    if (direction > 0) return Math.min(Math.max(0, length - 1), current + 1);
    return current;
  }

  function shouldDismissViewer(target, viewer, stage) {
    return target === viewer || target === stage;
  }

  function linkResource({ href = "", localPath = "", name = "" } = {}) {
    return {
      kind: "link",
      href: String(href),
      localPath: String(localPath),
      name: String(name).trim() || String(href),
    };
  }

  function imageLinkPreview({ href = "", localPath = "", type = "", attachmentName = "" } = {}) {
    const ending = (value) => value.match(/\.([^./\\\s:]+)$/u)?.[1]?.toLowerCase() ?? "";
    if (localPath) {
      const file = workspaceFilePath(localPath);
      return imageLinkExtensions.has(ending(file))
        ? { localPath, name: file.split(/[/\\]/u).at(-1) }
        : null;
    }
    try {
      const url = new URL(href);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
      const name = decodedUrlPart(url.pathname.split("/").at(-1) ?? "");
      const extension = ending(name);
      if (fileOnlyImageExtensions.has(extension) || fileOnlyImageExtensions.has(ending(attachmentName))) return null;
      const mime = String(type).split(";", 1)[0].trim().toLowerCase();
      return imageLinkExtensions.has(extension) || imageLinkMimeTypes.has(mime)
        ? { url: url.href, name }
        : null;
    } catch {
      return null;
    }
  }

  function workspaceFilePath(value) {
    return fileReferenceParts(String(value ?? ""))?.file ?? String(value ?? "").trim();
  }

  function resourceActions(resource, {
    localWorkspaceFilesAvailable: localFilesAvailable = true,
    vscode = false,
  } = {}) {
    if (resource?.kind !== "link") return ["copy", "save"];
    if (String(resource?.localPath ?? "").trim()) {
      if (!vscode && !localFilesAvailable) return ["save", "copy-path", "external-share"];
      return ["open-editor", "reveal", "copy-path", "copy-object", "save", "external-share"];
    }
    return ["open", "copy", "save"];
  }

  function localWorkspaceFilesAvailable({ vscode = false, protocol = "", hostname = "" } = {}) {
    if (vscode) return true;
    return ["http:", "https:"].includes(String(protocol).toLowerCase())
      && ["127.0.0.1", "localhost", "::1"].includes(String(hostname).toLowerCase());
  }

  function workspaceFileRevealBridgeFallbackAllowed(error) {
    return String(error?.code ?? "") === "workspace-file-reveal-unavailable";
  }

  async function revealWorkspaceFileResource({
    target = "",
    vscode = false,
    localWorkspaceFilesAvailable: localFilesAvailable = false,
    remoteWorkspaceFileBridgeAvailable: bridgeAvailable = false,
    bridgeCall,
    revealOnServer,
    launchWorkspaceFileBridge,
  } = {}) {
    const localPath = String(target ?? "").trim();
    if (!localPath) throw new Error("Локальный путь не указан");
    if (vscode) {
      await bridgeCall("reveal-link", { localPath });
      return "vscode";
    }

    let serverRevealError = null;
    try {
      await revealOnServer(localPath);
      return "server";
    } catch (error) {
      serverRevealError = error;
    }

    const bridgeFallbackAllowed = workspaceFileRevealBridgeFallbackAllowed(serverRevealError);
    if (bridgeAvailable && bridgeFallbackAllowed) {
      await launchWorkspaceFileBridge("reveal", localPath);
      return "bridge";
    }

    if (!bridgeFallbackAllowed) throw serverRevealError;

    if (!localFilesAvailable) {
      throw new Error("Проводник на стороне runtime недоступен. Для режима удалённого устройства сопряги устройство и установи Windows File Bridge.");
    }

    throw serverRevealError;
  }

  window.AgentHubResourceInteractions = {
    attachmentPreviewSource,
    fileReferenceParts,
    fileReferenceBases,
    galleryIndex,
    imageGallery,
    imageLinkPreview,
    isImageAttachment,
    linkResource,
    localWorkspaceFilesAvailable,
    moveGalleryIndex,
    normalizeWindowsPath,
    revealWorkspaceFileResource,
    workspaceFileRevealBridgeFallbackAllowed,
    workspaceFilePath,
    resourceActions,
    resolveFileReference,
    shouldDismissViewer,
    unavailableAttachmentError,
    viewerGallery,
    vscodeFileHref,
    windowsPathAbsolute,
  };
})();
