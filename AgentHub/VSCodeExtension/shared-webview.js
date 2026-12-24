"use strict";

const { randomBytes } = require("node:crypto");
const { createServer } = require("node:http");
const path = require("node:path");
const vscode = require("vscode");
const { forLocale } = require("./interface-language.js");

const ASSET_ROOT = ["assets", "web-app"];

async function existingFile(uri, label, t) {
  try {
    const info = await vscode.workspace.fs.stat(uri);
    if (info.type & vscode.FileType.File) return uri;
  } catch {
    // The caller reports one stable diagnostic for missing runtime resources.
  }
  throw new Error(t("vscode.resourceMissing", { name: label }));
}

function runtimeAssetUri(runtimeUri, reference, clientAssets) {
  const pathname = clientAssets.localAssetPathname(reference);
  return pathname === "/work-log.css"
    ? vscode.Uri.joinPath(runtimeUri, "work-log.css")
    : vscode.Uri.joinPath(runtimeUri, ...ASSET_ROOT, ...pathname.slice(1).split("/"));
}

async function resolveSharedAssets({ runtimeUri, extensionUri }, t) {
  if (!runtimeUri) throw new Error(t("vscode.runtimeMissing"));
  if (!extensionUri) throw new Error(t("vscode.bridgeMissing"));
  const index = await existingFile(vscode.Uri.joinPath(runtimeUri, ...ASSET_ROOT, "index.html"), "index.html", t);
  const bootstrap = await existingFile(vscode.Uri.joinPath(extensionUri, "vscode-bootstrap.js"), "bootstrap", t);
  const registryTools = require(path.join(runtimeUri.fsPath, "theme-registry.cjs"));
  const clientAssets = require(path.join(runtimeUri.fsPath, "client-assets.cjs"));
  const themeRegistry = registryTools.loadThemeRegistry(path.join(runtimeUri.fsPath, ...ASSET_ROOT));
  return { clientAssets, index, bootstrap, themeRegistry, renderThemeHtml: registryTools.renderThemeHtml };
}

function resource(webview, uri) {
  return uri ? String(webview.asWebviewUri(uri)) : "";
}

