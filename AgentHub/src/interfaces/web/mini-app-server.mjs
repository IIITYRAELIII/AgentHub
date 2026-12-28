import { createReadStream, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { createHttpReadTiming } from "./http-read-timing.mjs";
import { observeAuthorizedUpload, UPLOAD_TRACE_HEADERS } from "./upload-transport-trace.mjs";
import { createRequire } from "node:module";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { constants as zlibConstants, gzip } from "node:zlib";
import { agentHubRuntimeHealth } from "../../application/runtime-health.mjs";
import { clientCommandAckTraceSpan } from "../../application/client-command-trace.mjs";
import { clientPerformanceTraceSpans } from "../../application/client-performance-trace.mjs";
import { WorkspaceFileTransferTickets } from "../../application/workspace-file-transfer-tickets.mjs";
import { FileTransferRoutes } from "./file-transfer-routes.mjs";

import {
  attachmentContentType,
  attachmentMetadataFromId,
  createAttachmentStorageName,
  MAX_ATTACHMENT_BYTES,
} from "../../domain/attachment-files.mjs";
import {
  extractRateLimitsHtml,
  journalPayloadEtag,
  publicJournalPayload,
  publicStatisticsJournalPayload,
} from "./mini-app-journal-data.mjs";
import { JournalDatabase } from "../../infrastructure/persistence/journal-database.mjs";
import { validLocalWebviewSession } from "./local-webview-session.mjs";
import { hasHubOwnerAccess } from "../desktop/desktop-control-router.mjs";
import { acquireAttachmentUploadService } from "../../infrastructure/filesystem/attachment-upload-service.mjs";
import { ATTACHMENT_SINGLE_REQUEST_MAX_BYTES, attachmentUploadLimits } from "../../domain/attachment-upload-policy.mjs";
import { LOCAL_SESSION_COOKIE, LOCAL_WINDOW_ORIGIN, localBrowserEntryProof, localWindowFrameUrl } from "../../infrastructure/network/loopback-web-access.mjs";
import { decodePreviewText, PLAIN_TEXT_PREVIEW_BYTES } from "../../../assets/web-app/attachments/plain-text.mjs";
import { interfaceLocalization } from "../../../assets/web-app/interface-language/index.mjs";

export { extractWorkLogHtml } from "./mini-app-journal-data.mjs";

function projectOwnerAccess(snapshot, authorization) {
  if (authorization.source === "trusted-device" && snapshot && typeof snapshot === "object") {
    return { ...snapshot, ownerAccess: hasHubOwnerAccess(authorization) };
  }
  return snapshot;
}

const require = createRequire(import.meta.url);
const { loadThemeRegistry, renderThemeHtml } = require("../../../theme-registry.cjs");
const { localAssetFile, localAssetReferences } = require("../../../client-assets.cjs");

const AGENT_HUB_ROOT = path.resolve(import.meta.dirname, "../../..");

const STATIC_CONTENT_TYPES = new Map([
  [".avif", "image/avif"],
  [".css", "text/css; charset=utf-8"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml; charset=utf-8"],
  [".ttf", "font/ttf"],
  [".webp", "image/webp"],
  [".wav", "audio/wav"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);
const WORKSPACE_DOCUMENT_EXTENSIONS = new Set([
  ".docx", ".pdf", ".md", ".markdown", ".html", ".htm", ".txt", ".log", ".csv", ".tsv", ".json", ".xml", ".js", ".mjs",
]);
const WORKSPACE_IMAGE_TYPES = new Map([
  [".apng", "image/png"],
  [".cur", "image/x-icon"],
  [".dib", "image/bmp"],
  [".jfif", "image/jpeg"],
  [".jpe", "image/jpeg"],
]);

function staticAssetManifest(assetsDirectory) {
  const root = path.resolve(assetsDirectory);
  const indexSource = readFileSync(path.join(root, "index.html"), "utf8");
  const assets = new Map([
    ["/", {
      binary: false,
      contentType: "text/html; charset=utf-8",
      file: "index.html",
      immutable: false,
    }],
  ]);
  for (const reference of localAssetReferences(indexSource)) {
    const { pathname, relative, target } = localAssetFile(root, reference);
    if (pathname === "/work-log.css") continue;
    if (!statSync(target).isFile()) throw new Error(`Не найден ресурс Agent Hub: ${pathname}`);
    const contentType = STATIC_CONTENT_TYPES.get(path.extname(pathname).toLowerCase());
    if (!contentType) throw new Error(`Неизвестный тип ресурса Agent Hub: ${pathname}`);
    const binary = !contentType.startsWith("text/") && contentType !== "image/svg+xml; charset=utf-8";
    assets.set(pathname, {
      binary,
      contentType,
      file: relative,
      immutable: binary,
    });
  }
  return assets;
}

function staticAssetBundle({ id = "", assetsDirectory, workLogCssFile }) {
  const resolvedAssetsDirectory = path.resolve(assetsDirectory);
  const resolvedWorkLogCssFile = path.resolve(workLogCssFile);
  return {
    id: String(id || `${resolvedAssetsDirectory}\0${resolvedWorkLogCssFile}`),
    assetsDirectory: resolvedAssetsDirectory,
    staticAssets: staticAssetManifest(resolvedAssetsDirectory),
    themeRegistry: loadThemeRegistry(resolvedAssetsDirectory),
    workLogCssFile: resolvedWorkLogCssFile,
  };
}
const MAX_CONTROL_REQUEST_BYTES = 512 * 1024;
const MAX_MOBILE_UPDATE_BYTES = 100 * 1024 * 1024;
const MAX_WORKSPACE_FILE_BYTES = 512 * 1024 * 1024;
const CONTROL_COMMAND_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/;
const TRACED_CONTROL_ACTIONS = new Set([
  "snapshot",
  "rate-limit-history",
  "usage-history",
  "runtime-health",
  "send-message",
  "open-turn",
  "workspace-message-open",
  "board-task-read",
  "board-task-move",
  "open-task",
  "select-task",
  "cancel-run",
  "deferred-input",
  "move-stream",
  "rename-stream",
  "rename-workspace",
  "opencode-credentials",
  "opencode-install",
  "save-provider-model-default",
  "provider-model-default-outcome",
]);
const SELECTION_CONTROL_ACTIONS = new Set(["select-task", "open-task", "open-turn", "workspace-message-open"]);
const MOBILE_UPDATE_FILE = "AgentHub-Mobile.apk";
const MOBILE_UPDATE_MANIFEST = "update.json";
const FILE_BRIDGE_INSTALLER = path.join(AGENT_HUB_ROOT, "assets", "file-bridge", "install.ps1");

function attachmentHeaderName(request) {
  const value = String(request.headers["x-agent-hub-file-name"] ?? "").trim();
  if (!value) return "attachment.bin";
  try {
    return decodeURIComponent(value);
  } catch {
    return "attachment.bin";
  }
}

function downloadDisposition(name) {
  return `attachment; filename*=UTF-8''${encodeURIComponent(String(name ?? "attachment"))}`;
}

function workspaceFilePath(value) {
  const source = String(value ?? "").trim();
  if (!source || source.length > 4_096 || source.includes("\0")) {
    throw new Error("Некорректный путь файла Workspace");
  }
  return path.resolve(source.replace(/:[1-9]\d*(?:[:-][1-9]\d*)?$/u, ""));
}

export function workspaceFileRevealAccessError({
  authorizationSource = "",
  hasRevealWorkspaceFile = false,
} = {}) {
  if (!["local-mini-app", "trusted-device"].includes(String(authorizationSource))) {
    return {
      status: 403,
      code: "workspace-file-reveal-forbidden",
      error: "Показ файлов доступен только локальному Agent Hub или доверенному устройству.",
    };
  }
  if (!hasRevealWorkspaceFile) {
    return {
      status: 503,
      code: "workspace-file-reveal-unavailable",
      error: "Показ файлов на стороне runtime недоступен.",
    };
  }
  return null;
}

async function resolveWorkspaceFile(value) {
  const target = await realpath(workspaceFilePath(value));
  const info = await stat(target);
  if (!info.isFile() || info.size < 1 || info.size > MAX_WORKSPACE_FILE_BYTES) {
    throw new Error("Файл отсутствует, пуст или превышает 512 МБ");
  }
  const name = path.basename(target);
  return {
    bytes: info.size,
    name,
    target,
    type: attachmentContentType(name),
  };
}

async function readJsonBody(request, maxBytes = MAX_CONTROL_REQUEST_BYTES, timing = null) {
  const started = timing ? performance.now() : null;
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("Запрос слишком большой");
    chunks.push(chunk);
  }
  const parseStarted = timing ? performance.now() : null;
  if (timing) {
    timing.requestBytes = size;
    timing.bodyReadMs = parseStarted - started;
    timing.bodyParseMs = 0;
  }
  if (!chunks.length) return {};
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (timing) timing.bodyParseMs = performance.now() - parseStarted;
  } catch (error) {
    error.diagnosticExpected = true;
    throw error;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Ожидался JSON-объект");
  }
  return value;
}

async function readBinaryBody(request, maxBytes = MAX_ATTACHMENT_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error(`Размер запроса превышает ${maxBytes} байт`), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!size) throw new Error("Пустое изображение");
  return Buffer.concat(chunks);
}
const HEARTBEAT_INTERVAL_MS = 20_000;
const CHANGE_DEBOUNCE_MS = 75;
const PUBLIC_AUTH_WINDOW_MS = 60_000;
const PUBLIC_AUTH_ATTEMPT_LIMIT = 30;
const PUBLIC_AUTH_BUCKET_CAPACITY = 2_000;
const TELEGRAM_AUTH_MAX_AGE_SECONDS = 86_400;
const LOCAL_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const LOCAL_STARTUP_COOKIE = "agent_hub_startup";
const LOCAL_COOKIE_ATTRIBUTES = "Path=/; HttpOnly; SameSite=Strict";
const DEVICE_SESSION_COOKIE = "agent_hub_device";
const DEVICE_SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const VSCODE_WEBVIEW_ORIGIN = /^(?:vscode-webview:\/\/[a-z0-9-]+|https:\/\/[a-z0-9-]+\.vscode-cdn\.net)$/iu;
const JSON_GZIP_MIN_BYTES = 16 * 1_024;
const COLD_HISTORY_IDENTITY_MAX_BYTES = 128 * 1_024;
const INTERACTIVE_JSON_GZIP_WAIT_MS = 250;
const INTERACTIVE_JSON_GZIP_OPTIONS = { level: zlibConstants.Z_BEST_SPEED };

function safeEqualText(left, right) {
  const leftBytes = Buffer.from(String(left ?? ""), "utf8");
  const rightBytes = Buffer.from(String(right ?? ""), "utf8");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function validUsageSyncService(service) {
  return Boolean(service && (
    typeof service.sync === "function"
    || typeof service.createEnrollmentCode === "function"
    || typeof service.enroll === "function"
    || typeof service.setDeviceLabel === "function"
  ));
}

function cookieValue(request, name) {
  for (const part of String(request.headers.cookie ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return "";
}

function localSessionValue(secret, now = Date.now()) {
  const issuedAt = Math.floor(now / 1_000);
  const nonce = randomBytes(18).toString("base64url");
  const payload = `${issuedAt}.${nonce}`;
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function validLocalSession(value, secret, now = Date.now()) {
  const match = /^(\d{10,12})\.([A-Za-z0-9_-]{24})\.([A-Za-z0-9_-]{43})$/u.exec(String(value ?? ""));
  if (!match) return false;
  const issuedAt = Number(match[1]);
  const ageSeconds = Math.floor(now / 1_000) - issuedAt;
  if (!Number.isSafeInteger(issuedAt) || ageSeconds < -30 || ageSeconds > LOCAL_SESSION_MAX_AGE_SECONDS) {
    return false;
  }
  const payload = `${match[1]}.${match[2]}`;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  return safeEqualText(match[3], expected);
}

export function validateTelegramInitData(initData, {
  botToken,
  allowedUserIds,
  maxAgeSeconds = TELEGRAM_AUTH_MAX_AGE_SECONDS,
  now = Date.now(),
} = {}) {
  const params = new URLSearchParams(String(initData ?? ""));
  const receivedHash = params.get("hash") ?? "";
  if (!/^[a-f0-9]{64}$/iu.test(receivedHash)) throw new Error("invalid hash");
  params.delete("hash");
  const dataCheckString = [...params.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(String(botToken ?? "")).digest();
  const expectedHash = createHmac("sha256", secret).update(dataCheckString).digest();
  const suppliedHash = Buffer.from(receivedHash, "hex");
  if (suppliedHash.length !== expectedHash.length || !timingSafeEqual(suppliedHash, expectedHash)) {
    throw new Error("signature mismatch");
  }
  const authDate = Number(params.get("auth_date"));
  const ageSeconds = Math.floor(now / 1_000) - authDate;
  if (!Number.isSafeInteger(authDate) || ageSeconds < -30 || ageSeconds > maxAgeSeconds) {
    throw new Error("expired auth date");
  }
  let user;
  try {
    user = JSON.parse(params.get("user") ?? "");
  } catch {
    throw new Error("invalid user");
  }
  const userId = Number(user?.id);
  if (!Number.isSafeInteger(userId) || !allowedUserIds?.has(userId)) {
    throw new Error("user is not allowed");
  }
  return { ...user, id: userId };
}

function forwardedProtocol(request) {
  const value = String(request.headers["x-forwarded-proto"] ?? "").split(",", 1)[0].trim().toLowerCase();
  return ["http", "https"].includes(value) ? value : "";
}

/**
 * The origin this Hub answered on, derived from the request the proxy actually
 * routed here. Device challenges are bound to it, so a signature made for
 * another endpoint cannot be replayed against this one.
 */
function requestOrigin(request) {
  const host = String(request.headers.host ?? "").trim();
  if (!host) return "";
  const protocol = forwardedProtocol(request)
    || (request.headers["cf-connecting-ip"] || request.headers["x-forwarded-for"] ? "https" : "http");
  try {
    return new URL(`${protocol}://${host}`).origin;
  } catch {
    return "";
  }
}

function deviceSessionCookie(token, expiresAt, { secure = false } = {}) {
  const maxAgeSeconds = Math.max(1, Math.floor((Number(expiresAt) - Date.now()) / 1_000));
  return `${DEVICE_SESSION_COOKIE}=${token}; Max-Age=${maxAgeSeconds}; Path=/; HttpOnly; SameSite=Strict`
    + `${secure ? "; Secure" : ""}`;
}

const TELEGRAM_RUNTIME_SCRIPTS = [
  /\s*<script src="https:\/\/telegram\.org\/[^"]*"><\/script>/gu,
  /\s*<script src="\/telegram-runtime-bootstrap(?:\.[a-f0-9]{12})?\.js(?:\?[^"]*)?"><\/script>/gu,
];

export function withoutTelegramRuntime(html) {
  return TELEGRAM_RUNTIME_SCRIPTS.reduce((body, pattern) => body.replace(pattern, ""), String(html));
}

function loopbackAddress(value) {
  const address = String(value ?? "").trim().toLowerCase();
  return address === "127.0.0.1"
    || address === "::1"
    || address === "::ffff:127.0.0.1";
}

export function loopbackRequest(request) {
  return loopbackAddress(request?.socket?.remoteAddress)
    && !request?.headers?.["cf-connecting-ip"]
    && !request?.headers?.["x-forwarded-for"];
}

export function miniAppMenuButtonRequests({
  url,
  text = "Журнал",
  chatIds = [],
} = {}) {
  const menuButton = {
    type: "web_app",
    text: String(text),
    web_app: { url: String(url) },
  };
  return [
    { menu_button: menuButton },
    ...[...chatIds].map((chatId) => ({
      chat_id: chatId,
      menu_button: menuButton,
    })),
  ];
}

function responseHeaders(contentType, {
  crossOrigin = false,
  immutable = false,
  telegramRuntime = true,
  styleNonce = "",
  externalImages = false,
  localWindow = false,
} = {}) {
  return {
    "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-store",
    "Content-Security-Policy": [
      "default-src 'self'",
      "base-uri 'none'",
      "connect-src 'self'",
      "form-action 'none'",
      `frame-src 'self' blob:${localWindow ? " " + LOCAL_WINDOW_ORIGIN : ""}`,
      "frame-ancestors 'none'",
      `img-src 'self' data: blob:${externalImages ? " http: https:" : ""}`,
      "object-src 'none'",
      `script-src 'self'${telegramRuntime ? " https://telegram.org" : ""}`,
      `style-src 'self'${styleNonce ? ` 'nonce-${styleNonce}'` : ""}`,
    ].join("; "),
    "Content-Type": contentType,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    ...(crossOrigin ? {
      "Access-Control-Allow-Origin": "*",
      "Cross-Origin-Resource-Policy": "cross-origin",
    } : {}),
  };
}

function send(response, statusCode, contentType, body, method = "GET", options = {}) {
  const { headers = {}, ...headerOptions } = options;
  response.writeHead(statusCode, {
    ...responseHeaders(contentType, headerOptions),
    ...headers,
  });
  response.end(method === "HEAD" ? "" : body);
}

function acceptedEncodingQuality(value, encoding, defaultQuality = 0) {
  const qualities = new Map();
  for (const entry of String(value ?? "").toLowerCase().split(",")) {
    const [name, ...parameters] = entry.trim().split(";").map((item) => item.trim());
    if (!name) continue;
    const qualityParameter = parameters.find((item) => item.startsWith("q="));
    const quality = qualityParameter ? Number(qualityParameter.slice(2)) : 1;
    qualities.set(name, Number.isFinite(quality) ? quality : 0);
  }
  return qualities.get(encoding) ?? qualities.get("*") ?? defaultQuality;
}

function varyHeader(...values) {
  return [...new Set(values
    .flatMap((value) => String(value ?? "").split(","))
    .map((value) => value.trim())
    .filter(Boolean))]
    .join(", ");
}

export function createJsonResponder({ compress = gzip, maxConcurrentCompressions = 2 } = {}) {
  let activeCompressions = 0;
  return function json(response, statusCode, value, method = "GET", options = {}) {
    const { acceptEncoding = "", headers = {}, timing = null, coldHistory = false,
      interactive = false, loopback = false, ...sendOptions } = options;
    const encode = () => Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
    const body = timing ? timing.sync("http-json-encode", encode) : encode();
    const negotiateIdentity = coldHistory || interactive;
    const identityAllowed = !negotiateIdentity || acceptedEncodingQuality(acceptEncoding, "identity", 1) > 0;
    const wantsGzip = acceptedEncodingQuality(acceptEncoding, "gzip") > 0
      && (body.length >= JSON_GZIP_MIN_BYTES || !identityAllowed);
    const deliver = (responseBody, compressed, status = statusCode) => {
      if (response.destroyed || response.writableEnded) return;
      timing?.responseBody?.({
        jsonBytes: body.length,
        responseBytes: responseBody.length,
        compression: compressed ? "gzip" : "identity",
        socketPendingBytes: response.socket?.writableLength ?? 0,
      });
      send(response, status, "application/json; charset=utf-8", responseBody, method, {
        ...sendOptions,
        headers: {
          ...headers,
          "Content-Length": String(responseBody.length),
          ...(wantsGzip || negotiateIdentity ? {
            Vary: varyHeader(response.getHeader("Vary"), headers.Vary, "Accept-Encoding"),
          } : {}),
          ...(compressed ? {
            "Content-Encoding": "gzip",
          } : {}),
        },
      });
    };
    const sendDirectly = identityAllowed
      && ((negotiateIdentity && loopback) || (coldHistory && body.length <= COLD_HISTORY_IDENTITY_MAX_BYTES));
    const compressionAtCapacity = activeCompressions >= maxConcurrentCompressions;
    if (!identityAllowed && (!wantsGzip || compressionAtCapacity)) {
      // No accepted body is available. Do not send identity or grow the gzip queue.
      deliver(Buffer.alloc(0), false, wantsGzip ? 503 : 406);
      return;
    }
    if (!wantsGzip || sendDirectly || compressionAtCapacity) {
      // HTTP permits an uncompressed representation even when gzip is accepted.
      // Do not queue more whole snapshot buffers behind the compression workers.
      deliver(body, false);
      return;
    }
    activeCompressions += 1;
    const compressionFinished = timing?.start("http-json-compress");
    const deliverAsync = (...args) => {
      try {
        deliver(...args);
      } catch {
        // A disconnected socket must not take down the Hub process.
        response.destroy();
      }
    };
    // Prefer gzip remotely, but release the serialized interactive response
    // if shared native work delays the callback.
    // The native job owns its slot until it actually settles.
    const fallback = interactive && identityAllowed
      ? setTimeout(() => deliverAsync(body, false), INTERACTIVE_JSON_GZIP_WAIT_MS).unref()
      : null;
    let settled = false;
    const finish = (error, compressedBody) => {
      if (settled) return;
      settled = true;
      if (fallback) clearTimeout(fallback);
      activeCompressions -= 1;
      compressionFinished?.(error ? "failed" : "succeeded");
      if (error && !identityAllowed) deliverAsync(Buffer.alloc(0), false, 503);
      else deliverAsync(error ? body : compressedBody, !error);
    };
    try {
      compress(body, interactive ? INTERACTIVE_JSON_GZIP_OPTIONS : undefined, finish);
    } catch (error) {
      finish(error);
    }
  };
}

const json = createJsonResponder();

function writeFileResponseHeaders(response, bytes, contentType, headers, timing) {
  timing?.responseBody({ responseBytes: bytes });
  response.writeHead(200, {
    ...responseHeaders(contentType),
    "Content-Length": String(bytes),
    ...headers,
  });
}

async function sendBoundedFile(
  response,
  target,
  bytes,
  contentType,
  method = "GET",
  headers = {},
  timing = null,
) {
  writeFileResponseHeaders(response, bytes, contentType, headers, timing);
  if (method === "HEAD") {
    response.end();
    return;
  }
  await pipeline(createReadStream(target, { start: 0, end: bytes - 1 }), response);
}

async function readWorkspaceTextPreview(file) {
  const chunks = [];
  for await (const chunk of createReadStream(file.target, { start: 0, end: file.bytes - 1 })) {
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  return body.length === file.bytes && decodePreviewText(body) !== null ? body : null;
}

/**
 * Fixed-capacity, expiry-aware LRU limiter for public device-authentication
 * endpoints. A Map's insertion order is the LRU order, so every operation is
 * O(1): expired entries are removed only when they are touched and capacity is
 * enforced by evicting one oldest entry. This deliberately avoids sweeping all
 * distinct client IPs for every unauthenticated request.
 */
export class PublicAuthAttemptLimiter {
  #buckets = new Map();
  #capacity;
  #limit;
  #windowMs;

  constructor({
    capacity = PUBLIC_AUTH_BUCKET_CAPACITY,
    limit = PUBLIC_AUTH_ATTEMPT_LIMIT,
    windowMs = PUBLIC_AUTH_WINDOW_MS,
  } = {}) {
    this.#capacity = Math.max(1, Math.floor(Number(capacity) || PUBLIC_AUTH_BUCKET_CAPACITY));
    this.#limit = Math.max(1, Math.floor(Number(limit) || PUBLIC_AUTH_ATTEMPT_LIMIT));
    this.#windowMs = Math.max(1, Math.floor(Number(windowMs) || PUBLIC_AUTH_WINDOW_MS));
  }

  get size() {
    return this.#buckets.size;
  }

  consume(key, now = Date.now()) {
    const normalizedKey = String(key ?? "unknown").slice(0, 128);
    const observedAt = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    let bucket = this.#buckets.get(normalizedKey);
    if (bucket && observedAt - bucket.startedAt >= this.#windowMs) {
      this.#buckets.delete(normalizedKey);
      bucket = null;
    }
    if (!bucket) {
      if (this.#buckets.size >= this.#capacity) {
        const oldest = this.#buckets.keys().next().value;
        if (oldest != null) this.#buckets.delete(oldest);
      }
      bucket = { startedAt: observedAt, count: 0 };
    } else {
      // A successful lookup also counts as use for the LRU policy.
      this.#buckets.delete(normalizedKey);
    }
    bucket.count += 1;
    this.#buckets.set(normalizedKey, bucket);
    const allowed = bucket.count <= this.#limit;
    return {
      allowed,
      retryAfter: allowed ? 0 : Math.max(1, Math.ceil((bucket.startedAt + this.#windowMs - observedAt) / 1_000)),
    };
  }
}

export class MiniAppServer {
  #startupOnly;
  #interfaceLanguageSetting;
  #runtimeConfigured;
  #activeHandlers = new Set();
  #allowedUserIds;
  #ownerUserId;
  #assetBundle;
  #assetBundleProvider;
  #assetBundleRefreshAfter = 0;
  #assetBundleRefreshMs;
  #assetBundleWarning = "";
  #attachmentDirectory;
  #attachmentUploads = null;
  #releaseAttachmentUploads = null;
  #attachmentUploadLimits;
  #attachmentThumbnails;
  #botToken;
  #clients = new Set();
  #controlHandler;
  #copyWorkspaceFile;
  #revealWorkspaceFile;
  #reportUnexpectedError;
  #recordCommandTrace;
  #onControlResultDelivered;
  #deviceStore;
  #changeTimer = null;
  #heartbeatTimer = null;
  #host;
  #health;
  #localEntryInstance = randomUUID();
  #fileTransferRoutes;
  #handlerCloseTimeoutMs;
  #journalCache = null;
  #journalDatabase;
  #journalProjectionService;
  #usageSyncRemoteConfigStore;
  #usageSyncService;
  #ownsJournalDatabase;
  #unsubscribeJournal = null;
  #localAccessSecret;
  #localAccessSecretFile;
  #openLocalWindow;
  #mobileUpdateDirectory;
  #port;
  #publicAuthAttempts = new PublicAuthAttemptLimiter();
  #requireTelegramAuth;
  #telegramRuntime;
  #server = null;
  #closePromise = null;
  #workspaceFileTransferTickets;

  constructor(options = {}) {
    this.#openLocalWindow = typeof options.openLocalWindow === "function" ? options.openLocalWindow : null;
    this.#configure(options);
    this.#startupOnly = options.startupOnly === true;
    this.#runtimeConfigured = !this.#startupOnly;
  }

  #configure({
    host = "127.0.0.1",
    port = 8787,
    botToken = "",
    allowedUserIds = new Set(),
    ownerUserId,
    requireTelegramAuth = false,
    telegramRuntime = true,
    localAccessSecret = "",
    localAccessSecretFile = null,
    controlHandler = null,
    copyWorkspaceFile = null,
    revealWorkspaceFile = null,
    reportUnexpectedError = null,
    recordCommandTrace = null,
    onControlResultDelivered = null,
    deviceStore = null,
    assetsDirectory = path.join(AGENT_HUB_ROOT, "assets", "web-app"),
    assetBundleProvider = null,
    assetBundleRefreshMs = 1_000,
    attachmentDirectory = null,
    attachmentUploadPolicy = attachmentUploadLimits(),
    attachmentThumbnails = null,
    mobileUpdateDirectory = path.join(AGENT_HUB_ROOT, "assets", "mobile"),
    workLogCssFile = path.join(AGENT_HUB_ROOT, "work-log.css"),
    journalDatabase = null,
    journalDatabaseFile = null,
    journalProjectionService = null,
    usageSyncRemoteConfigStore = null,
    usageSyncService = null,
    workspaceFileTransferTickets = null,
    fileTransferService = null,
    fileTransferPolicy = null,
    health = agentHubRuntimeHealth,
    handlerCloseTimeoutMs = 1_000,
    startupOnly = false,
    interfaceLanguageSetting = this.#interfaceLanguageSetting,
  } = {}) {
    this.#interfaceLanguageSetting = interfaceLanguageSetting;
    this.#host = String(host);
    this.#health = health && typeof health.snapshot === "function" ? health : agentHubRuntimeHealth;
    this.#handlerCloseTimeoutMs = Math.max(0, Number(handlerCloseTimeoutMs) || 0);
    this.#port = Number(port);
    this.#botToken = String(botToken);
    this.#allowedUserIds = new Set(allowedUserIds);
    this.#ownerUserId = String(ownerUserId ?? this.#allowedUserIds.values().next().value ?? "");
    this.#requireTelegramAuth = requireTelegramAuth === true;
    this.#telegramRuntime = telegramRuntime !== false;
    this.#localAccessSecret = String(localAccessSecret);
    this.#localAccessSecretFile = localAccessSecretFile ? path.resolve(localAccessSecretFile) : null;
    this.#controlHandler = typeof controlHandler === "function" ? controlHandler : null;
    this.#copyWorkspaceFile = typeof copyWorkspaceFile === "function" ? copyWorkspaceFile : null;
    this.#revealWorkspaceFile = typeof revealWorkspaceFile === "function" ? revealWorkspaceFile : null;
    this.#reportUnexpectedError = typeof reportUnexpectedError === "function" ? reportUnexpectedError : null;
    this.#recordCommandTrace = typeof recordCommandTrace === "function" ? recordCommandTrace : null;
    this.#onControlResultDelivered = typeof onControlResultDelivered === "function"
      ? onControlResultDelivered
      : null;
    this.#deviceStore = deviceStore;
    this.#fileTransferRoutes = new FileTransferRoutes({
      assetsDirectory,
      assetBundleProvider: () => this.#activeAssetBundle(),
      policy: fileTransferPolicy,
      service: fileTransferService,
    });
    this.#assetBundle = staticAssetBundle({ assetsDirectory, workLogCssFile });
    this.#assetBundleProvider = typeof assetBundleProvider === "function" ? assetBundleProvider : null;
    this.#assetBundleRefreshMs = Math.max(0, Number(assetBundleRefreshMs) || 0);
    this.#attachmentDirectory = attachmentDirectory ? path.resolve(attachmentDirectory) : null;
    this.#attachmentUploadLimits = attachmentUploadPolicy;
    this.#attachmentThumbnails = attachmentThumbnails && typeof attachmentThumbnails.create === "function"
      ? attachmentThumbnails
      : null;
    this.#mobileUpdateDirectory = mobileUpdateDirectory
      ? path.resolve(mobileUpdateDirectory)
      : null;
    this.#workspaceFileTransferTickets = workspaceFileTransferTickets
      ?? new WorkspaceFileTransferTickets();
    if (!startupOnly && !journalDatabase && !journalDatabaseFile) {
      throw new Error("Mini App journalDatabase or journalDatabaseFile is required");
    }
    this.#journalDatabase = startupOnly ? null : journalDatabase ?? new JournalDatabase(journalDatabaseFile);
    this.#journalProjectionService = journalProjectionService
      && typeof journalProjectionService.ensureAccountUsageProjectionCurrent === "function"
      ? journalProjectionService
      : null;
    this.#usageSyncRemoteConfigStore = usageSyncRemoteConfigStore;
    this.#usageSyncService = validUsageSyncService(usageSyncService) ? usageSyncService : null;
    this.#ownsJournalDatabase = !startupOnly && !journalDatabase;
  }

  configureRuntime(options) {
    if (this.#runtimeConfigured) throw new Error("Mini App runtime is already configured");
    if ((options.host != null && String(options.host) !== this.#host)
      || (options.port != null && Number(options.port) !== this.#port)) {
      throw new Error("Mini App startup listener identity changed");
    }
    this.#configure({ ...options, host: this.#host, port: this.#port, startupOnly: false });
    this.#runtimeConfigured = true;
    // The existing ordinary start call activates business routes after all
    // application ports are bound. Configuring storage alone grants no intake.
  }

  setUsageSyncService(service = null) {
    this.#usageSyncService = validUsageSyncService(service) ? service : null;
  }

  async #activeAssetBundle() {
    if (!this.#assetBundleProvider) return this.#assetBundle;
    const now = Date.now();
    if (now < this.#assetBundleRefreshAfter) return this.#assetBundle;
    this.#assetBundleRefreshAfter = now + this.#assetBundleRefreshMs;
    try {
      const candidate = await this.#assetBundleProvider();
      const id = String(candidate?.id ?? "").trim();
      if (id && id === this.#assetBundle.id) return this.#assetBundle;
      const next = staticAssetBundle(candidate ?? {});
      this.#assetBundle = next;
      this.#assetBundleWarning = "";
    } catch (error) {
      const warning = `Cannot switch Mini App assets: ${error.message}`;
      if (warning !== this.#assetBundleWarning) console.warn(warning);
      this.#assetBundleWarning = warning;
    }
    return this.#assetBundle;
  }

  async #journal() {
    this.#journalCache ??= await this.#journalDatabase.payload();
    if (!this.#journalCache) throw new Error("Журнал ещё не создан");
    return this.#journalCache;
  }

  async #ensureJournalProjectionCurrent() {
    const projection = await this.#journalProjectionService
      ?.ensureAccountUsageProjectionCurrent();
    if (projection?.projected) this.#journalCache = null;
  }

  async #journalMetadata() {
    await this.#ensureJournalProjectionCurrent();
    const metadata = typeof this.#journalDatabase.metadata === "function"
      ? await this.#journalDatabase.metadata()
      : null;
    if (metadata) return metadata;
    const journal = await this.#journal();
    return {
      updatedAt: journal.updatedAt,
      version: journal.version,
      revision: journal.revision,
    };
  }

  async #usageSyncStatus() {
    if (!this.#usageSyncRemoteConfigStore || typeof this.#usageSyncRemoteConfigStore.load !== "function") {
      return null;
    }
    try {
      return await this.#usageSyncRemoteConfigStore.load();
    } catch (error) {
      this.#reportUnexpectedError?.(error, {
        surface: "mini-app",
        component: "usage-sync",
        action: "status",
      });
      return null;
    }
  }

  async #manualUsageSync() {
    if (!this.#usageSyncService) throw new Error("Синхронизация расхода недоступна");
    const result = await this.#usageSyncService.sync();
    this.#journalCache = null;
    return result;
  }

  async #createUsageSyncInvite() {
    if (!this.#usageSyncService?.createEnrollmentCode) {
      throw new Error("Создание кода Sync недоступно");
    }
    return this.#usageSyncService.createEnrollmentCode({ ttlSeconds: 10_800 });
  }

  async #enrollUsageSync(request) {
    if (!this.#usageSyncService?.enroll) throw new Error("Подключение Sync недоступно");
    const body = await readJsonBody(request, 16 * 1024);
    const result = await this.#usageSyncService.enroll({
      serverUrl: body.serverUrl,
      code: body.code,
    });
    this.#journalCache = null;
    return result;
  }

  async #setUsageSyncDeviceLabel(request) {
    if (!this.#usageSyncService?.setDeviceLabel) throw new Error("Ник устройства Sync недоступен");
    const body = await readJsonBody(request, 16 * 1024);
    const result = await this.#usageSyncService.setDeviceLabel(body.deviceLabel);
    this.#journalCache = null;
    return result;
  }

  async #mobileUpdate() {
    if (!this.#mobileUpdateDirectory) throw new Error("Обновление Android отключено");
    const manifestFile = path.join(this.#mobileUpdateDirectory, MOBILE_UPDATE_MANIFEST);
    const apkFile = path.join(this.#mobileUpdateDirectory, MOBILE_UPDATE_FILE);
    const [manifestInfo, apkInfo] = await Promise.all([stat(manifestFile), stat(apkFile)]);
    if (!manifestInfo.isFile() || manifestInfo.size < 2 || manifestInfo.size > 16 * 1024) {
      throw new Error("Manifest обновления повреждён");
    }
    if (!apkInfo.isFile() || apkInfo.size < 1 || apkInfo.size > MAX_MOBILE_UPDATE_BYTES) {
      throw new Error("APK обновления отсутствует или слишком велик");
    }
    const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
    const versionCode = Number(manifest.versionCode);
    const versionName = String(manifest.versionName ?? "").trim();
    const sha256 = String(manifest.sha256 ?? "").trim().toLowerCase();
    const bytes = Number(manifest.bytes);
    if (
      !Number.isSafeInteger(versionCode) || versionCode < 1
      || !/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/u.test(versionName)
      || !/^[a-f0-9]{64}$/u.test(sha256)
      || !Number.isSafeInteger(bytes) || bytes !== apkInfo.size
    ) {
      throw new Error("Manifest обновления содержит некорректные данные");
    }
    return { versionCode, versionName, sha256, bytes, apkFile };
  }

  async #staticBody(pathname, bundle, { nonce = "" } = {}) {
    if (pathname === "/work-log.css") return readFile(bundle.workLogCssFile, "utf8");
    const themeResource = bundle.themeRegistry.resources.get(pathname);
    if (themeResource) {
      return themeResource.immutable
        ? readFile(themeResource.file)
        : readFile(themeResource.file, "utf8");
    }
    const asset = bundle.staticAssets.get(pathname);
    if (!asset) return null;
    const target = path.join(bundle.assetsDirectory, asset.file);
    const body = asset.binary
      ? await readFile(target)
      : await readFile(target, "utf8");
    if (pathname !== "/") return body;
    const locale = this.#interfaceLanguageSetting?.snapshot().language ?? "ru";
    const source = body.replace('<html lang="ru"', '<html lang="' + locale + '"');
    const html = renderThemeHtml(source, bundle.themeRegistry, { nonce });
    if (!this.#startupOnly) return html;
    const { startup } = this.#health.snapshot();
    if (!startup) return html;
    const { operations, ...identity } = startup;
    const initial = encodeURIComponent(JSON.stringify({
      ready: false, status: "starting", startup: {
        ...identity, operations: operations.map(({ error: _error, ...operation }) => operation),
      },
    }));
    return html.replace("</head>", `<meta name="agent-hub-startup" content="${initial}">\n</head>`);
  }

  #staticDescriptor(pathname, bundle) {
    const themeResource = bundle.themeRegistry.resources.get(pathname);
    if (themeResource) return themeResource;
    if (pathname === "/work-log.css") {
      return { contentType: "text/css; charset=utf-8", immutable: false };
    }
    return bundle.staticAssets.get(pathname) ?? null;
  }

  #writeEvent(response, event, data) {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  #requestNeedsTelegramAuth(request) {
    return this.#requireTelegramAuth || Boolean(
      request.headers["cf-connecting-ip"]
      || request.headers["x-forwarded-for"]
      || !loopbackRequest(request),
    );
  }

  /**
   * Telegram's runtime is third-party JavaScript, so it is served only where a
   * Telegram Mini App can actually appear: never on the loopback interface, and
   * never at all when the deployment has no Telegram component.
   */
  #telegramRuntimeAllowed(request) {
    return this.#telegramRuntime && this.#requestNeedsTelegramAuth(request);
  }

  async #refreshLocalAccessSecret() {
    if (!this.#localAccessSecretFile) return this.#localAccessSecret;
    try {
      const candidate = String(await readFile(this.#localAccessSecretFile, "utf8")).trim();
      if (/^[A-Za-z0-9_-]{43,128}$/u.test(candidate)) this.#localAccessSecret = candidate;
    } catch {
      // A transient read failure must not invalidate an already active local session.
    }
    return this.#localAccessSecret;
  }

  async #authorize(request, response) {
    const authorization = String(request.headers.authorization ?? "");
    const local = !this.#requestNeedsTelegramAuth(request);
    const webviewToken = authorization.startsWith("webview ") ? authorization.slice(8).trim() : "";
    const cookie = cookieValue(request, LOCAL_SESSION_COOKIE);
    let localAccessSecret = this.#localAccessSecret;
    // A valid protected local proof is stronger than a coexisting device session.
    // Loopback alone never promotes device authority to a local-only command.
    if (local && localAccessSecret && (webviewToken || cookie)) {
      if (!validLocalWebviewSession(webviewToken, localAccessSecret)
          && !validLocalSession(cookie, localAccessSecret)) {
        localAccessSecret = await this.#refreshLocalAccessSecret();
      }
      if (validLocalWebviewSession(webviewToken, localAccessSecret)) return { source: "local-vscode-webview" };
      if (validLocalSession(cookie, localAccessSecret)) return { source: "local-mini-app" };
    }
    // Device headers retain precedence over device cookies, including remotely.
    const cookieToken = cookieValue(request, DEVICE_SESSION_COOKIE);
    const deviceToken = authorization.startsWith("device ")
      ? authorization.slice(7).trim()
      : (!authorization && DEVICE_SESSION_TOKEN_PATTERN.test(cookieToken) ? cookieToken : "");
    if (deviceToken && this.#deviceStore) {
      try {
        const session = await this.#deviceStore.resolveSession(deviceToken);
        const userId = String(session.id);
        const deviceId = String(session.deviceId ?? "");
        return {
          source: "trusted-device",
          userId,
          deviceId,
          ...(deviceId && userId === this.#ownerUserId ? { ownerAccess: true } : {}),
        };
      } catch {
        json(response, 403, { error: "Авторизация устройства недействительна." });
        return false;
      }
    }
    if (local) {
      if (!localAccessSecret) return { source: "local-mini-app" };
      json(response, 401, { error: "Откройте локальный Agent Hub через защищённый ярлык." });
      return false;
    }
    if (!authorization.startsWith("tma ")) {
      json(response, 401, { error: "Откройте Agent Hub из Telegram или доверенного приложения." });
      return false;
    }
    try {
      const user = validateTelegramInitData(authorization.slice(4), {
        botToken: this.#botToken,
        allowedUserIds: this.#allowedUserIds,
      });
      return { source: "telegram-mini-app", userId: String(user.id) };
    } catch {
      json(response, 403, { error: "Telegram-авторизация недействительна." });
      return false;
    }
  }

  #broadcastChange() {
    const payload = { changedAt: new Date().toISOString() };
    for (const response of this.#clients) this.#writeEvent(response, "journal", payload);
  }

  #scheduleChange() {
    if (this.#changeTimer) clearTimeout(this.#changeTimer);
    this.#changeTimer = setTimeout(() => {
      this.#changeTimer = null;
      this.#broadcastChange();
    }, CHANGE_DEBOUNCE_MS);
    this.#changeTimer.unref?.();
  }

  #consumePublicAuthAttempt(request, response) {
    if (!this.#requestNeedsTelegramAuth(request)) return true;
    const now = Date.now();
    const forwarded = String(request.headers["x-forwarded-for"] ?? "")
      .split(",")
      .at(-1)
      ?.trim();
    const key = String(
      request.headers["cf-connecting-ip"] ?? forwarded ?? request.socket.remoteAddress ?? "unknown",
    ).slice(0, 128);
    const attempt = this.#publicAuthAttempts.consume(key, now);
    if (attempt.allowed) return true;
    json(response, 429, { error: "Слишком много запросов авторизации." }, request.method, {
      headers: { "Retry-After": String(attempt.retryAfter) },
    });
    return false;
  }

  async #handle(request, response, transportReceivedAtMs, transportReceivedAtMonotonicMs) {
    const method = String(request.method ?? "GET").toUpperCase();
    const url = new URL(request.url ?? "/", "http://localhost");
    const startupView = cookieValue(request, LOCAL_STARTUP_COOKIE) === "1"
      && !this.#requireTelegramAuth && loopbackRequest(request);
    if (this.#startupOnly || startupView) {
      const read = ["GET", "HEAD"].includes(method);
      const localSession = url.pathname === "/api/local-session";
      const staticRead = read && Boolean(this.#staticDescriptor(url.pathname, await this.#activeAssetBundle()));
      if (!localSession && !(read && url.pathname === "/health") && !staticRead) {
        const translator = interfaceLocalization.forLocale(this.#interfaceLanguageSetting?.snapshot().language ?? "ru");
        json(response, 503, { error: translator.text("startup.starting"), starting: true }, method);
        return;
      }
    }
    if (await this.#fileTransferRoutes.handlePublic(request, response, method, url)) return;
    const readTiming = (route, options = {}) => createHttpReadTiming({
      commandId: url.searchParams.get("clientTraceId"), route, response,
      record: this.#recordCommandTrace, receivedAtMs: transportReceivedAtMs, ...options,
    });
    const webviewCors = applyVscodeWebviewCors(
      request,
      response,
      !this.#requireTelegramAuth && Boolean(this.#localAccessSecret),
    );
    if (method === "OPTIONS" && webviewCors) {
      response.writeHead(204, {
        "Access-Control-Allow-Headers": [
          "Authorization",
          "Content-Type",
          "If-None-Match",
          "X-Agent-Hub-Attachment-Name",
          "X-Agent-Hub-File-Name",
          "X-Agent-Hub-Chunk-Sha256",
          ...UPLOAD_TRACE_HEADERS,
          "X-Agent-Hub-Transfer-CSRF",
        ].join(", "),
        "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Max-Age": "600",
      });
      response.end();
      return;
    }
    if (await this.#fileTransferRoutes.handleOwner(
      request,
      response,
      method,
      url,
      () => this.#authorize(request, response),
    )) return;
    if (url.pathname === "/api/local-session") {
      if (method === "HEAD" && !this.#requireTelegramAuth && loopbackRequest(request)) {
        if (startupView) {
          response.writeHead(200, {
            ...responseHeaders("text/plain; charset=utf-8"),
            "X-Agent-Hub-Startup-View": "1",
          });
          response.end();
          return;
        }
        const cookie = cookieValue(request, LOCAL_SESSION_COOKIE);
        let localAccessSecret = this.#localAccessSecret;
        if (localAccessSecret && !validLocalSession(cookie, localAccessSecret)) {
          localAccessSecret = await this.#refreshLocalAccessSecret();
        }
        response.writeHead(
          !localAccessSecret || validLocalSession(cookie, localAccessSecret) ? 204 : 401,
          responseHeaders("text/plain; charset=utf-8"),
        );
        response.end();
        return;
      }
      if (
        method !== "POST"
        || this.#requireTelegramAuth
        || !loopbackRequest(request)
        || String(request.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase()
          !== "application/json"
      ) {
        json(response, 404, { error: "Not Found" }, method);
        return;
      }
      const authorization = String(request.headers.authorization ?? "");
      const supplied = authorization.startsWith("local ") ? authorization.slice(6).trim() : "";
      let localAccessSecret = this.#localAccessSecret;
      if (!localAccessSecret || !safeEqualText(supplied, localAccessSecret)) {
        localAccessSecret = await this.#refreshLocalAccessSecret();
      }
      if (!localAccessSecret || !safeEqualText(supplied, localAccessSecret)) {
        json(response, 403, { error: "Локальная авторизация недействительна." }, method);
        return;
      }
      const startingInstance = request.headers["x-agent-hub-starting-instance"];
      const readyInstance = request.headers["x-agent-hub-ready-instance"];
      const expectedInstance = startingInstance ?? readyInstance;
      if (expectedInstance !== undefined && expectedInstance !== this.#localEntryInstance) {
        json(response, 409, { error: "Локальный экземпляр Agent Hub сменился." }, method);
        return;
      }
      if (startingInstance !== undefined) {
        if (!this.#health.entryStarting?.()) {
          json(response, 409, { error: "Agent Hub больше не на стадии запуска." }, method);
          return;
        }
        json(response, 200, { ok: true }, method, {
          headers: { "Set-Cookie": [
            `${LOCAL_STARTUP_COOKIE}=1; ${LOCAL_COOKIE_ATTRIBUTES}`,
            `${LOCAL_SESSION_COOKIE}=; Max-Age=0; ${LOCAL_COOKIE_ATTRIBUTES}`,
          ] },
        });
        return;
      }
      if (startupView || readyInstance !== undefined) {
        const ready = this.#health.entryReady?.() ?? this.#health.snapshot().ready;
        if (this.#startupOnly || !ready) {
          const translator = interfaceLocalization.forLocale(this.#interfaceLanguageSetting?.snapshot().language ?? "ru");
          json(response, 503, { error: translator.text("startup.starting"), starting: true }, method);
          return;
        }
      }
      const localSession = `${LOCAL_SESSION_COOKIE}=${localSessionValue(localAccessSecret)};`
        + ` Max-Age=${LOCAL_SESSION_MAX_AGE_SECONDS}; ${LOCAL_COOKIE_ATTRIBUTES}`;
      json(response, 200, { ok: true }, method, {
        headers: {
          "Set-Cookie": startupView
            ? [localSession, `${LOCAL_STARTUP_COOKIE}=; Max-Age=0; ${LOCAL_COOKIE_ATTRIBUTES}`]
            : localSession,
        },
      });
      return;
    }
    if (["/api/device/pair", "/api/device/challenge", "/api/device/session"].includes(url.pathname)) {
      if (method !== "POST") {
        response.writeHead(405, {
          Allow: "POST",
          ...responseHeaders("text/plain; charset=utf-8"),
        });
        response.end("Method Not Allowed\n");
        return;
      }
      if (!this.#deviceStore) {
        json(response, 503, { error: "Авторизация доверенных устройств недоступна." }, method);
        return;
      }
      if (!this.#consumePublicAuthAttempt(request, response)) return;
      if (
        String(request.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase()
        !== "application/json"
      ) {
        json(response, 415, { error: "Ожидался application/json." }, method);
        return;
      }
      try {
        const body = await readJsonBody(request);
        if (url.pathname.endsWith("/pair")) {
          json(response, 201, await this.#deviceStore.pair(body), method);
          return;
        }
        if (url.pathname.endsWith("/challenge")) {
          // The verifier origin comes from the served request, never from the body.
          const challenge = await this.#deviceStore.createChallenge({
            ...body,
            origin: requestOrigin(request),
          });
          json(response, 200, challenge, method);
          return;
        }
        const session = await this.#deviceStore.createSession(body);
        json(response, 200, session, method, {
          headers: {
            "Set-Cookie": deviceSessionCookie(session.token, session.expiresAt, {
              secure: forwardedProtocol(request) === "https" || !loopbackRequest(request),
            }),
          },
        });
      } catch (error) {
        this.#reportUnexpected(error, "snapshot");
        json(response, 400, { error: String(error?.message ?? error) }, method);
      }
      return;
    }
    if (url.pathname === "/api/snapshot") {
      if (!["GET", "HEAD"].includes(method)) {
        response.writeHead(405, {
          Allow: "GET, HEAD",
          ...responseHeaders("text/plain; charset=utf-8"),
        });
        response.end("Method Not Allowed\n");
        return;
      }
      const authorizationStartedAt = performance.now();
      const authorization = await this.#authorize(request, response);
      if (!authorization) return;
      const timing = readTiming("snapshot", {
        receivedAtMonotonicMs: transportReceivedAtMonotonicMs,
        requestMetrics: {
          routeDispatchMs: authorizationStartedAt - transportReceivedAtMonotonicMs,
          authorizationMs: performance.now() - authorizationStartedAt,
        },
      });
      const wireRequestId = url.searchParams.get("clientHttpRequestId");
      const traceHeaders = timing && CONTROL_COMMAND_ID_PATTERN.test(wireRequestId ?? "")
        ? { "Server-Timing": `hub-snapshot;desc="${wireRequestId}"` } : {};
      if (!this.#controlHandler) {
        json(response, 503, { error: "Снимок Agent Hub недоступен." }, method);
        return;
      }
      try {
        const knownVersion = String(url.searchParams.get("knownVersion") ?? "").slice(0, 128);
        const boundedVersion = (name) => String(url.searchParams.get(name) ?? "").slice(0, 128);
        const compactSnapshot = url.searchParams.get("compactSnapshot") === "1";
        const read = () => this.#controlHandler({
          action: "snapshot",
          params: {
            knownVersion,
            compactSnapshot,
            snapshotProtocol: Math.min(4, Math.max(3, Number(url.searchParams.get("snapshotProtocol")) || 3)),
            readyAnswerSummary: url.searchParams.get("readyAnswerSummary") === "1",
            ...(url.searchParams.get("includeQuestionAnswers") === "1" ? {
              includeQuestionAnswers: true,
              knownQuestionAnswers: url.searchParams.getAll("knownQuestionAnswer"),
            } : {}),
            conversationsVersion: boundedVersion("conversationsVersion"),
            workspacesVersion: boundedVersion("workspacesVersion"),
            boardTasksVersion: boundedVersion("boardTasksVersion"),
            messageReceiptsVersion: boundedVersion("messageReceiptsVersion"),
            messagePinsVersion: boundedVersion("messagePinsVersion"),
          },
          context: { ...authorization, ...(timing ? { commandId: timing.commandId, transportReceivedAtMs } : {}) },
        });
        const result = timing ? await timing.measure("http-snapshot-read", read) : await read();
        json(response, 200, projectOwnerAccess(result, authorization), method, {
          acceptEncoding: request.headers["accept-encoding"],
          timing, headers: traceHeaders,
          interactive: compactSnapshot,
          loopback: loopbackRequest(request),
        });
      } catch (error) {
        json(response, 400, { error: String(error?.message ?? error) }, method, { timing, headers: traceHeaders });
      }
      return;
    }
    if (["/api/command-trace/client-ack", "/api/command-trace/client-events"].includes(url.pathname)) {
      if (method !== "POST") {
        response.writeHead(405, {
          Allow: "POST",
          ...responseHeaders("text/plain; charset=utf-8"),
        });
        response.end("Method Not Allowed\n");
        return;
      }
      const authorization = await this.#authorize(request, response);
      if (!authorization) return;
      try {
        const body = await readJsonBody(request, 32 * 1024);
        if (url.pathname.endsWith("/client-events")) {
          const spans = clientPerformanceTraceSpans(body);
          for (const span of spans) this.#recordCommandTrace?.(span);
          json(response, 200, { ok: true, accepted: spans.length }, method);
          return;
        }
        const commandId = String(body.commandId ?? "").trim();
        if (!CONTROL_COMMAND_ID_PATTERN.test(commandId)) {
          throw new Error("Некорректный идентификатор команды");
        }
        const span = clientCommandAckTraceSpan({
          commandId,
          timing: body.timing,
          reportedAtMs: Date.now(),
          outcome: body.outcome,
          transport: String(body.surface ?? authorization.source ?? "client"),
        });
        if (span) this.#recordCommandTrace?.(span);
        json(response, 200, { ok: true }, method);
      } catch (error) {
        this.#reportUnexpected(error, "command-trace-client-ack");
        json(response, 400, { ok: false, error: String(error?.message ?? error) }, method);
      }
      return;
    }
    if (url.pathname === "/api/control/ack") {
      if (method !== "POST") {
        response.writeHead(405, {
          Allow: "POST",
          ...responseHeaders("text/plain; charset=utf-8"),
        });
        response.end("Method Not Allowed\n");
        return;
      }
      const authorization = await this.#authorize(request, response);
      if (!authorization) return;
      if (
        String(request.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase()
        !== "application/json"
      ) {
        json(response, 415, { error: "Ожидался application/json." }, method);
        return;
      }
      if (!this.#onControlResultDelivered) {
        json(response, 503, { error: "Подтверждение результата Agent Hub недоступно." }, method);
        return;
      }
      try {
        const body = await readJsonBody(request);
        const commandId = String(body.commandId ?? "").trim();
        if (!CONTROL_COMMAND_ID_PATTERN.test(commandId)) {
          throw new Error("Некорректный идентификатор команды");
        }
        const retired = await this.#onControlResultDelivered({
          id: commandId,
          context: authorization,
        }) === true;
        json(response, 200, { ok: true, retired }, method);
      } catch (error) {
        this.#reportUnexpected(error, "control-ack");
        json(response, 400, { ok: false, error: String(error?.message ?? error) }, method);
      }
      return;
    }
    if (url.pathname === "/api/local-window" || url.pathname === "/api/local-window/embed") {
      if (method !== "POST" || !loopbackRequest(request) || this.#requireTelegramAuth
          || request.headers["sec-fetch-site"] !== "same-origin"
          || !this.#localAccessSecret || !this.#openLocalWindow) {
        json(response, 403, { error: "Панель доступна в локальном Hub на Windows." }, method);
        return;
      }
      const authorization = await this.#authorize(request, response);
      if (!authorization) return;
      if (authorization.source !== "local-mini-app") {
        json(response, 403, { error: "Требуется локальная сессия Hub." }, method);
        return;
      }
      try {
        let frameUrl;
        if (url.pathname.endsWith("/embed")) {
          const parentOrigin = request.headers.origin;
          if (parentOrigin === URL.parse("http://" + request.headers.host)?.origin) {
            frameUrl = localWindowFrameUrl(parentOrigin, await this.#refreshLocalAccessSecret());
          }
          if (!frameUrl) {
            json(response, 403, { error: "Требуется локальная страница Hub." }, method);
            return;
          }
        }
        await this.#openLocalWindow();
        json(response, 202, { ok: true, ...(frameUrl ? { frameUrl } : {}) }, method);
      } catch {
        json(response, 503, { error: "Не удалось открыть панель через RuntimeHost." }, method);
      }
      return;
    }
    if (url.pathname === "/api/control") {
      if (method !== "POST") {
        response.writeHead(405, {
          Allow: "POST",
          ...responseHeaders("text/plain; charset=utf-8"),
        });
        response.end("Method Not Allowed\n");
        return;
      }
      const authorizationStartedAt = performance.now();
      const authorization = await this.#authorize(request, response);
      if (!authorization) return;
      const authorizationMs = performance.now() - authorizationStartedAt;
      if (
        String(request.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase()
        !== "application/json"
      ) {
        json(response, 415, { error: "Ожидался application/json." }, method);
        return;
      }
      if (!this.#controlHandler) {
        json(response, 503, { error: "Управление Agent Hub недоступно." }, method);
        return;
      }
      let timing = null;
      let traceHeaders;
      try {
        const requestMetrics = {
          routeDispatchMs: authorizationStartedAt - transportReceivedAtMonotonicMs,
          authorizationMs,
        };
        const body = await readJsonBody(request, MAX_CONTROL_REQUEST_BYTES, requestMetrics);
        const action = String(body.action ?? "").trim();
        if (!/^[a-z][a-z0-9-]{0,63}$/.test(action)) {
          throw new Error("Некорректная команда");
        }
        const params = body.params == null ? {} : body.params;
        if (!params || typeof params !== "object" || Array.isArray(params)) {
          throw new Error("Некорректные параметры команды");
        }
        const commandId = String(body.commandId ?? "").trim();
        if (commandId && !CONTROL_COMMAND_ID_PATTERN.test(commandId)) {
          throw new Error("Некорректный идентификатор команды");
        }
        const wireRequestId = typeof body.clientHttpRequestId === "string"
          && CONTROL_COMMAND_ID_PATTERN.test(body.clientHttpRequestId) ? body.clientHttpRequestId : commandId;
        const wireMetrics = wireRequestId ? { wireRequestId } : {};
        timing = action === "task-history" ? createHttpReadTiming({
          commandId: params.clientTraceId, route: action, response,
          record: this.#recordCommandTrace, receivedAtMs: transportReceivedAtMs,
          receivedAtMonotonicMs: transportReceivedAtMonotonicMs, requestMetrics: { ...requestMetrics, ...wireMetrics },
        }) : null;
        const traceSelection = SELECTION_CONTROL_ACTIONS.has(action);
        const traceControl = traceSelection || TRACED_CONTROL_ACTIONS.has(action);
        if (traceControl) {
          const traceId = [
            action === "send-message" ? params.clientUserMessageId : undefined,
            params.clientTraceId, commandId,
          ].find(id => typeof id === "string" && CONTROL_COMMAND_ID_PATTERN.test(id));
          timing = createHttpReadTiming({
            commandId: traceId, route: "control", response, record: this.#recordCommandTrace,
            receivedAtMs: transportReceivedAtMs, receivedAtMonotonicMs: transportReceivedAtMonotonicMs,
            requestMetrics: { action, ...requestMetrics, ...wireMetrics },
          });
        }
        if (timing && wireRequestId) {
          const metric = action === "task-history" ? "hub-history" : "hub-control";
          traceHeaders = { "Server-Timing": `${metric};desc="${wireRequestId}"` };
        }
        const result = await this.#controlHandler({
          action,
          params,
          context: {
            ...authorization,
            ...(commandId ? { commandId, transportReceivedAtMs } : {}),
            ...(timing && traceControl && wireRequestId ? { traceWireId: wireRequestId } : {}),
            ...(timing && traceSelection ? { selectionTiming: timing } : {}),
            ...(timing && ["board-task-read", "board-task-move"].includes(action) ? { boardTiming: timing } : {}),
            ...(timing && (action === "task-history" || action === "open-turn" || action === "open-task"
              || action === "workspace-message-open") ? { historyTiming: timing } : {}),
          },
        });
        const loopback = loopbackRequest(request);
        let resultWithAccess = result;
        if (action === "snapshot" || Array.isArray(result?.tasks) && result.settings) {
          resultWithAccess = projectOwnerAccess(result, authorization);
        } else if (authorization.source === "trusted-device" && result?.snapshot) {
          resultWithAccess = { ...result, snapshot: projectOwnerAccess(result.snapshot, authorization) };
        }
        json(response, 200, {
          ok: true,
          result: resultWithAccess,
          ...(commandId ? { receiptId: commandId } : {}),
        }, method, {
          acceptEncoding: request.headers["accept-encoding"],
          timing, headers: traceHeaders,
          coldHistory: action === "task-history" && params.coldHistory === true
            && (params.limit === 30 || params.limit === 2) && params.before == null
            && params.refreshSource !== true && !params.tracePage && !params.activityPage,
          interactive: (action === "task-history" && params.before == null
            && !params.activityPage && (!params.tracePage || (loopback && Boolean(params.tracePage.groupId))))
            || action === "open-task" || action === "open-turn" || action === "runtime-health"
            || (action === "board-task-read" && params.id && !params.operationRequestId && !params.archivePreviewPage)
            || (action === "snapshot" && params.compactSnapshot === true),
          loopback,
        });
      } catch (error) {
        const statusCode = Number(error?.statusCode) === 409 ? 409 : 400;
        if (statusCode !== 409) this.#reportUnexpected(error, "control");
        json(response, statusCode, { ok: false, error: String(error?.message ?? error),
          ...(error?.code === "MESSAGE_COMMAND_CAPACITY_EXHAUSTED" ? { errorCode: error.code } : {}),
        }, method, { timing, headers: traceHeaders });
      }
      return;
    }
    if (url.pathname === "/api/workspace-file/bridge-installer.ps1") {
      if (!["GET", "HEAD"].includes(method)) {
        response.writeHead(405, {
          Allow: "GET, HEAD",
          ...responseHeaders("text/plain; charset=utf-8"),
        });
        response.end("Method Not Allowed\n");
        return;
      }
      const authorization = await this.#authorize(request, response);
      if (!authorization) return;
      if (authorization.source !== "trusted-device") {
        json(response, 403, { error: "Установщик File Bridge доступен доверенному браузеру." }, method);
        return;
      }
      try {
        const info = await stat(FILE_BRIDGE_INSTALLER);
        await sendBoundedFile(
          response,
          FILE_BRIDGE_INSTALLER,
          info.size,
          "text/plain; charset=utf-8",
          method,
          {
            "Cache-Control": "private, no-store",
            "Content-Disposition": downloadDisposition("AgentHub-FileBridge-install.ps1"),
          },
        );
      } catch (error) {
        json(response, 404, { error: String(error?.message ?? error) }, method);
      }
      return;
    }
    if (url.pathname === "/api/workspace-file/transfer-ticket") {
      if (method !== "POST") {
        response.writeHead(405, {
          Allow: "POST",
          ...responseHeaders("text/plain; charset=utf-8"),
        });
        response.end("Method Not Allowed\n");
        return;
      }
      const authorization = await this.#authorize(request, response);
      if (!authorization) return;
      if (authorization.source !== "trusted-device") {
        json(response, 403, { error: "Передача файла доступна доверенному браузеру." }, method);
        return;
      }
      try {
        const body = await readJsonBody(request);
        const file = await resolveWorkspaceFile(body.path);
        const ticket = this.#workspaceFileTransferTickets.issue(file, {
          deviceId: authorization.deviceId,
        });
        json(response, 200, {
          ok: true,
          bytes: ticket.bytes,
          downloadPath: `/api/workspace-file/transfer/${ticket.token}`,
          expiresAt: ticket.expiresAt,
          name: ticket.name,
        }, method, { headers: { "Cache-Control": "private, no-store" } });
      } catch (error) {
        json(response, 400, { ok: false, error: String(error?.message ?? error) }, method);
      }
      return;
    }
    if (url.pathname.startsWith("/api/workspace-file/transfer/")) {
      if (method !== "GET") {
        response.writeHead(405, {
          Allow: "GET",
          ...responseHeaders("text/plain; charset=utf-8"),
        });
        response.end("Method Not Allowed\n");
        return;
      }
      const token = decodeURIComponent(url.pathname.slice("/api/workspace-file/transfer/".length)).trim();
      const file = this.#workspaceFileTransferTickets.consume(token);
      if (!file) {
        json(response, 404, { error: "Одноразовый билет недействителен или истёк." }, method);
        return;
      }
      try {
        await sendBoundedFile(response, file.target, file.bytes, file.type, method, {
          "Cache-Control": "private, no-store",
          "Content-Disposition": downloadDisposition(file.name),
          "X-Content-Type-Options": "nosniff",
        });
      } catch (error) {
        if (response.headersSent) response.destroy(error);
        else json(response, 404, { error: String(error?.message ?? error) }, method);
      }
      return;
    }
    if (url.pathname === "/api/workspace-file") {
      if (!["GET", "HEAD"].includes(method)) {
        response.writeHead(405, {
          Allow: "GET, HEAD",
          ...responseHeaders("text/plain; charset=utf-8"),
        });
        response.end("Method Not Allowed\n");
        return;
      }
      const authorization = await this.#authorize(request, response);
      if (!authorization) return;
      const mode = url.searchParams.get("preview");
      const imagePreview = mode === "image";
      const documentPreview = mode === "document";
      const preview = imagePreview || documentPreview;
      const authorizedPreview = preview && (
        authorization.source === "local-vscode-webview" || authorization.source === "trusted-device"
      );
      if (authorization.source !== "local-mini-app" && !authorizedPreview) {
        json(response, 403, { error: "Локальные файлы Workspace доступны только локальному Agent Hub." }, method);
        return;
      }
      const timing = preview ? createHttpReadTiming({
        commandId: request.headers["x-agent-hub-trace-id"], route: "attachment-preview", response,
        record: this.#recordCommandTrace, receivedAtMs: transportReceivedAtMs,
        receivedAtMonotonicMs: transportReceivedAtMonotonicMs,
        requestMetrics: { render: mode },
      }) : null;
      try {
        const resolveFile = () => resolveWorkspaceFile(url.searchParams.get("path"));
        const file = await (timing ? timing.measure("attachment-file-resolve", resolveFile) : resolveFile());
        const headers = { "Content-Disposition": downloadDisposition(file.name) };
        if (!preview) {
          await sendBoundedFile(response, file.target, file.bytes, file.type, method, headers);
          return;
        }

        // Preview bytes still use attachment disposition. Active formats are
        // never returned as an executable document from the Hub origin.
        headers["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
        headers["Cross-Origin-Resource-Policy"] = "same-origin";
        const extension = path.extname(file.name).toLowerCase();
        if (documentPreview) {
          const knownFormat = WORKSPACE_DOCUMENT_EXTENSIONS.has(extension);
          if (file.bytes > (knownFormat ? MAX_ATTACHMENT_BYTES : PLAIN_TEXT_PREVIEW_BYTES)) {
            json(response, 413, { error: "Файл слишком большой для предпросмотра" }, method);
            return;
          }
          const type = "application/octet-stream";
          if (knownFormat) {
            await sendBoundedFile(response, file.target, file.bytes, type, method, headers, timing);
            return;
          }
          const classifyFile = () => readWorkspaceTextPreview(file);
          const body = await (timing ? timing.measure("attachment-file-classify", classifyFile) : classifyFile());
          if (!body) {
            json(response, 415, { error: "Формат файла не поддерживается" }, method);
            return;
          }
          writeFileResponseHeaders(response, body.length, type, headers, timing);
          response.end(method === "HEAD" ? undefined : body);
          return;
        }
        const type = WORKSPACE_IMAGE_TYPES.get(extension) ?? STATIC_CONTENT_TYPES.get(extension) ?? file.type;
        if (!type.startsWith("image/")) {
          json(response, 415, { error: "Формат изображения не поддерживается" }, method);
          return;
        }
        await sendBoundedFile(response, file.target, file.bytes, type, method, headers, timing);
      } catch (error) {
        if (response.headersSent) { response.destroy(error); return; }
        json(response, 404, { error: imagePreview ? "Изображение недоступно"
          : documentPreview ? "Файл недоступен" : String(error?.message ?? error) }, method);
      }
      return;
    }
    if (url.pathname === "/api/workspace-file/copy") {
      if (method !== "POST") {
        response.writeHead(405, {
          Allow: "POST",
          ...responseHeaders("text/plain; charset=utf-8"),
        });
        response.end("Method Not Allowed\n");
        return;
      }
      const authorization = await this.#authorize(request, response);
      if (!authorization) return;
      if (authorization.source !== "local-mini-app" || !loopbackRequest(request)) {
        json(response, 403, { error: "Буфер машины Agent Hub доступен через защищённый локальный вход." }, method);
        return;
      }
      if (!this.#copyWorkspaceFile) {
        json(response, 503, {
          code: "workspace-file-copy-unavailable",
          reason: "clipboard-unavailable",
          error: "Системный буфер обмена на машине Agent Hub недоступен.",
        }, method);
        return;
      }
      try {
        const body = await readJsonBody(request);
        const file = await resolveWorkspaceFile(body.path);
        await this.#copyWorkspaceFile(file.target);
        json(response, 200, { ok: true }, method);
      } catch (error) {
        json(response, 400, { ok: false, error: String(error?.message ?? error) }, method);
      }
      return;
    }
    if (url.pathname === "/api/workspace-file/reveal") {
      if (method !== "POST") {
        response.writeHead(405, {
          Allow: "POST",
          ...responseHeaders("text/plain; charset=utf-8"),
        });
        response.end("Method Not Allowed\n");
        return;
      }
      const authorization = await this.#authorize(request, response);
      if (!authorization) return;
      const accessError = workspaceFileRevealAccessError({
        authorizationSource: authorization.source,
        hasRevealWorkspaceFile: Boolean(this.#revealWorkspaceFile),
      });
      if (accessError) {
        json(response, accessError.status, {
          code: accessError.code,
          error: accessError.error,
        }, method);
        return;
      }
      try {
        const body = await readJsonBody(request);
        const target = await realpath(workspaceFilePath(body.path)).catch((error) => {
          if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw new Error("Путь не найден");
          throw error;
        });
        await this.#revealWorkspaceFile(target);
        json(response, 200, { ok: true }, method);
      } catch (error) {
        json(response, 400, {
          ok: false,
          code: "workspace-file-reveal-failed",
          error: String(error?.message ?? error),
        }, method);
      }
      return;
    }
    if (url.pathname === "/api/attachment-upload") {
      const authStarted = performance.now();
      const authorization = await this.#authorize(request, response);
      if (!authorization) return;
      const timings = { auth: performance.now() - authStarted, body: 0, owner: 0 };
      observeAuthorizedUpload({ request, response, record: this.#recordCommandTrace, timings, receivedAtMs: transportReceivedAtMs });
      const timedJson = (status, value) => json(response, status, value, method, { headers: {
        "Server-Timing": Object.entries(timings).map(([name, duration]) => `${name};dur=${duration.toFixed(2)}`).join(", "),
      } });
      const measured = async (key, operation) => {
        const started = performance.now();
        try { return await operation(); }
        finally { timings[key] += performance.now() - started; }
      };
      if (!this.#attachmentUploads) {
        timedJson(503, { error: "Загрузка файлов недоступна." });
        return;
      }
      try {
        const owner = String(authorization.userId ?? "local");
        const id = url.searchParams.get("id");
        const singleRequestMaxBytes = Math.min(ATTACHMENT_SINGLE_REQUEST_MAX_BYTES, this.#attachmentUploadLimits.maxBytes);
        let result;
        if (method === "GET") {
          result = id ? await measured("owner", () => this.#attachmentUploads.status(owner, id, timings))
            : { ...this.#attachmentUploads.capabilities(), supportsSingleRequest: true, singleRequestMaxBytes };
        } else if (method === "POST" && id && url.searchParams.get("complete") === "1") {
          result = await measured("owner", () => this.#attachmentUploads.complete(owner, id, timings));
        } else if (method === "POST" && id && url.searchParams.get("single") === "1") {
          const attempt = url.searchParams.get("attemptedAt");
          if (!/^\d{1,16}$/u.test(attempt ?? "")) throw new Error("Invalid upload attempt time");
          const metadata = {
            uploadId: id, attemptedAtMs: Number(attempt),
            name: decodeURIComponent(String(request.headers["x-agent-hub-file-name"] ?? "")),
            type: String(request.headers["content-type"] ?? ""),
          };
          const body = await measured("body", () => readBinaryBody(request, singleRequestMaxBytes));
          result = await measured("owner", () => this.#attachmentUploads.uploadSingle(owner, metadata, body,
            String(request.headers["x-agent-hub-chunk-sha256"] ?? ""), timings));
        } else if (method === "POST" && !id) {
          const metadata = await measured("body", () => readJsonBody(request));
          result = await measured("owner", () => this.#attachmentUploads.begin(owner, metadata, timings));
        } else if (method === "PUT" && id) {
          const index = url.searchParams.get("index");
          if (!/^\d+$/u.test(index ?? "")) throw new Error("Некорректный номер части");
          const chunk = await measured("body", () => readBinaryBody(request, this.#attachmentUploadLimits.chunkBytes));
          result = await measured("owner", () => this.#attachmentUploads.putChunk(owner, id, Number(index), chunk,
            String(request.headers["x-agent-hub-chunk-sha256"] ?? ""), timings));
        } else if (method === "DELETE" && id) {
          result = await measured("owner", () => this.#attachmentUploads.cancel(owner, id, timings));
        } else {
          timedJson(405, { error: "Unsupported upload operation" });
          return;
        }
        timedJson(200, { ok: true, ...result });
      } catch (error) {
        timedJson(error.statusCode ?? 400, { ok: false, error: String(error?.message ?? error),
          ...(error.state ? { state: error.state } : error.statusCode === 404 ? { state: "absent" } : {}) });
      }
      return;
    }
    if (url.pathname === "/api/attachment") {
      if (method !== "POST") {
        response.writeHead(405, {
          Allow: "POST",
          ...responseHeaders("text/plain; charset=utf-8"),
        });
        response.end("Method Not Allowed\n");
        return;
      }
      if (!await this.#authorize(request, response)) return;
      if (!this.#attachmentDirectory) {
        json(response, 503, { error: "Загрузка файлов недоступна." }, method);
        return;
      }
      try {
        const originalName = attachmentHeaderName(request);
        const contentType = attachmentContentType(originalName, request.headers["content-type"]);
        const body = await readBinaryBody(request);
        await mkdir(this.#attachmentDirectory, { recursive: true });
        const id = createAttachmentStorageName(originalName, randomUUID());
        const target = path.join(this.#attachmentDirectory, id);
        await writeFile(target, body, { flag: "wx", mode: 0o600 });
        json(response, 201, {
          ok: true,
          path: target,
          attachment: { ...attachmentMetadataFromId(id), type: contentType },
        }, method);
      } catch (error) {
        json(response, 400, { ok: false, error: String(error?.message ?? error) }, method);
      }
      return;
    }
    if (url.pathname.startsWith("/api/message-attachment/")) {
      if (!["GET", "HEAD"].includes(method)) {
        response.writeHead(405, {
          Allow: "GET, HEAD",
          ...responseHeaders("text/plain; charset=utf-8"),
        });
        response.end("Method Not Allowed\n");
        return;
      }
      if (!await this.#authorize(request, response)) return;
      const timing = createHttpReadTiming({
        commandId: request.headers["x-agent-hub-trace-id"], route: "attachment-preview", response,
        record: this.#recordCommandTrace, receivedAtMs: transportReceivedAtMs,
        receivedAtMonotonicMs: transportReceivedAtMonotonicMs,
        requestMetrics: { render: "attachment" },
      });
      if (!this.#attachmentDirectory) {
        json(response, 503, { error: "Хранилище вложений недоступно." }, method);
        return;
      }
      let target;
      const previewRequested = url.searchParams.get("preview") === "1";
      try {
        const id = decodeURIComponent(url.pathname.slice("/api/message-attachment/".length)).trim();
        const metadata = attachmentMetadataFromId(id);
        if (!metadata) throw new Error("Некорректный идентификатор вложения");
        target = path.join(this.#attachmentDirectory, id);
        if (previewRequested) {
          if (!metadata.isImage || !this.#attachmentThumbnails) {
            throw new Error("Миниатюра недоступна");
          }
          const thumbnail = await this.#attachmentThumbnails.create(target);
          const thumbnailTimings = Number.isFinite(thumbnail.generationWaitMs) && Number.isFinite(thumbnail.generationMs)
            ? { "Server-Timing": `thumbnail-queue;dur=${thumbnail.generationWaitMs.toFixed(2)}, thumbnail-generation;dur=${thumbnail.generationMs.toFixed(2)}` }
            : {};
          if (String(request.headers["if-none-match"] ?? "") === thumbnail.etag) {
            response.writeHead(304, {
              ...responseHeaders(thumbnail.type),
              "Cache-Control": "private, max-age=31536000, immutable",
              ETag: thumbnail.etag,
              ...thumbnailTimings,
            });
            response.end();
            return;
          }
          send(response, 200, thumbnail.type, await readFile(thumbnail.file), method, {
            headers: {
              "Cache-Control": "private, max-age=31536000, immutable",
              ETag: thumbnail.etag,
              "X-Content-Type-Options": "nosniff",
              ...thumbnailTimings,
            },
          });
          return;
        }
        const info = await (timing ? timing.measure("attachment-file-stat", () => stat(target)) : stat(target));
        if (!info.isFile() || info.size < 1 || info.size > this.#attachmentUploadLimits.maxBytes) {
          throw new Error("Вложение отсутствует или повреждено");
        }
        await sendBoundedFile(response, target, info.size, metadata.type, method, {
          "Cache-Control": "private, max-age=300",
          "X-Content-Type-Options": "nosniff",
          ...(metadata.isImage ? {} : { "Content-Disposition": downloadDisposition(metadata.name) }),
        }, timing);
      } catch (error) {
        if (response.headersSent) { response.destroy(error); return; }
        if (previewRequested && target) {
          // A missing generator or its output can also throw ENOENT. Check
          // the original only on failure, keeping successful previews cached.
          const original = await stat(target).catch(() => null);
          if (original?.isFile() && original.size > 0 && original.size <= this.#attachmentUploadLimits.maxBytes) {
            json(response, 503, { code: "attachment-preview-unavailable", error: "Не удалось создать миниатюру." }, method);
            return;
          }
        }
        json(response, 404, { error: "Вложение не найдено." }, method);
      }
      return;
    }
    if (url.pathname === "/api/journal/usage-sync") {
      if (!await this.#authorize(request, response)) return;
      if (method !== "POST") {
        json(response, 405, { error: "Метод не поддерживается" }, method, {
          headers: { Allow: "POST" },
        });
        return;
      }
      try {
        const result = await this.#manualUsageSync();
        const usageSync = await this.#usageSyncStatus();
        const journal = await this.#journal().catch(() => null);
        json(response, 200, {
          ok: true,
          result,
          usageSync: publicJournalPayload({ html: "", updatedAt: "", version: "" }, { usageSync }).usageSync,
          journal: journal
            ? {
                updatedAt: journal.updatedAt,
                version: journal.version,
              }
            : null,
        }, method, { headers: { "Cache-Control": "private, no-store" } });
      } catch (error) {
        json(response, 503, { error: `Синхронизация расхода недоступна: ${error.message}` }, method);
      }
      return;
    }
    if (url.pathname === "/api/journal/usage-sync/invite") {
      if (!await this.#authorize(request, response)) return;
      if (method !== "POST") {
        json(response, 405, { error: "Метод не поддерживается" }, method, {
          headers: { Allow: "POST" },
        });
        return;
      }
      try {
        const result = await this.#createUsageSyncInvite();
        const usageSync = await this.#usageSyncStatus();
        json(response, 200, {
          ok: true,
          result,
          usageSync: publicJournalPayload({ html: "", updatedAt: "", version: "" }, { usageSync }).usageSync,
        }, method, { headers: { "Cache-Control": "private, no-store" } });
      } catch (error) {
        json(response, 503, { error: `Код Sync недоступен: ${error.message}` }, method);
      }
      return;
    }
    if (url.pathname === "/api/journal/usage-sync/enroll") {
      if (!await this.#authorize(request, response)) return;
      if (method !== "POST") {
        json(response, 405, { error: "Метод не поддерживается" }, method, {
          headers: { Allow: "POST" },
        });
        return;
      }
      try {
        const result = await this.#enrollUsageSync(request);
        const usageSync = await this.#usageSyncStatus();
        const journal = await this.#journal().catch(() => null);
        json(response, 200, {
          ok: true,
          result,
          usageSync: publicJournalPayload({ html: "", updatedAt: "", version: "" }, { usageSync }).usageSync,
          journal: journal
            ? {
                updatedAt: journal.updatedAt,
                version: journal.version,
              }
            : null,
        }, method, { headers: { "Cache-Control": "private, no-store" } });
      } catch (error) {
        json(response, 503, { error: `Подключение Sync недоступно: ${error.message}` }, method);
      }
      return;
    }
    if (url.pathname === "/api/journal/usage-sync/device-label") {
      if (!await this.#authorize(request, response)) return;
      if (method !== "POST") {
        json(response, 405, { error: "Метод не поддерживается" }, method, {
          headers: { Allow: "POST" },
        });
        return;
      }
      try {
        const result = await this.#setUsageSyncDeviceLabel(request);
        const usageSync = await this.#usageSyncStatus();
        const journal = await this.#journal().catch(() => null);
        json(response, 200, {
          ok: true,
          result,
          usageSync: publicJournalPayload({ html: "", updatedAt: "", version: "" }, { usageSync }).usageSync,
          journal: journal
            ? {
                updatedAt: journal.updatedAt,
                version: journal.version,
              }
            : null,
        }, method, { headers: { "Cache-Control": "private, no-store" } });
      } catch (error) {
        json(response, 503, { error: `Ник устройства Sync недоступен: ${error.message}` }, method);
      }
      return;
    }
    if (!["GET", "HEAD"].includes(method)) {
      response.writeHead(405, {
        Allow: "GET, HEAD",
        ...responseHeaders("text/plain; charset=utf-8"),
      });
      response.end("Method Not Allowed\n");
      return;
    }
    if (url.pathname === "/health") {
      const challenge = request.headers["x-agent-hub-entry-challenge"];
      if (method === "HEAD" && challenge && !this.#requireTelegramAuth && loopbackRequest(request)) {
        const ready = this.#health.entryReady?.() ?? this.#health.snapshot().ready;
        const starting = !ready && this.#health.entryStarting?.();
        const secret = ready || starting ? await this.#refreshLocalAccessSecret() : null;
        const proof = ready ? localBrowserEntryProof(secret, challenge) : null;
        const startupProof = starting ? localBrowserEntryProof(secret, challenge, { startingInstance: this.#localEntryInstance }) : null;
        response.writeHead(200, {
          "Cache-Control": "no-store",
          ...(proof || startupProof ? { "X-Agent-Hub-Entry-Instance": this.#localEntryInstance } : {}),
          ...(proof ? { "X-Agent-Hub-Entry-Proof": proof } : {}),
          ...(startupProof ? { "X-Agent-Hub-Starting-Proof": startupProof } : {}),
        });
        response.end();
        return;
      }
      // The probe stays unauthenticated, so it reports liveness and state without
      // the startup error text, which carries local paths and provider messages.
      const timing = readTiming("health");
      const read = () => this.#health.snapshot();
      const { capabilities, startup, ...summary } = timing ? timing.sync("http-health-read", read) : read();
      const entryProof = challenge && summary.ready && !this.#requireTelegramAuth && loopbackRequest(request)
        ? localBrowserEntryProof(await this.#refreshLocalAccessSecret(), challenge) : null;
      json(response, 200, {
        ok: true,
        ...summary,
        // The startup screen clears once this window can use its working session.
        ...(startupView ? { ready: false } : {}),
        capabilities: capabilities.map(({ error: _error, ...capability }) => capability),
        ...(startup ? {
          startup: {
            ...startup,
            operations: startup.operations.map(({ error: _error, ...operation }) => operation),
          },
        } : {}),
      }, method, { timing, headers: entryProof ? { "X-Agent-Hub-Entry-Proof": entryProof } : {} });
      return;
    }
    if (url.pathname === "/api/mobile/update" || url.pathname === "/api/mobile/update.apk") {
      if (!await this.#authorize(request, response)) return;
      try {
        const update = await this.#mobileUpdate();
        if (url.pathname.endsWith(".apk")) {
          await sendBoundedFile(
            response,
            update.apkFile,
            update.bytes,
            "application/vnd.android.package-archive",
            method,
            {
              "Cache-Control": "private, no-store",
              "Content-Disposition": `attachment; filename="${MOBILE_UPDATE_FILE}"`,
              ETag: `"sha256-${update.sha256}"`,
            },
          );
        } else {
          json(response, 200, {
            versionCode: update.versionCode,
            versionName: update.versionName,
            sha256: update.sha256,
            bytes: update.bytes,
            downloadUrl: "/api/mobile/update.apk",
          }, method, { headers: { "Cache-Control": "private, no-store" } });
        }
      } catch (error) {
        if (response.headersSent) {
          response.destroy(error);
          return;
        }
        json(response, 503, { error: `Обновление Android недоступно: ${error.message}` }, method);
      }
      return;
    }
    if (url.pathname === "/api/rate-limits") {
      if (!await this.#authorize(request, response)) return;
      try {
        const journal = await this.#journal();
        json(response, 200, extractRateLimitsHtml(journal.html), method);
      } catch (error) {
        json(response, 503, { error: `Лимиты недоступны: ${error.message}` }, method);
      }
      return;
    }
    if (url.pathname === "/api/journal") {
      if (!await this.#authorize(request, response)) return;
      const statistics = url.searchParams.get("view") === "statistics";
      const timing = statistics ? readTiming("statistics-account-panel", {
        receivedAtMonotonicMs: transportReceivedAtMonotonicMs,
      }) : null;
      const measure = (phase, operation) => timing ? timing.measure(phase, operation) : operation();
      try {
        const [usageSync, metadata] = await Promise.all([
          measure("statistics-sync-status", () => this.#usageSyncStatus()),
          measure("statistics-account-version", () => this.#journalMetadata()),
        ]);
        const requestedEtag = String(request.headers["if-none-match"] ?? "");
        const variantEtag = (payload) => `"${journalPayloadEtag(payload, usageSync)}${statistics ? ":statistics" : ""}"`;
        const metadataEtag = variantEtag(metadata);
        if (requestedEtag === metadataEtag) {
          response.writeHead(304, {
            ...responseHeaders("application/json; charset=utf-8"),
            ETag: metadataEtag,
          });
          response.end();
          return;
        }
        const journal = await measure("statistics-account-html", async () => (
          (statistics ? await this.#journalDatabase.indexHtml?.() : null) ?? await this.#journal()
        ));
        const etag = variantEtag(journal);
        if (requestedEtag === etag) {
          response.writeHead(304, {
            ...responseHeaders("application/json; charset=utf-8"),
            ETag: etag,
          });
          response.end();
          return;
        }
        const payload = statistics ? publicStatisticsJournalPayload(journal, usageSync) : publicJournalPayload(journal, { usageSync });
        json(response, 200, payload, method, {
          acceptEncoding: request.headers["accept-encoding"],
          headers: { ETag: etag },
          timing,
        });
      } catch (error) {
        json(response, 503, { error: `Журнал недоступен: ${error.message}` }, method, { timing });
      }
      return;
    }
    if (url.pathname === "/api/journal/days") {
      if (!await this.#authorize(request, response)) return;
      try {
        const journal = await this.#journalMetadata();
        const requestedVersion = String(url.searchParams.get("version") ?? "");
        if (requestedVersion && requestedVersion !== journal.version) {
          json(response, 409, { error: "Журнал обновился.", version: journal.version }, method);
          return;
        }
        const offset = Math.max(0, Math.floor(Number(url.searchParams.get("offset")) || 0));
        const limit = Math.max(1, Math.min(20, Math.floor(Number(url.searchParams.get("limit")) || 7)));
        const page = typeof this.#journalDatabase.fragmentPage === "function"
          ? await this.#journalDatabase.fragmentPage("day", { offset, limit })
          : {
              fragments: Object.fromEntries(Object.entries(
                await this.#journalDatabase.fragments("day"),
              ).slice(offset, offset + limit)),
              nextOffset: null,
            };
        json(response, 200, {
          days: page.fragments,
          nextOffset: page.nextOffset,
          version: journal.version,
        }, method, {
          acceptEncoding: request.headers["accept-encoding"],
        });
      } catch (error) {
        json(response, 503, { error: `Журнал недоступен: ${error.message}` }, method);
      }
      return;
    }
    if (url.pathname === "/api/journal/day" || url.pathname === "/api/journal/turn") {
      if (!await this.#authorize(request, response)) return;
      try {
        const journal = await this.#journalMetadata();
        const requestedVersion = String(url.searchParams.get("version") ?? "");
        if (requestedVersion && requestedVersion !== journal.version) {
          json(response, 409, { error: "Журнал обновился.", version: journal.version }, method);
          return;
        }
        const key = url.pathname.endsWith("/day")
          ? String(url.searchParams.get("date") ?? "")
          : String(url.searchParams.get("id") ?? "");
        const html = await this.#journalDatabase.fragment(
          url.pathname.endsWith("/day") ? "day" : "turn",
          key,
        );
        if (typeof html !== "string") {
          json(response, 404, { error: "Фрагмент журнала не найден." }, method);
          return;
        }
        json(response, 200, { html, version: journal.version }, method, {
          acceptEncoding: request.headers["accept-encoding"],
        });
      } catch (error) {
        json(response, 503, { error: `Журнал недоступен: ${error.message}` }, method);
      }
      return;
    }
    if (url.pathname === "/api/journal/turns") {
      if (!await this.#authorize(request, response)) return;
      try {
        await this.#ensureJournalProjectionCurrent();
        const requestedVersion = String(url.searchParams.get("version") ?? "");
        const page = await this.#journalDatabase.turnPage({
          expectedVersion: requestedVersion,
          profileMode: url.searchParams.get("profileMode"),
          workspaceId: url.searchParams.get("workspaceId"),
          streamId: url.searchParams.get("streamId"),
          provider: url.searchParams.get("provider"),
          threadId: url.searchParams.get("threadId"),
          fromMs: url.searchParams.get("fromMs"),
          toMs: url.searchParams.get("toMs"),
          offset: url.searchParams.get("offset"),
          limit: url.searchParams.get("limit"),
        });
        if (page.conflict) {
          json(response, 409, { error: "Журнал обновился.", version: page.version }, method);
          return;
        }
        json(response, 200, page, method, {
          acceptEncoding: request.headers["accept-encoding"],
        });
      } catch (error) {
        json(response, 503, { error: `Журнал недоступен: ${error.message}` }, method);
      }
      return;
    }
    if (url.pathname === "/events") {
      if (!await this.#authorize(request, response)) return;
      if (method === "HEAD") {
        send(response, 200, "text/event-stream; charset=utf-8", "", method);
        return;
      }
      response.writeHead(200, {
        ...responseHeaders("text/event-stream; charset=utf-8"),
        Connection: "keep-alive",
      });
      response.write("retry: 1500\n\n");
      this.#writeEvent(response, "ready", { connectedAt: new Date().toISOString() });
      this.#clients.add(response);
      request.on("close", () => this.#clients.delete(response));
      return;
    }
    const timing = readTiming("static");
    const bundle = () => this.#activeAssetBundle();
    const assetBundle = timing ? await timing.measure("http-asset-binding", bundle) : await bundle();
    const descriptor = this.#staticDescriptor(url.pathname, assetBundle);
    if (!descriptor) {
      send(response, 404, "text/plain; charset=utf-8", "Not Found\n", method);
      return;
    }
    const telegramRuntime = this.#telegramRuntimeAllowed(request);
    try {
      const styleNonce = url.pathname === "/" ? randomBytes(18).toString("base64") : "";
      const read = () => this.#staticBody(url.pathname, assetBundle, { nonce: styleNonce });
      const body = timing ? await timing.measure("http-asset-read", read) : await read();
      const frameHeaders = url.pathname === "/visualization-frame.html" ? {
        "Content-Security-Policy": loopbackRequest(request)
          ? "frame-ancestors 'self' vscode-webview: vscode-file:"
          : "frame-ancestors 'self'",
      } : undefined;
      send(
        response,
        200,
        descriptor.contentType,
        url.pathname === "/" && !telegramRuntime ? withoutTelegramRuntime(body) : body,
        method,
        {
          crossOrigin: url.searchParams.has("v"),
          immutable: descriptor.immutable || url.searchParams.has("v"),
          telegramRuntime,
          styleNonce,
          externalImages: url.pathname === "/",
          localWindow: url.pathname === "/" && !this.#requireTelegramAuth && loopbackRequest(request) && Boolean(this.#openLocalWindow),
          headers: frameHeaders,
        },
      );
    } catch (error) {
      send(response, 500, "text/plain; charset=utf-8", `Cannot load Mini App: ${error.message}\n`, method);
    }
  }

  async start() {
    if (this.#closePromise) await this.#closePromise;
    if (this.#server) {
      if (this.#startupOnly && this.#runtimeConfigured) {
        await this.#prepareAttachmentUploads();
        this.#subscribeRuntime();
        this.#startupOnly = false;
      }
      return this.address();
    }
    if (this.#runtimeConfigured) await this.#prepareAttachmentUploads();
    const server = createServer((request, response) => {
      const transportReceivedAtMs = Date.now();
      const transportReceivedAtMonotonicMs = performance.now();
      const handling = this.#handle(request, response, transportReceivedAtMs, transportReceivedAtMonotonicMs).catch((error) => {
        this.#reportUnexpected(error, "request");
        if (!response.headersSent) {
          send(response, 500, "text/plain; charset=utf-8", `Mini App error: ${error.message}\n`);
        } else {
          response.destroy(error);
        }
      });
      this.#activeHandlers.add(handling);
      void handling.finally(() => this.#activeHandlers.delete(handling));
    });
    server.headersTimeout = 15_000;
    server.requestTimeout = 30_000;
    server.keepAliveTimeout = 5_000;
    server.maxRequestsPerSocket = 100;
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.#port, this.#host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.#server = server;
    if (this.#runtimeConfigured) {
      this.#subscribeRuntime();
      this.#startupOnly = false;
    }
    return this.address();
  }

  async #prepareAttachmentUploads() {
    if (!this.#attachmentUploads && this.#attachmentDirectory) {
      const lease = await acquireAttachmentUploadService({ attachmentDirectory: this.#attachmentDirectory, limits: this.#attachmentUploadLimits });
      this.#attachmentUploads = lease.service;
      this.#releaseAttachmentUploads = lease.release;
    }
  }

  #subscribeRuntime() {
    this.#unsubscribeJournal = this.#journalDatabase.subscribe(() => {
      this.#journalCache = null;
      this.#scheduleChange();
    });
    this.#heartbeatTimer = setInterval(() => {
      for (const response of this.#clients) response.write(": heartbeat\n\n");
    }, HEARTBEAT_INTERVAL_MS);
    this.#heartbeatTimer.unref?.();
  }

  address() {
    const address = this.#server?.address();
    if (!address || typeof address === "string") return null;
    const host = address.address.includes(":") ? `[${address.address}]` : address.address;
    return {
      host: address.address,
      port: address.port,
      url: `http://${host}:${address.port}/`,
    };
  }

  async close() {
    if (this.#closePromise) return this.#closePromise;
    const server = this.#server;
    if (!server) {
      await this.#releaseAttachmentUploads?.();
      this.#attachmentUploads = null;
      this.#releaseAttachmentUploads = null;
      return;
    }
    this.#server = null;
    this.#closePromise = (async () => {
      if (this.#changeTimer) clearTimeout(this.#changeTimer);
      this.#changeTimer = null;
      if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
      this.#unsubscribeJournal?.();
      this.#unsubscribeJournal = null;
      for (const response of this.#clients) response.end();
      this.#clients.clear();
      if (server.listening) {
        await new Promise((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
        });
      }
      const activeHandlers = [...this.#activeHandlers];
      if (activeHandlers.length > 0 && this.#handlerCloseTimeoutMs > 0) {
        let handlerCloseTimer;
        await Promise.race([
          Promise.allSettled(activeHandlers),
          new Promise((resolve) => {
            handlerCloseTimer = setTimeout(resolve, this.#handlerCloseTimeoutMs);
          }),
        ]).finally(() => clearTimeout(handlerCloseTimer));
      }
      for (const handling of activeHandlers) this.#activeHandlers.delete(handling);
      await this.#releaseAttachmentUploads?.();
      this.#attachmentUploads = null;
      this.#releaseAttachmentUploads = null;
      if (this.#ownsJournalDatabase) this.#journalDatabase.close();
    })();
    try {
      await this.#closePromise;
    } finally {
      this.#closePromise = null;
    }
  }

  #reportUnexpected(error, action) {
    try {
      this.#reportUnexpectedError?.(error, {
        surface: "web",
        kind: "control",
        component: "mini-app-server",
        action,
      });
    } catch {}
  }
}

function vscodeWebviewCorsOrigin(request, enabled) {
  const origin = String(request.headers.origin ?? "").trim();
  return enabled && VSCODE_WEBVIEW_ORIGIN.test(origin) ? origin : "";
}

function applyVscodeWebviewCors(request, response, enabled) {
  const origin = vscodeWebviewCorsOrigin(request, enabled);
  if (!origin) return false;
  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Access-Control-Expose-Headers", "Content-Type, ETag, Server-Timing, X-Agent-Hub-Upload-Request-Id");
  response.setHeader("Vary", "Origin");
  return true;
}