async function serveVisualizationFrame(runtimeUri, signal) {
  const uri = vscode.Uri.joinPath(runtimeUri, ...ASSET_ROOT, "visualization-frame.html");
  const body = await vscode.workspace.fs.readFile(uri);
  signal.throwIfAborted();
  const server = createServer((request, response) => {
    if (request.url !== "/visualization-frame.html" || !["GET", "HEAD"].includes(request.method)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Security-Policy": "frame-ancestors vscode-webview: vscode-file:",
      "Content-Type": "text/html; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    }).end(request.method === "HEAD" ? undefined : body);
  });
  let abortListening;
  try {
    await new Promise((resolve, reject) => {
      abortListening = () => reject(signal.reason);
      signal.addEventListener("abort", abortListening, { once: true });
      server.once("error", reject);
      server.listen({ port: 0, host: "127.0.0.1", signal }, resolve);
    });
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", abortListening);
  }
  server.unref();
  return {
    address: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

function rewriteThemeCssUrls(css, stylesheetPathname, themeRegistry, webview, t) {
  const base = path.posix.dirname(stylesheetPathname);
  return String(css).replace(/url\(\s*(["']?)([^"'()]+)\1\s*\)/giu, (match, _quote, rawValue) => {
    const value = String(rawValue).trim();
    if (!value || /^(?:data:|blob:|https?:|#)/iu.test(value)) return match;
    const [rawPathname, suffix = ""] = value.split(/(?=[?#])/u, 2);
    const pathname = rawPathname.startsWith("/")
      ? path.posix.normalize(rawPathname)
      : path.posix.resolve(base, rawPathname);
    const item = themeRegistry.resources.get(pathname);
    if (!item) throw new Error(t("vscode.themeResourceMissing", { name: value }));
    return `url("${resource(webview, vscode.Uri.file(item.file))}${suffix}")`;
  });
}

async function themeStyleContent(themeRegistry, webview, t) {
  const entries = await Promise.all(themeRegistry.themes.flatMap((theme) => (
    theme.styles.map(async (file) => {
      const pathname = `/themes/${theme.id}/${file}`;
      const item = themeRegistry.resources.get(pathname);
      if (!item) throw new Error(t("vscode.themeStyleMissing", { name: pathname }));
      const css = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(item.file))).toString("utf8");
      return [pathname, rewriteThemeCssUrls(css, pathname, themeRegistry, webview, t)];
    })
  )));
  return new Map(entries);
}

async function rewriteRuntimeAssetReferences(html, webview, runtimeUri, clientAssets, visualizationFrame, t) {
  const references = clientAssets.localAssetReferences(html);
  const entries = await Promise.all(references.map(async (reference) => {
    const uri = runtimeAssetUri(runtimeUri, reference, clientAssets);
    await existingFile(uri, reference, t);
    return [reference, uri];
  }));
  for (const [reference, uri] of entries) {
    html = clientAssets.replaceLocalAssetReference(html, reference,
      reference === "/visualization-frame.html" ? visualizationFrame : resource(webview, uri));
  }
  return { html, uris: entries.map(([, uri]) => uri) };
}

async function sharedWebviewHtml(webview, locations) {
  const { runtimeUri } = locations;
  const { text: t, language } = forLocale(locations.interfaceLanguage ?? "ru");
  const { clientAssets, index, bootstrap, themeRegistry, renderThemeHtml } = await resolveSharedAssets(locations, t);
  const nonce = randomBytes(16).toString("base64");
  let html = Buffer.from(await vscode.workspace.fs.readFile(index)).toString("utf8")
    .replace('<html lang="ru"', '<html lang="' + language + '"');
  // VS Code resource URIs load scripts and styles, but nested document navigation uses the local server.
  const visualizationFrame = locations.localWebAddress
    ? new URL("/visualization-frame.html", locations.localWebAddress).href
    : "";
  if (!visualizationFrame) {
    html = html.replace(/<link rel="agent-hub-visualization-frame" href="\/visualization-frame\.html">/u, "");
  }
  const themeResourceUrls = new Map([...themeRegistry.resources].map(([pathname, item]) => (
    [pathname, resource(webview, vscode.Uri.file(item.file))]
  )));
  const themeStyles = await themeStyleContent(themeRegistry, webview, t);
  html = renderThemeHtml(html, themeRegistry, {
    nonce,
    resourceUrl: (pathname) => themeResourceUrls.get(pathname) ?? pathname,
    styleContent: (pathname) => themeStyles.get(pathname),
  });
  html = html
    .replace(/<script\b[^>]*\bsrc="https:\/\/telegram\.org\/[^"]+"[^>]*><\/script>\s*/iu, "")
    .replace(/<script\b[^>]*\bsrc="\/browser-device-auth\.js"[^>]*><\/script>\s*/iu, "");
  const firstRuntimeScript = /<script\b(?=[^>]*\bsrc="\/[^"]+")[^>]*><\/script>/iu;
  if (!firstRuntimeScript.test(html)) throw new Error(t("vscode.entryMissing"));
  html = html.replace(
    firstRuntimeScript,
    `<script src="${resource(webview, bootstrap)}" defer></script>$&`,
  );
  const rewritten = await rewriteRuntimeAssetReferences(html, webview, runtimeUri, clientAssets, visualizationFrame, t);
  html = rewritten.html;
  const csp = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data: blob: https:`,
    `media-src ${webview.cspSource}`,
    `style-src ${webview.cspSource} 'nonce-${nonce}'`,
    `script-src ${webview.cspSource} 'nonce-${nonce}'`,
    "connect-src http://127.0.0.1:* http://localhost:*",
    "frame-src " + (visualizationFrame ? visualizationFrame + " blob:" : "blob:"),
    "font-src 'none'",
  ].join("; ");
  html = html.replace(
    /<meta charset="utf-8">/iu,
    `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">`,
  );
  return {
    html,
    roots: [
      index,
      bootstrap,
      ...rewritten.uris,
      ...[...themeRegistry.resources.values()].map((item) => vscode.Uri.file(item.file)),
    ],
    themeIds: themeRegistry.themes.map((theme) => theme.id),
  };
}

module.exports = { serveVisualizationFrame, sharedWebviewHtml };
