import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createHash, createHmac, randomUUID } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { journalPublicationIdentity, MINI_APP_SYNC_PROTOCOL } from "../../domain/mini-app-sync-payload.mjs";
import { captureBackgroundUpload } from "../../infrastructure/process/mini-app-sync-worker-client.mjs";
import { BackgroundUploadBudget } from "./background-upload-budget.mjs";
import { attachmentUploadLimits } from "../../domain/attachment-upload-policy.mjs";
import { downloadChunkedAttachment, readAttachmentResponse } from "./chunked-attachment-download.mjs";
import { publishChunkedAttachmentView } from "./chunked-attachment-view.mjs";
import { compressedJournalChunks, JournalPublicationWorker } from "./journal-publication.mjs";
export { compressedJournalChunks } from "./journal-publication.mjs";

import { JournalDatabase } from "../../infrastructure/persistence/journal-database.mjs";
import {
  attachmentContentType,
  attachmentIsImage,
  attachmentMetadataFromId,
  createAttachmentStorageName,
  imageMatchesContentType,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
} from "../../domain/attachment-files.mjs";
import {
  DurableCommandReceipts,
  DurableCommandRetryableError,
  commandFingerprint,
} from "../../infrastructure/persistence/durable-command-receipts.mjs";
import { PersistentDeliveryOutbox } from "../../infrastructure/persistence/delivery-outbox.mjs";
import {
  BoundedPollingBackoff,
  retryAfterMilliseconds,
} from "./remote-polling-policy.mjs";
import {
  RemoteControlWakeChannel,
  REMOTE_CONTROL_WAKE_FALLBACK_MS,
  REMOTE_CONTROL_WAKE_PROTOCOL,
  remoteControlWakeUrl,
} from "./remote-control-wake-channel.mjs";

const DEFAULT_TIMEOUT_MS = 15_000;
const LEGACY_STATUS_RECHECK_MS = 60_000;
const LEGACY_SNAPSHOT_BODY_BYTES = 1024 * 1024;
const ATTACHMENT_TIMEOUT_MS = 60_000;
const DEFAULT_CONTROL_POLL_MS = 1_000;
const MAX_CONTROL_RETRY_MS = 60_000;
const DEFAULT_SNAPSHOT_REFRESH_MS = 2_000;
const MAX_CONTROL_RESULT_BYTES = 1024 * 1024;
const MAX_CONTROL_ERROR_CHARS = 4_096;
const JOURNAL_RETRY_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;
const JOURNAL_RETRY_ARCHIVE_TTL_MS = 5 * 60_000;
const MAX_ATTACHMENTS_PER_COMMAND = MAX_MESSAGE_ATTACHMENTS;
const REMOTE_ATTACHMENT_PREFIX = "remote-attachment:";
const CONTROL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const VOICE_RECORDING_ACTIONS = new Set(["voice-dictation-start", "voice-dictation-chunk", "voice-dictation-finish"]);
const CONTROL_ACTIONS = new Set([
  ...VOICE_RECORDING_ACTIONS, "voice-dictation-package",
  "connect-github-account",
  "poll-github-account-login",
  "cancel-github-account-login",
  "github-browser-session",
  "disconnect-github-account",
  "snapshot",
  "task-history",
  "rate-limit-history",
  "usage-history",
  "workspace-message-search",
  "mark-task-read",
  "workspace-message-open",
  "open-task",
  "open-turn",
  "select-task",
  "send-message",
  "submit-bug-report",
  "new-task",
  "rotate-stream",
  "update-setting",
  "rename-task",
  "archive-task",
  "archive-stream",
  "task-diff",
  "board-task-read",
  "board-task-diff",
  "cancel-run",
  "resolve-approval",
  "deferred-input",
  "status-details",
  "speak-last-answer",
  "restart-server",
  "retry-startup",
  "compact-context",
  "open-attachment",
  "trusted-devices",
  "create-device-pairing",
  "revoke-device",
  "message-pin-set",
  "message-pins-clear",
  "board-task-attachment-add",
]);
const CONTROL_SOURCES = new Set(["telegram-mini-app", "trusted-device", "shared-dashboard-bot"]);

export function signMiniAppSync(body, secret, timestamp = Math.trunc(Date.now() / 1_000)) {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  const signature = createHmac("sha256", secret)
    .update(`${timestamp}\n${bodyHash}`)
    .digest("hex");
  return { timestamp, signature };
}

export function signMiniAppSyncChunk({
  body,
  secret,
  syncId,
  index,
  count,
  encoding,
  version,
  updatedAt,
  kind = "",
  baseSyncId = null,
  timestamp = Math.trunc(Date.now() / 1_000),
}) {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  const signature = createHmac("sha256", secret)
    .update([
      timestamp,
      syncId,
      index,
      count,
      encoding,
      version,
      updatedAt,
      bodyHash,
      ...(kind ? [kind] : []),
      ...(baseSyncId !== null ? [baseSyncId] : []),
    ].join("\n"))
    .digest("hex");
  return { timestamp, signature };
}

export function signMiniAppControlRequest({
  body,
  secret,
  method = "POST",
  pathname,
  timestamp = Math.trunc(Date.now() / 1_000),
}) {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  const signature = createHmac("sha256", secret)
    .update([timestamp, method.toUpperCase(), pathname, bodyHash].join("\n"))
    .digest("hex");
  return { timestamp, signature };
}

export async function journalSyncPayload(journalDatabase) {
  const payload = await journalDatabase?.snapshot?.();
  if (!payload) throw new Error("Agent Hub journal snapshot is unavailable");
  return payload;
}

function journalRetryArchiveKey(payload) {
  if (!payload?.version || !payload.updatedAt || !Number.isSafeInteger(payload.revision) || payload.revision < 0) return "";
  return JSON.stringify([payload.version, payload.updatedAt, payload.revision]);
}

function usesDictationProfile(command) {
  return command?.action === "voice-dictation-finish"
    || (command?.action === "voice-dictation-package" && command.params?.download != null);
}

export class MiniAppPublisher {
  #journalDatabase;
  #ownsJournalDatabase;
  #journalPublication;
  #recordCommandTrace;
  #publicUrl;
  #syncSecretFile;
  #retryMs;
  #refreshMs;
  #fetch;
  #logger;
  #onPublished;
  #controlHandler;
  #snapshotUserIds;
  #snapshotRefreshMs;
  #snapshotVersions = new Map();
  #controlPollMs;
  #controlBackoff;
  #controlWakeChannel;
  #controlBatchSize;
  #attachmentDirectory;
  #unsubscribeJournal = null;
  #refreshTimer = null;
  #snapshotRefreshTimer = null;
  #snapshotDebounceTimer = null;
  #controlTimer = null;
  #controlDelayResolve = null;
  #controlLoop = null;
  #controlAbortController = null;
  #syncAbortController = null;
  #snapshotAbortController = null;
  #retryTimer = null;
  #debounceTimer = null;
  #syncing = null;
  #snapshotSyncing = null;
  #controlPolling = null;
  #liveSnapshotCommands = new Map();
  #voiceDictationCommands = new Map();
  #liveSnapshotAbortController = new AbortController();
  #controlReceipts;
  #controlResultOutbox;
  #lastControlDeliveryError = null;
  #controlReconciler;
  #afterControlEffect;
  #onControlResultDelivered;
  #pending = false;
  #snapshotPending = false;
  #published = false;
  #journalRetryArchive = null;
  #journalRetryArchiveTimer = null;
  #closed = false;
  #backgroundBudget;
  #backgroundEnabled;
  #started = false;
  #legacyReceiverUntil = 0;
  #backgroundStateFile;
  #backgroundState = null;
  #backgroundStateRead = null;
  #backgroundStateWrites = Promise.resolve();
  #backgroundRetry = new Map();
  #snapshotRemote = new Map();
  #pendingJournalUpload = null;

  constructor({
    journalDatabase = null,
    journalDatabaseFile = null,
    dataDirectory = null,
    publicUrl,
    syncSecretFile,
    retrySeconds = 15,
    backgroundUploadBytesPerSecond = 64 * 1024,
    backgroundBudget = null,
    backgroundSyncEnabled = false,
    refreshSeconds = 60,
    fetchImpl = globalThis.fetch,
    logger = console,
    random = Math.random,
    onPublished = null,
    controlHandler = null,
    snapshotUserIds = [],
    snapshotRefreshSeconds = DEFAULT_SNAPSHOT_REFRESH_MS / 1_000,
    controlPollSeconds = DEFAULT_CONTROL_POLL_MS / 1_000,
    wakeFallbackSeconds = REMOTE_CONTROL_WAKE_FALLBACK_MS / 1_000,
    webSocketFactory = (url) => new globalThis.WebSocket(url),
    controlBatchSize = 10,
    attachmentDirectory = null,
    controlReceiptFile = null,
    controlResultOutboxDirectory = null,
    controlReconciler = null,
    afterControlEffect = null,
    onControlResultDelivered = null,
    recordCommandTrace = null,
  }) {
    this.#journalDatabase = journalDatabase
      ?? (journalDatabaseFile ? new JournalDatabase(journalDatabaseFile) : null);
    this.#ownsJournalDatabase = Boolean(!journalDatabase && journalDatabaseFile);
    this.#journalPublication = journalDatabaseFile ? new JournalPublicationWorker(journalDatabaseFile) : null;
    this.#recordCommandTrace = typeof recordCommandTrace === "function" ? recordCommandTrace : null;
    this.#backgroundBudget = backgroundBudget ?? new BackgroundUploadBudget({ bytesPerSecond: backgroundUploadBytesPerSecond });
    this.#backgroundEnabled = backgroundSyncEnabled === true;
    this.#publicUrl = String(publicUrl).replace(/\/+$/u, "");
    this.#syncSecretFile = path.resolve(syncSecretFile);
    this.#retryMs = Number(retrySeconds) * 1_000;
    this.#refreshMs = Number(refreshSeconds) * 1_000;
    this.#fetch = fetchImpl;
    this.#logger = logger;
    this.#onPublished = onPublished;
    this.#controlHandler = typeof controlHandler === "function" ? controlHandler : null;
    this.#snapshotUserIds = [...new Set([...snapshotUserIds]
      .map((value) => String(value).trim())
      .filter(Boolean))];
    this.#snapshotRefreshMs = Math.max(
      1_000,
      Number(snapshotRefreshSeconds) * 1_000 || DEFAULT_SNAPSHOT_REFRESH_MS,
    );
    this.#controlPollMs = Math.max(500, Number(controlPollSeconds) * 1_000 || DEFAULT_CONTROL_POLL_MS);
    this.#controlBackoff = new BoundedPollingBackoff({
      baseMs: this.#controlPollMs,
      maxMs: MAX_CONTROL_RETRY_MS,
      random,
    });
    this.#controlBatchSize = Math.min(20, Math.max(1, Math.trunc(Number(controlBatchSize) || 10)));
    this.#attachmentDirectory = attachmentDirectory ? path.resolve(attachmentDirectory) : null;
    const storageDirectory = dataDirectory
      ? path.resolve(dataDirectory)
      : journalDatabaseFile
        ? path.dirname(path.resolve(journalDatabaseFile))
        : path.dirname(this.#syncSecretFile);
    this.#backgroundStateFile = path.join(storageDirectory,
      `mini-app-sync-${createHash("sha256").update(this.#publicUrl).digest("hex").slice(0, 16)}.json`);
    const resolvedControlReceiptFile = controlReceiptFile
      ?? path.join(storageDirectory, ".mini-app-control-receipts.json");
    this.#controlReceipts = new DurableCommandReceipts({ file: resolvedControlReceiptFile });
    this.#controlResultOutbox = new PersistentDeliveryOutbox({
      directoryPath: controlResultOutboxDirectory
        ?? path.join(path.dirname(resolvedControlReceiptFile), ".mini-app-control-result-outbox"),
      // Keep the delivery item until both journals are retired. A crash after
      // the Worker accepts the result therefore replays an idempotent result
      // post instead of permanently stranding a completed receipt.
      deliver: async (_method, payload) => {
        try {
          const secret = await this.#secret();
          const result = await this.#signedControlRequest("/api/control/result", payload, secret);
          await this.#onControlResultDelivered?.(payload);
          await this.#controlReceipts.forget(payload.id);
          return result;
        } catch (error) {
          const retryableError = error instanceof Error ? error : new Error(String(error));
          this.#lastControlDeliveryError = retryableError;
          retryableError.retryable = true;
          throw retryableError;
        }
      },
      maxItems: 500,
      // `pollControl` already supplies the bounded retry cadence. Retrying on
      // its next pass preserves prompt control-result delivery without a
      // second, unrelated backoff schedule.
      retryDelay: () => 0,
    });
    this.#controlReconciler = typeof controlReconciler === "function" ? controlReconciler : null;
    this.#afterControlEffect = typeof afterControlEffect === "function" ? afterControlEffect : null;
    this.#onControlResultDelivered = typeof onControlResultDelivered === "function"
      ? onControlResultDelivered
      : null;
    this.#controlWakeChannel = new RemoteControlWakeChannel({
      createUrl: async () => remoteControlWakeUrl({
        publicUrl: this.#publicUrl,
        pathname: "/api/control/wake",
        secret: await this.#secret(),
      }),
      createSocket: webSocketFactory,
      fallbackMs: Math.max(1_000, Number(wakeFallbackSeconds) * 1_000 || REMOTE_CONTROL_WAKE_FALLBACK_MS),
      logger,
    });
  }

  async #secret() {
    const secret = (await readFile(this.#syncSecretFile, "utf8")).trim();
    if (secret.length < 32) throw new Error("Mini App Worker sync secret must contain at least 32 characters");
    return secret;
  }

  #scheduleRetry() {
    if (!this.#canSync() || !this.#backgroundRetry.size) return false;
    clearTimeout(this.#retryTimer);
    const next = Math.min(...[...this.#backgroundRetry.values()].map(({ next }) => next));
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      void Promise.allSettled([this.sync(), this.syncSnapshots()]);
    }, Math.max(1, next - Date.now()));
    this.#retryTimer.unref?.();
    return true;
  }

  #clearJournalRetryArchive() {
    clearTimeout(this.#journalRetryArchiveTimer);
    this.#journalRetryArchiveTimer = null;
    this.#journalRetryArchive = null;
  }

  #rememberJournalRetryArchive(key, prepared) {
    const compressedBytes = prepared.measurements.compressedBytes;
    if (this.#closed || !key || journalRetryArchiveKey(prepared) !== key
        || compressedBytes > JOURNAL_RETRY_ARCHIVE_MAX_BYTES) return;
    const { syncId, chunks, version, updatedAt } = prepared;
    this.#journalRetryArchive = { key, compressedBytes, payload: { syncId, chunks, version, updatedAt },
      expiresAt: performance.now() + JOURNAL_RETRY_ARCHIVE_TTL_MS };
    // Chunks are views of one gzip buffer. The timer never extends on reuse.
    this.#journalRetryArchiveTimer = setTimeout(() => this.#clearJournalRetryArchive(), JOURNAL_RETRY_ARCHIVE_TTL_MS);
    this.#journalRetryArchiveTimer.unref?.();
  }

  #journalTrace(phase, attempt) {
    const operationSpanId = randomUUID();
    const startedAtMs = Date.now();
    const startedAt = performance.now();
    return (outcome, metadata = {}) => {
      try {
        this.#recordCommandTrace?.({
          commandId: attempt.commandId, stage: `journal-publication-${phase}`, outcome,
          transport: "server-runtime", monotonicDurationMs: performance.now() - startedAt,
          metadata: { operationSpanId, startedAtMs, publicationAttemptId: attempt.id, ...metadata },
        })?.catch?.(() => {});
      } catch { /* Diagnostics cannot change publication or retry outcomes. */ }
    };
  }

  #scheduleChange() {
    if (!this.#canSync()) return;
    clearTimeout(this.#debounceTimer);
    this.#debounceTimer = setTimeout(() => void this.sync().catch(() => {}), 250);
    this.#debounceTimer.unref?.();
  }

  #scheduleSnapshotChange() {
    if (!this.#canSync() || !this.#snapshotUserIds.length) return;
    clearTimeout(this.#snapshotDebounceTimer);
    this.#snapshotDebounceTimer = setTimeout(() => void this.syncSnapshots().catch(() => {}), 250);
    this.#snapshotDebounceTimer.unref?.();
  }

  async #signedControlFetch(pathname, payload, secret, {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal = null,
  } = {}) {
    const body = JSON.stringify(payload);
    const { timestamp, signature } = signMiniAppControlRequest({
      body,
      secret,
      pathname,
    });
    const response = await this.#fetch(`${this.#publicUrl}${pathname}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-Hub-Timestamp": String(timestamp),
        "X-Agent-Hub-Signature": signature,
      },
      body,
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const result = await response.clone().json().catch(() => ({}));
      const error = new Error(
        `Mini App Worker control request ${pathname} failed with HTTP ${response.status}`
        + `${result?.error ? `: ${result.error}` : ""}`,
      );
      error.status = response.status;
      error.code = String(result?.code ?? "");
      error.retryAfterMs = retryAfterMilliseconds(response.headers.get("Retry-After"));
      throw error;
    }
    return response;
  }

  async #signedControlRequest(pathname, payload, secret, options = {}) {
    return (await this.#signedControlFetch(pathname, payload, secret, options)).json();
  }

  async #publicDeviceRequest(pathname, payload) {
    const response = await this.#fetch(`${this.#publicUrl}${pathname}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(String(result?.error ?? `Mini App Worker device request failed with HTTP ${response.status}`));
    }
    return result;
  }

  async createDevicePairing(userId, { code = "", timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const secret = await this.#secret();
    const payload = { userId: String(userId) };
    if (code) payload.code = String(code);
    return this.#signedControlRequest("/api/device/pairing", payload, secret, { timeoutMs });
  }

  async trustedDevices(userId, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const secret = await this.#secret();
    return this.#signedControlRequest(
      "/api/device/list",
      { userId: String(userId) },
      secret,
      { timeoutMs },
    );
  }

  async revokeDevice(userId, deviceId, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const secret = await this.#secret();
    return this.#signedControlRequest("/api/device/revoke", {
      userId: String(userId),
      deviceId: String(deviceId),
    }, secret, { timeoutMs });
  }

  pairDevice(payload) {
    return this.#publicDeviceRequest("/api/device/pair", payload);
  }

  createDeviceChallenge(payload) {
    return this.#publicDeviceRequest("/api/device/challenge", payload);
  }

  createDeviceSession(payload) {
    return this.#publicDeviceRequest("/api/device/session", payload);
  }

  async resolveDeviceSession(token) {
    const secret = await this.#secret();
    return this.#signedControlRequest("/api/device/session/resolve", { token: String(token) }, secret);
  }

  async importDevices(userId, devices, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const secret = await this.#secret();
    return this.#signedControlRequest("/api/device/import", {
      userId: String(userId),
      devices,
    }, secret, { timeoutMs });
  }

  async deleteDevices(userId, deviceIds) {
    const secret = await this.#secret();
    return this.#signedControlRequest("/api/device/delete", {
      userId: String(userId),
      deviceIds,
    }, secret);
  }

  async publishAttachmentView(userId, file) {
    if (!this.#attachmentDirectory) throw new Error("Remote attachment storage is not configured");
    const target = path.resolve(String(file ?? ""));
    const relative = path.relative(this.#attachmentDirectory, target);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error("Attachment is outside the configured storage");
    }
    const metadata = attachmentMetadataFromId(path.basename(target));
    if (!metadata) throw new Error("Unsupported attachment identifier");
    const contentType = metadata.type;
    const info = await stat(target);
    if (!info.isFile() || info.size < 1 || info.size > attachmentUploadLimits().maxBytes) {
      throw new Error("Attachment is missing or too large");
    }
    if (info.size > MAX_ATTACHMENT_BYTES) {
      const secret = await this.#secret();
      return publishChunkedAttachmentView({ file: target, metadata, userId, limits: attachmentUploadLimits(),
        request: payload => this.#signedControlRequest("/api/control/attachment-upload", payload, secret,
          { timeoutMs: ATTACHMENT_TIMEOUT_MS }),
      });
    }
    const body = await readFile(target);
    if (
      body.length < 1
      || body.length > MAX_ATTACHMENT_BYTES
      || (attachmentIsImage(contentType) && !imageMatchesContentType(body, contentType))
    ) {
      throw new Error("Attachment is missing, damaged or too large");
    }
    const pathname = "/api/control/attachment/view/push";
    const id = randomUUID().toLowerCase();
    const secret = await this.#secret();
    const bodyHash = createHash("sha256").update(body).digest("hex");
    const { timestamp, signature } = signMiniAppControlRequest({ body, secret, pathname });
    const response = await this.#fetch(`${this.#publicUrl}${pathname}`, {
      method: "POST",
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(body.length),
        "X-Agent-Hub-Timestamp": String(timestamp),
        "X-Agent-Hub-Signature": signature,
        "X-Agent-Hub-User-Id": String(userId),
        "X-Agent-Hub-Attachment-Id": id,
        "X-Agent-Hub-Attachment-Hash": bodyHash,
        "X-Agent-Hub-File-Name": encodeURIComponent(metadata.name),
      },
      body,
      signal: AbortSignal.timeout(ATTACHMENT_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Mini App Worker attachment view failed with HTTP ${response.status}`);
    }
    const result = await response.json();
    return {
      id,
      name: metadata.name,
      type: contentType,
      expiresAt: result.expiresAt,
    };
  }

  async #flushControlResults() {
    this.#lastControlDeliveryError = null;
    await this.#controlResultOutbox.flush({ limit: this.#controlBatchSize });
    if (this.#lastControlDeliveryError) throw this.#lastControlDeliveryError;
  }

  async #queueControlResult(payload) {
    await this.#controlResultOutbox.enqueue({
      method: "control-result",
      body: payload,
      // A command has exactly one terminal outcome. This also makes an
      // in-process retry replace its old delivery record rather than grow the
      // outbox.
      supersedeKey: `control-result:${payload.id}`,
    });
  }

  #validateRemoteCommand(command) {
    const id = String(command?.id ?? "").trim();
    const userId = String(command?.userId ?? "").trim();
    const action = String(command?.action ?? "").trim();
    const source = String(command?.source ?? "telegram-mini-app").trim();
    const params = command?.params ?? {};
    if (!id || !userId || !CONTROL_ACTIONS.has(action) || !CONTROL_SOURCES.has(source) || params === null || typeof params !== "object" || Array.isArray(params)) {
      throw new Error("Mini App Worker returned an invalid control command");
    }
    let deviceId;
    if (VOICE_RECORDING_ACTIONS.has(action)) {
      // Older pull responses omitted the source even for trusted device commands.
      if (source === "trusted-device" && CONTROL_ID_PATTERN.test(String(command.deviceId ?? ""))) {
        deviceId = String(command.deviceId);
      } else if (command.source !== "telegram-mini-app" || command.deviceId != null) {
        throw new Error("Worker не передал подтверждённый источник диктовки.");
      }
    }
    const attachments = params.attachments ?? [];
    if (
      (Object.hasOwn(params, "attachments") && !Array.isArray(attachments))
      || attachments.length > MAX_ATTACHMENTS_PER_COMMAND
      || (attachments.length && !["send-message", "submit-bug-report", "board-task-attachment-add"].includes(action))
      || attachments.some((reference) => {
        const value = String(reference ?? "").toLowerCase();
        return !value.startsWith(REMOTE_ATTACHMENT_PREFIX)
          || !CONTROL_ID_PATTERN.test(value.slice(REMOTE_ATTACHMENT_PREFIX.length));
      })
    ) {
      throw new Error("Mini App Worker returned invalid remote attachments");
    }
    return { id, userId, action, source, params, deviceId };
  }

  async #downloadRemoteAttachment(reference, command, secret) {
    if (!this.#attachmentDirectory) throw new Error("Remote attachment storage is not configured");
    const id = String(reference).toLowerCase().slice(REMOTE_ATTACHMENT_PREFIX.length);
    const response = await this.#signedControlFetch(
      "/api/control/attachment/pull",
      {
        id,
        userId: command.userId,
        commandId: command.id,
        mode: "manifest",
        page: 0,
      },
      secret,
      { timeoutMs: ATTACHMENT_TIMEOUT_MS },
    );
    if (String(response.headers.get("Content-Type") ?? "").toLowerCase().includes("application/json")) {
      return downloadChunkedAttachment({
        firstResponse: response, id, commandId: command.id, directory: this.#attachmentDirectory,
        maxBytes: attachmentUploadLimits().maxBytes,
        request: (mode) => this.#signedControlFetch("/api/control/attachment/pull", {
          id, userId: command.userId, commandId: command.id, ...mode,
        }, secret, { timeoutMs: ATTACHMENT_TIMEOUT_MS }),
      });
    }
    const encodedName = String(response.headers.get("X-Agent-Hub-File-Name") ?? "").trim();
    const advertisedType = String(response.headers.get("Content-Type") ?? "").split(";", 1)[0].trim().toLowerCase();
    const legacyImageExtension = new Map([
      ["image/png", ".png"],
      ["image/jpeg", ".jpg"],
      ["image/webp", ".webp"],
      ["image/gif", ".gif"],
      ["image/bmp", ".bmp"],
    ]).get(advertisedType) ?? "";
    let originalName = `attachment${legacyImageExtension || ".bin"}`;
    try {
      if (encodedName) originalName = decodeURIComponent(encodedName);
    } catch {
      throw new Error("Mini App Worker returned invalid attachment metadata");
    }
    const contentType = attachmentContentType(originalName, response.headers.get("Content-Type"));
    const expectedHash = String(response.headers.get("X-Agent-Hub-Attachment-Hash") ?? "").toLowerCase();
    const advertisedLength = Number(response.headers.get("Content-Length"));
    if (
      !/^[a-f0-9]{64}$/u.test(expectedHash)
      || (Number.isFinite(advertisedLength) && advertisedLength > MAX_ATTACHMENT_BYTES)
    ) {
      throw new Error("Mini App Worker returned invalid attachment metadata");
    }
    const body = await readAttachmentResponse(response, MAX_ATTACHMENT_BYTES, ATTACHMENT_TIMEOUT_MS);
    if (
      body.length < 1
      || body.length > MAX_ATTACHMENT_BYTES
      || (attachmentIsImage(contentType) && !imageMatchesContentType(body, contentType))
      || createHash("sha256").update(body).digest("hex") !== expectedHash
    ) {
      throw new Error("Mini App Worker returned a damaged attachment");
    }
    await mkdir(this.#attachmentDirectory, { recursive: true });
    const target = path.join(
      this.#attachmentDirectory,
      createAttachmentStorageName(originalName, `${command.id}-${id}`),
    );
    try {
      const existing = await readFile(target);
      if (createHash("sha256").update(existing).digest("hex") !== expectedHash) {
        throw new Error("Local attachment id conflict");
      }
      return target;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const temporary = path.join(this.#attachmentDirectory, `.${id}-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, body, { flag: "wx", mode: 0o600 });
      await rename(temporary, target);
    } finally {
      await unlink(temporary).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      });
    }
    return target;
  }

  async #prepareRemoteCommand(command, secret) {
    const attachments = command.params.attachments ?? [];
    if (!attachments.length) return command;
    const localAttachments = [];
    for (const reference of attachments) {
      // These final files belong to this exact command and may already be in
      // accepted history on a retry. Only the downloader's private partial is
      // disposable; failure of a later file cannot revoke an earlier one.
      localAttachments.push(await this.#downloadRemoteAttachment(reference, command, secret));
    }
    return {
      ...command,
      params: {
        ...command.params,
        attachments: localAttachments,
      },
    };
  }

  async #handleControlCommand(rawCommand, secret, { liveSnapshotSignal, liveSnapshotBusy = false } = {}) {
    let command;
    try {
      command = this.#validateRemoteCommand(rawCommand);
      command = await this.#prepareRemoteCommand(command, secret);
      const context = {
        source: command.source,
        transport: "worker",
        userId: command.userId,
        ...(command.deviceId ? { deviceId: command.deviceId } : {}),
        commandId: command.id,
      };
      let result = await this.#controlReceipts.execute({
        id: command.id,
        fingerprint: commandFingerprint({
          action: command.action,
          params: command.params,
          userId: command.userId,
          ...(command.deviceId ? { deviceId: command.deviceId } : {}),
        }),
        action: command.action,
        effect: async () => {
          if (liveSnapshotBusy) throw new Error("Agent Hub live snapshot delivery is busy");
          liveSnapshotSignal?.throwIfAborted();
          const value = await this.#controlHandler({ action: command.action, params: command.params, context });
          if (liveSnapshotSignal) {
            return this.#deliverLiveSnapshot(value, command, secret, liveSnapshotSignal);
          }
          if (command.action === "snapshot" && command.params.view === "ready-answers-page") return value;
          if (!VOICE_RECORDING_ACTIONS.has(command.action) && command.action !== "voice-dictation-package") {
            await this.#afterControlEffect?.(value, command);
            this.#scheduleSnapshotChange();
          }
          return value;
        },
        // An interrupted Chromium effect retains its original receipt outcome.
        reconcile: this.#controlReconciler && !usesDictationProfile(command)
          ? (receipt) => this.#controlReconciler({ action: command.action, params: command.params, context, receipt })
          : null,
      });
      const serialized = JSON.stringify(result ?? null);
      if (Buffer.byteLength(serialized, "utf8") > MAX_CONTROL_RESULT_BYTES) {
        throw new Error("Agent Hub control result is too large");
      }
      result = JSON.parse(serialized);
      await this.#queueControlResult({
        id: command.id,
        userId: command.userId,
        ok: true,
        result,
      });
    } catch (error) {
      if (error instanceof DurableCommandRetryableError) throw error;
      const id = String(command?.id ?? rawCommand?.id ?? "");
      const userId = String(command?.userId ?? rawCommand?.userId ?? "");
      if (!id || !userId) return { handled: false, deliveryError: null };
      await this.#queueControlResult({
        id,
        userId,
        ok: false,
        error: String(error?.message ?? error ?? "Agent Hub control action failed").slice(0, MAX_CONTROL_ERROR_CHARS),
      });
    }
    let deliveryError = null;
    try {
      await this.#flushControlResults();
      if (this.#controlResultOutbox.size) await this.#flushControlResults();
    } catch (error) {
      deliveryError = error;
    }
    return { handled: true, deliveryError };
  }

  #dispatchControlCommand(command, secret) {
    const dictation = usesDictationProfile(command);
    const liveSnapshot = command?.action === "snapshot" && command.params?.workerSnapshotTransfer === true;
    if (!dictation && !liveSnapshot) {
      return this.#handleControlCommand(command, secret);
    }
    const id = String(command.id ?? "").trim();
    if (!id) return this.#handleControlCommand(command, secret);
    const operations = dictation ? this.#voiceDictationCommands : this.#liveSnapshotCommands;
    if (operations.has(id)) return { handled: true };
    if (operations.size >= this.#controlBatchSize) {
      // Above the local dictation budget the Worker retains the original
      // command and can redeliver it when the lease expires. Keep draining.
      if (dictation) return { handled: true };
      return this.#handleControlCommand(command, secret, { liveSnapshotBusy: true });
    }
    // Both handlers retain the original receipt and outbox while allowing
    // the next pull to take work that can finish independently.
    const options = dictation ? undefined : {
      liveSnapshotSignal: this.#liveSnapshotAbortController.signal,
    };
    const operation = this.#handleControlCommand(command, secret, options).then(({ deliveryError }) => {
      if (deliveryError) throw deliveryError;
    }).catch((error) => {
      if (!this.#closed) {
        this.#logger.warn?.(dictation ? "Mini App voice dictation delivery failed" : "Mini App live snapshot delivery failed", error);
      }
    }).finally(() => operations.delete(id));
    operations.set(id, operation);
    return { handled: true };
  }

  async pollControl() {
    if (this.#closed || !this.#controlHandler) return 0;
    if (this.#controlPolling) return this.#controlPolling;
    const abortController = new AbortController();
    this.#controlAbortController = abortController;
    this.#controlPolling = (async () => {
      const secret = await this.#secret();
      await this.#flushControlResults();
      const response = await this.#signedControlRequest("/api/control/pull", {
        limit: this.#controlBatchSize,
        waitMs: 0,
        transport: REMOTE_CONTROL_WAKE_PROTOCOL,
        liveSnapshotReads: true,
      }, secret, {
        signal: abortController.signal,
        timeoutMs: DEFAULT_TIMEOUT_MS,
      });
      if (!Array.isArray(response?.commands)) throw new Error("Mini App Worker returned an invalid control response");
      let handled = 0;
      let deliveryError = null;
      const outcomes = await Promise.allSettled(
        response.commands.map((command) => this.#dispatchControlCommand(command, secret)),
      );
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") throw outcome.reason;
        if (outcome.value.handled) handled += 1;
        deliveryError ??= outcome.value.deliveryError;
      }
      if (deliveryError) throw deliveryError;
      return handled;
    })();
    try {
      return await this.#controlPolling;
    } finally {
      if (this.#controlAbortController === abortController) this.#controlAbortController = null;
      this.#controlPolling = null;
    }
  }

  async #controlDelay(delayMs) {
    if (delayMs <= 0 || this.#closed) return;
    await new Promise((resolve) => {
      this.#controlDelayResolve = resolve;
      this.#controlTimer = setTimeout(() => {
        this.#controlTimer = null;
        this.#controlDelayResolve = null;
        resolve();
      }, delayMs);
      this.#controlTimer.unref?.();
    });
  }

  async #runControlLoop() {
    while (!this.#closed) {
      let retryDelay = 0;
      try {
        const handled = await this.pollControl();
        const recoveredAttempts = this.#controlBackoff.success();
        if (recoveredAttempts > 0) {
          this.#logger.info?.(`Mini App control polling recovered after ${recoveredAttempts} failed polls.`);
        }
        if (handled === 0) await this.#controlWakeChannel.wait();
      } catch (error) {
        if (this.#closed) break;
        const retry = this.#controlBackoff.failure({ minimumMs: error?.retryAfterMs });
        retryDelay = retry.delayMs;
        this.#logger.warn?.(
          `Mini App control poll failed (attempt ${retry.attempt}, retry in ${retry.delayMs} ms): ${error.message}`,
        );
      }
      if (retryDelay > 0) await this.#controlDelay(retryDelay);
    }
  }

  async #loadBackgroundState() {
    this.#backgroundStateRead ??= readFile(this.#backgroundStateFile, "utf8")
      .then(JSON.parse).catch((error) => {
        if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
        throw error;
      }).then((value) => {
        this.#backgroundState = value?.protocol === MINI_APP_SYNC_PROTOCOL
          ? value : { protocol: MINI_APP_SYNC_PROTOCOL, baseline: null, snapshots: {} };
        return this.#backgroundState;
      });
    return this.#backgroundStateRead;
  }

  async #saveBackgroundState() {
    const body = JSON.stringify(this.#backgroundState);
    const operation = this.#backgroundStateWrites.catch(() => {}).then(async () => {
      await mkdir(path.dirname(this.#backgroundStateFile), { recursive: true });
      const temporary = `${this.#backgroundStateFile}.${randomUUID()}.tmp`;
      try {
        const handle = await open(temporary, "wx");
        try { await handle.writeFile(body, "utf8"); await handle.sync(); } finally { await handle.close(); }
        await rename(temporary, this.#backgroundStateFile);
      }
      finally { await unlink(temporary).catch(() => {}); }
    });
    this.#backgroundStateWrites = operation;
    return operation;
  }

  async #backgroundFetch(route, options, metadata) {
    const operationSpanId = randomUUID();
    const startedAtMs = Date.now();
    const started = performance.now();
    const bodyBytes = Buffer.byteLength(options.body ?? "");
    const record = (outcome, extra = {}) => { try { const pending = this.#recordCommandTrace?.({
      commandId: metadata.commandId ?? (metadata.syncId || `mini-app-background-status:${metadata.kind}`), stage: "background-upload",
      transport: "mini-app-worker", outcome, observedAtMs: Date.now(),
      monotonicDurationMs: performance.now() - started,
      metadata: { operationSpanId, startedAtMs, route, bodyBytes, pid: process.pid,
        releaseId: String(process.env.AGENT_HUB_RELEASE_ID ?? ""), ...metadata, ...extra },
    }); pending?.catch?.(() => {}); } catch {} };
    record("started");
    let waitMs = 0;
    try {
      options.signal?.throwIfAborted();
      waitMs = await this.#backgroundBudget.reserve(bodyBytes, options.signal);
      options.signal?.throwIfAborted();
      const response = await this.#fetch(`${this.#publicUrl}${route}`, {
        ...options, signal: AbortSignal.any([options.signal, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)].filter(Boolean)),
      });
      record(response.ok ? "succeeded" : "failed", { status: response.status, budgetWaitMs: waitMs });
      return response;
    } catch (error) {
      record("failed", { status: 0, budgetWaitMs: waitMs,
        errorCode: error.name === "TimeoutError" ? "timeout" : error.name === "AbortError" ? "aborted" : "transport_error" });
      throw error;
    }
  }

  async #backgroundStatus(kind, syncId, secret, signal, userId = "", commandId) {
    if (Date.now() < this.#legacyReceiverUntil) return null;
    const route = "/api/sync/status";
    const body = JSON.stringify({ kind, syncId, ...(userId ? { userId } : {}) });
    const { timestamp, signature } = signMiniAppControlRequest({ body, secret, pathname: route });
    const response = await this.#backgroundFetch(route, { method: "POST", body, signal,
      headers: { "Content-Type": "application/json", "X-Agent-Hub-Timestamp": String(timestamp),
        "X-Agent-Hub-Signature": signature } }, { syncId, kind, attempt: 0, commandId });
    if ([404, 405].includes(response.status)) {
      this.#legacyReceiverUntil = Date.now() + LEGACY_STATUS_RECHECK_MS;
      return null;
    }
    if (!response.ok) throw Object.assign(new Error(`Background status HTTP ${response.status}`), {
      code: "background_status_failed",
      retryAfterMs: retryAfterMilliseconds(response.headers.get("Retry-After")),
    });
    const status = await response.json();
    if (status.protocol !== MINI_APP_SYNC_PROTOCOL) throw Object.assign(new Error("Receiver upgrade required"), {
      code: "receiver_upgrade_required",
    });
    return status;
  }

  #backgroundMayAttempt(key) { return Date.now() >= (this.#backgroundRetry.get(key)?.next ?? 0); }
  #backgroundFailed(key, error) {
    if (error.code === "background_upload_too_large") {
      this.#backgroundRetry.delete(key);
      this.#logger.warn?.(`Mini App background ${key}: unchanged data exceeds the receiver budget`);
      return { retryScheduled: false };
    }
    const attempts = (this.#backgroundRetry.get(key)?.attempts ?? 0) + 1;
    const delayMs = error.code === "receiver_upgrade_required" ? 3_600_000
      : Math.max(error.retryAfterMs ?? 0, Math.min(900_000, this.#retryMs * 2 ** Math.min(attempts - 1, 6)));
    this.#backgroundRetry.set(key, { attempts, next: Date.now() + delayMs });
    this.#logger.warn?.(`Mini App background ${key.startsWith("snapshot") ? "snapshot" : "journal"}: ${error.code ?? "transport_failed"}; retry after ${delayMs} ms`);
    return { retryScheduled: this.#scheduleRetry(), retryDelayMs: delayMs };
  }

  async #sendBackground(upload, secret, signal, resumeStatus, metrics = null, commandId) {
    const { syncId, kind, version, updatedAt, chunks, baseSyncId = null } = upload;
    if (resumeStatus?.complete === true && resumeStatus.syncId === syncId && resumeStatus.version === version) return;
    const received = new Map((resumeStatus?.received ?? []).map((part) => [part.index, part]));
    const allReceived = chunks.every((bytes, index) => {
      const part = received.get(index);
      return part?.bytes === bytes.length && part.sha256 === createHash("sha256").update(bytes).digest("hex");
    });
    const route = kind === "journal" ? "/api/sync/chunk" : "/api/snapshot/chunk";
    let finalAck = null;
    for (const [index, bytes] of chunks.entries()) {
      const body = Buffer.from(bytes);
      const previous = received.get(index);
      if (previous?.bytes === body.length && previous.sha256 === createHash("sha256").update(body).digest("hex")
        && !(allReceived && index === chunks.length - 1)) continue;
      const { timestamp, signature } = signMiniAppSyncChunk({ body, secret, syncId, index,
        count: chunks.length, encoding: "gzip", version, updatedAt, kind, baseSyncId });
      if (metrics) metrics.chunksAttempted++;
      const response = await this.#backgroundFetch(route, { method: "POST", body, signal, headers: {
        "Content-Type": "application/octet-stream", "X-Agent-Hub-Timestamp": String(timestamp),
        "X-Agent-Hub-Signature": signature, "X-Agent-Hub-Sync-Id": syncId,
        "X-Agent-Hub-Chunk-Index": String(index), "X-Agent-Hub-Chunk-Count": String(chunks.length),
        "X-Agent-Hub-Encoding": "gzip", "X-Agent-Hub-Journal-Version": version,
        "X-Agent-Hub-Journal-Updated-At": updatedAt, "X-Agent-Hub-Sync-Kind": kind,
        ...(baseSyncId !== null ? { "X-Agent-Hub-Sync-Base": baseSyncId } : {}),
      } }, { syncId, kind, commandId, versionHash: createHash("sha256").update(version).digest("hex"),
        chunk: index, count: chunks.length, attempt: (this.#backgroundRetry.get(kind)?.attempts ?? 0) + 1 });
      if (metrics) metrics.httpStatus = response.status;
      if (!response.ok) throw Object.assign(new Error(`Background upload HTTP ${response.status}`), {
        code: response.status === 409 ? "background_base_conflict"
          : response.status === 413 ? "background_upload_too_large" : "background_upload_failed",
        retryAfterMs: retryAfterMilliseconds(response.headers.get("Retry-After")),
      });
      finalAck = await response.json();
      if (metrics) metrics.chunksAcknowledged++;
    }
    if (!(finalAck?.complete === true && finalAck.syncId === syncId && finalAck.version === version)) {
      finalAck = await this.#backgroundStatus(kind, syncId, secret, signal, upload.userId, commandId);
      if (!(finalAck?.complete === true && finalAck.syncId === syncId && finalAck.version === version)) {
        throw Object.assign(new Error("Background publication is not acknowledged"), { code: "background_ack_missing" });
      }
    }
  }

  async #prepareJournalTransfer(state, index, signal, baseSyncId) {
    let payload;
    if (!journalPublicationIdentity(index) && !this.#journalPublication) {
      payload = await journalSyncPayload(this.#journalDatabase);
      index = payload;
    }
    const expectedIdentity = journalPublicationIdentity(index);
    if (!expectedIdentity) throw new Error("Journal projection identity is unavailable");
    const version = String(index.version);
    const legacy = baseSyncId === null;
    const publicationCommandId = `journal-publication:${createHash("sha256").update(expectedIdentity).digest("hex")}`;
    const archiveKey = journalRetryArchiveKey(index);
    if (this.#journalPublication && this.#journalRetryArchive
        && (this.#journalRetryArchive.key !== archiveKey || this.#journalRetryArchive.expiresAt <= performance.now())) {
      this.#clearJournalRetryArchive();
    }
    const pending = this.#pendingJournalUpload;
    if (pending?.baseSyncId === baseSyncId && pending.publicationCommandId === publicationCommandId
      && (!this.#journalPublication || this.#journalRetryArchive?.payload.syncId === pending.upload.syncId)
      && pending.legacy === legacy && pending.upload.version === version
      && pending.upload.syncId === (legacy ? state.pendingLegacyJournal?.syncId : state.pendingJournal?.syncId)) {
      const attempt = { commandId: publicationCommandId, id: randomUUID() };
      this.#journalTrace("prepare", attempt)("skipped", { archiveReused: true, compressedBytes: pending.upload.bodyBytes });
      return { upload: this.#journalRetryArchive
        ? { ...pending.upload, chunks: this.#journalRetryArchive.payload.chunks } : pending.upload,
        publicationCommandId, reuse: true, attempt };
    }
    this.#clearJournalRetryArchive();
    this.#pendingJournalUpload = null;
    const background = { baseline: legacy ? null : state.baseline, legacy, baseSyncId,
      pendingIdentity: legacy ? state.pendingLegacyJournal?.identity
        : state.pendingJournal?.baseSyncId === baseSyncId ? state.pendingJournal.identity : null,
      expectedIdentity };
    let upload;
    const attempt = { commandId: publicationCommandId, id: randomUUID() };
    const prepare = this.#journalTrace("prepare", attempt);
    prepare("started");
    try {
      upload = this.#journalPublication
        ? await this.#journalPublication.prepare({ background, signal })
        : await captureBackgroundUpload({ kind: "journal", ...background,
          payload: payload ?? await journalSyncPayload(this.#journalDatabase) }, signal);
      prepare("succeeded", { ...upload.measurements, syncId: upload.syncId, compressedBytes: upload.bodyBytes });
    } catch (error) {
      prepare("failed", { errorCode: error.code ?? error.name,
        ...(Number.isSafeInteger(error.encodedInputBytes) ? { encodedInputBytes: error.encodedInputBytes } : {}) });
      if (error.code === "background_upload_too_large") error.version = version;
      error.publicationAttempt = attempt;
      throw error;
    }
    signal.throwIfAborted();
    this.#pendingJournalUpload = { baseSyncId, publicationCommandId, upload, legacy };
    if (this.#journalPublication) {
      this.#rememberJournalRetryArchive(archiveKey, { ...upload, updatedAt: upload.sourceUpdatedAt });
      // The expiring archive owns the worker's gzip. Keep only the protocol
      // metadata needed to resume it in the background publication state.
      this.#pendingJournalUpload = this.#journalRetryArchive
        ? { baseSyncId, publicationCommandId, upload: { ...upload, chunks: undefined }, legacy } : null;
    }
    return { upload, publicationCommandId, reuse: false, attempt };
  }

  #canSync() {
    return !this.#closed && this.#backgroundEnabled;
  }

  async #announceWorker() {
    if (this.#published) return;
    await this.#onPublished?.(this.#publicUrl);
    this.#published = true;
  }

  async #sendLegacyJournal({ syncId, chunks, version, updatedAt }, secret, signal, metrics, commandId) {
    for (const [index, body] of chunks.entries()) {
      const count = chunks.length;
      const encoding = "gzip";
      const { timestamp, signature } = signMiniAppSyncChunk({ body, secret, syncId, index, count, encoding, version, updatedAt });
      metrics.chunksAttempted++;
      const response = await this.#backgroundFetch("/api/sync/chunk", { method: "POST", body, signal, headers: {
        "Content-Type": "application/octet-stream", "X-Agent-Hub-Timestamp": String(timestamp),
        "X-Agent-Hub-Signature": signature, "X-Agent-Hub-Sync-Id": syncId, "X-Agent-Hub-Chunk-Index": String(index),
        "X-Agent-Hub-Chunk-Count": String(count), "X-Agent-Hub-Encoding": encoding,
        "X-Agent-Hub-Journal-Version": version, "X-Agent-Hub-Journal-Updated-At": updatedAt,
      } }, { syncId, kind: "legacy-journal", commandId, chunk: index, count });
      metrics.httpStatus = response.status;
      if (!response.ok) throw Object.assign(new Error(`Mini App Worker sync failed at chunk ${index + 1}/${count} with HTTP ${response.status}`), {
        code: response.status === 413 ? "background_upload_too_large" : "background_upload_failed",
        retryAfterMs: retryAfterMilliseconds(response.headers.get("Retry-After")),
      });
      const ack = await response.json();
      if (ack.complete === true && ack.ok === true) {
        metrics.chunksAcknowledged++;
        return;
      }
      if (ack.ok !== true || index === count - 1) throw Object.assign(new Error("Legacy journal publication is not acknowledged"),
        { code: "background_ack_missing" });
      metrics.chunksAcknowledged++;
    }
  }

  async #syncJournal(signal) {
    const state = await this.#loadBackgroundState();
    signal.throwIfAborted();
    let index = await (this.#journalDatabase?.metadata?.() ?? this.#journalDatabase?.payload?.());
    if (index && state.blockedJournalVersion === String(index.version)) return false;
    signal.throwIfAborted();
    const secret = await this.#secret();
    const identity = journalPublicationIdentity(index);
    const commandId = identity ? `journal-publication:${createHash("sha256").update(identity).digest("hex")}` : undefined;
    const remote = await this.#backgroundStatus("journal", state.pendingJournal?.syncId ?? state.baseline?.syncId ?? "", secret, signal, "", commandId);
    const legacy = remote === null;
    const baseSyncId = legacy ? null : String(remote.currentSyncId ?? "");
    if (legacy && index && state.legacyJournal?.version === String(index.version)) return true;
    if (remote) {
      if (state.pendingJournal && remote.complete && remote.syncId === state.pendingJournal.syncId
        && remote.version === state.pendingJournal.baseline.version) {
        state.baseline = state.pendingJournal.baseline;
        delete state.pendingJournal;
        this.#clearJournalRetryArchive();
        this.#pendingJournalUpload = null;
        await this.#saveBackgroundState();
      }
      if (!remote.deltaReady || remote.currentSyncId !== state.baseline?.syncId) state.baseline = null;
    }
    let prepared;
    for (let pass = 0; pass < 2; pass++) {
      signal.throwIfAborted();
      if (!legacy && index && state.baseline?.version === String(index.version)) return true;
      try {
        prepared = await this.#prepareJournalTransfer(state, index, signal, baseSyncId);
        break;
      } catch (error) {
        if (error.code !== "background_source_changed" || pass !== 0) throw error;
        index = await (this.#journalDatabase?.metadata?.() ?? this.#journalDatabase?.payload?.());
      }
    }
    const { upload, publicationCommandId, reuse } = prepared;
    const attempt = prepared.attempt ?? { commandId: publicationCommandId, id: randomUUID() };
    const pendingKey = legacy ? "pendingLegacyJournal" : "pendingJournal";
    const resumeStatus = state[pendingKey]?.syncId === upload.syncId ? remote : null;
    state[pendingKey] = { syncId: upload.syncId, baseSyncId, baseline: upload.baseline,
      identity: { version: upload.version, updatedAt: upload.updatedAt,
        ...(upload.capturedRevision !== undefined ? { revision: upload.capturedRevision } : {}) } };
    await this.#saveBackgroundState();
    signal.throwIfAborted();
    const delivery = this.#journalTrace("delivery", attempt);
    const metrics = { chunkCount: upload.chunks.length, chunksAttempted: 0, chunksAcknowledged: 0,
      syncId: upload.syncId, compressedBytes: upload.bodyBytes, reusePrepared: reuse };
    delivery("started");
    try {
      if (legacy) await this.#sendLegacyJournal(upload, secret, signal, metrics, publicationCommandId);
      else await this.#sendBackground(upload, secret, signal, resumeStatus, metrics, publicationCommandId);
      delivery("succeeded", metrics);
    } catch (error) {
      delivery("failed", { ...metrics, failureKind: error.name === "TimeoutError" ? "timeout"
        : error.name === "AbortError" ? "aborted" : error.code ?? "transport_failed" });
      if (error.code === "background_upload_too_large") error.version = upload.version;
      error.publicationAttempt = attempt;
      throw error;
    }
    if (legacy) {
      state.legacyJournal = { version: upload.version, syncId: upload.syncId };
      state.baseline = null;
      delete state.pendingJournal;
    } else {
      state.baseline = upload.baseline;
      delete state.legacyJournal;
      delete state.pendingLegacyJournal;
    }
    delete state[pendingKey];
    this.#clearJournalRetryArchive();
    this.#pendingJournalUpload = null;
    delete state.blockedJournalVersion;
    await this.#saveBackgroundState();
    this.#backgroundRetry.delete("journal");
    return true;
  }

  async sync() {
    if (!this.#canSync() || !this.#backgroundMayAttempt("journal")) return false;
    if (this.#syncing) {
      this.#pending = true;
      return this.#syncing;
    }
    const abortController = new AbortController();
    const { signal } = abortController;
    this.#syncAbortController = abortController;
    this.#syncing = this.#syncJournal(signal);
    try {
      const synced = await this.#syncing;
      if (synced && !signal.aborted) await this.#announceWorker();
      return synced;
    } catch (error) {
      if (signal.aborted) return false;
      if (error.code === "background_upload_too_large") {
        const state = await this.#loadBackgroundState();
        state.blockedJournalVersion = error.version ?? this.#pendingJournalUpload?.upload.version;
        this.#clearJournalRetryArchive();
        if (state.blockedJournalVersion) await this.#saveBackgroundState();
        this.#pendingJournalUpload = null;
      }
      const retry = this.#backgroundFailed("journal", error);
      if (error.publicationAttempt) this.#journalTrace("retry", error.publicationAttempt)(
        retry.retryScheduled ? "queued" : "skipped", retry);
      throw error;
    } finally {
      if (this.#syncAbortController === abortController) this.#syncAbortController = null;
      this.#syncing = null;
      if (this.#pending) {
        this.#pending = false;
        this.#scheduleChange();
      }
    }
  }

  async #deliverLiveSnapshot(snapshot, { id, userId }, secret, signal) {
    signal.throwIfAborted();
    const bytes = Buffer.byteLength(JSON.stringify(snapshot ?? null));
    if (bytes < MAX_CONTROL_RESULT_BYTES - 1024) return snapshot;
    const version = String(snapshot?.version ?? "");
    if (!version) throw new Error("Agent Hub returned an invalid client snapshot");
    const remote = await this.#backgroundStatus("snapshot", "", secret, signal, userId, id);
    if (!remote) throw new Error("Receiver cannot transfer the live snapshot");
    const payload = { userId, snapshot, version, baseSyncId: String(remote.currentSyncId ?? ""),
      updatedAt: String(snapshot.generatedAt ?? version) };
    const upload = await captureBackgroundUpload({ kind: "snapshot", payload }, signal);
    await this.#sendBackground(upload, secret, signal, null, null, id);
    return { workerSnapshotVersion: version };
  }

  async #syncLegacySnapshot(userId, state, secret, signal) {
    state.legacySnapshots ??= {};
    const previous = state.legacySnapshots[userId];
    const snapshot = await this.#controlHandler({
      action: "snapshot", params: { knownVersion: previous?.blocked ?? previous?.version ?? "" },
      context: { source: "telegram-mini-app", transport: "worker", userId },
    });
    signal.throwIfAborted();
    if (snapshot?.notModified === true) return false;
    const version = String(snapshot?.version ?? "");
    if (!version) throw new Error("Agent Hub returned an invalid client snapshot");
    if (previous?.blocked === version) return false;
    const route = "/api/snapshot/push";
    const body = JSON.stringify({ userId, snapshot });
    if (Buffer.byteLength(body) > LEGACY_SNAPSHOT_BODY_BYTES) {
      state.legacySnapshots[userId] = { ...previous, blocked: version };
      await this.#saveBackgroundState();
      return false;
    }
    const { timestamp, signature } = signMiniAppControlRequest({ body, secret, pathname: route });
    const response = await this.#backgroundFetch(route, { method: "POST", signal, body, headers: {
      "Content-Type": "application/json", "X-Agent-Hub-Timestamp": String(timestamp), "X-Agent-Hub-Signature": signature,
    } }, { kind: "legacy-snapshot" });
    if (!response.ok) throw Object.assign(new Error(`Legacy snapshot HTTP ${response.status}`), {
      retryAfterMs: retryAfterMilliseconds(response.headers.get("Retry-After")),
    });
    const ack = await response.json();
    if (ack.ok !== true || ack.version !== version) throw new Error("Legacy snapshot publication is not acknowledged");
    state.legacySnapshots[userId] = { version };
    delete state.snapshots[userId];
    await this.#saveBackgroundState();
    return true;
  }

  async syncSnapshots() {
    if (!this.#canSync() || !this.#controlHandler || !this.#snapshotUserIds.length) return false;
    if (!this.#backgroundMayAttempt("snapshot")) return false;
    if (this.#snapshotSyncing) {
      this.#snapshotPending = true;
      return this.#snapshotSyncing;
    }
    const abortController = new AbortController();
    this.#snapshotAbortController = abortController;
    this.#snapshotSyncing = (async () => {
      const state = await this.#loadBackgroundState();
      const secret = await this.#secret();
      let changed = false;
      for (const userId of this.#snapshotUserIds) {
        abortController.signal.throwIfAborted();
        const pending = state.pendingSnapshots?.[userId];
        let known = state.snapshots[userId];
        const cached = this.#snapshotRemote.get(userId);
        const remote = pending || !cached || Date.now() - cached.at >= 60_000
          ? await this.#backgroundStatus("snapshot", pending?.syncId ?? known?.syncId ?? "", secret, abortController.signal, userId)
          : cached.status;
        if (!remote) {
          changed = await this.#syncLegacySnapshot(userId, state, secret, abortController.signal) || changed;
          continue;
        }
        if (pending || !cached || Date.now() - cached.at >= 60_000) this.#snapshotRemote.set(userId, { at: Date.now(), status: remote });
        if (pending && remote.complete && remote.syncId === pending.syncId && remote.version === pending.version) {
          known = state.snapshots[userId] = { syncId: pending.syncId, version: pending.version };
          delete state.pendingSnapshots[userId];
          await this.#saveBackgroundState();
        }
        if (known && remote.currentSyncId === known.syncId) this.#snapshotVersions.set(userId, known.version);
        else this.#snapshotVersions.delete(userId);
        const snapshot = await this.#controlHandler({
          action: "snapshot",
          params: { knownVersion: this.#snapshotVersions.get(userId) ?? "" },
          context: { source: "telegram-mini-app", transport: "worker", userId },
        });
        if (snapshot?.notModified === true) continue;
        if (!snapshot || typeof snapshot !== "object" || !String(snapshot.version ?? "")) {
          throw new Error("Agent Hub returned an invalid client snapshot");
        }
        abortController.signal.throwIfAborted();
        if (state.blockedSnapshots?.[userId] === String(snapshot.version)) continue;
        const samePending = pending?.version === String(snapshot.version) && pending.baseSyncId === remote.currentSyncId;
        const payload = { userId, snapshot: { ...snapshot,
          ...(samePending && pending.generatedAt !== undefined ? { generatedAt: pending.generatedAt } : {}) },
          version: String(snapshot.version), baseSyncId: String(remote.currentSyncId ?? ""),
          updatedAt: String(samePending ? pending.updatedAt : snapshot.generatedAt ?? snapshot.version) };
        let upload;
        try { upload = await captureBackgroundUpload({ kind: "snapshot", payload }, abortController.signal); }
        catch (error) {
          if (error.code === "background_upload_too_large") {
            state.blockedSnapshots ??= {};
            state.blockedSnapshots[userId] = String(snapshot.version);
            await this.#saveBackgroundState();
          }
          throw error;
        }
        state.pendingSnapshots ??= {};
        state.pendingSnapshots[userId] = { syncId: upload.syncId, version: payload.version,
          baseSyncId: payload.baseSyncId, updatedAt: payload.updatedAt,
          ...(payload.snapshot.generatedAt !== undefined ? { generatedAt: payload.snapshot.generatedAt } : {}) };
        await this.#saveBackgroundState();
        try { await this.#sendBackground(upload, secret, abortController.signal, pending?.syncId === upload.syncId ? remote : null); }
        catch (error) {
          if (error.code !== "background_upload_too_large") throw error;
          state.blockedSnapshots ??= {};
          state.blockedSnapshots[userId] = payload.version;
          delete state.pendingSnapshots[userId];
          await this.#saveBackgroundState();
          continue;
        }
        this.#snapshotVersions.set(userId, String(snapshot.version));
        state.snapshots[userId] = { syncId: upload.syncId, version: String(snapshot.version) };
        this.#snapshotRemote.set(userId, { at: Date.now(), status: {
          currentSyncId: upload.syncId, syncId: upload.syncId, version: String(snapshot.version), complete: true,
        } });
        if (state.blockedSnapshots) delete state.blockedSnapshots[userId];
        delete state.pendingSnapshots[userId];
        await this.#saveBackgroundState();
        changed = true;
      }
      this.#backgroundRetry.delete("snapshot");
      return changed;
    })();
    try {
      return await this.#snapshotSyncing;
    } catch (error) {
      if (abortController.signal.aborted) return false;
      this.#backgroundFailed("snapshot", error);
      throw error;
    } finally {
      if (this.#snapshotAbortController === abortController) this.#snapshotAbortController = null;
      this.#snapshotSyncing = null;
      if (this.#snapshotPending) {
        this.#snapshotPending = false;
        this.#scheduleSnapshotChange();
      }
    }
  }

  async start() {
    if (!this.#journalDatabase) {
      throw new Error("Mini App journalDatabase or journalDatabaseFile is required");
    }
    if (this.#started) return this.#published;
    this.#started = true;
    if (this.#controlHandler) this.#controlLoop = this.#runControlLoop();
    if (!this.#canSync()) {
      await this.#announceWorker();
      return false;
    }
    return this.#startBackground();
  }

  setBackgroundSyncEnabled(enabled) {
    if (this.#backgroundEnabled === enabled) return;
    this.#backgroundEnabled = enabled;
    if (!enabled) this.#stopBackground();
    else if (this.#started && !this.#closed) {
      this.#backgroundRetry.clear();
      void this.#startBackground().catch(() => {});
    }
  }

  async #startBackground() {
    if (this.#refreshTimer) return false;
    this.#unsubscribeJournal = this.#journalDatabase.subscribe(() => {
      this.#scheduleChange();
      this.#scheduleSnapshotChange();
    });
    this.#refreshTimer = setInterval(() => void this.sync().catch(() => {}), this.#refreshMs);
    this.#refreshTimer.unref?.();
    this.#snapshotRefreshTimer = setInterval(
      () => void this.syncSnapshots().catch(() => {}),
      this.#snapshotRefreshMs,
    );
    this.#snapshotRefreshTimer.unref?.();
    const [published] = await Promise.all([this.sync(), this.syncSnapshots()]);
    return published;
  }

  #stopBackground() {
    this.#clearJournalRetryArchive();
    this.#unsubscribeJournal?.();
    this.#unsubscribeJournal = null;
    clearTimeout(this.#debounceTimer);
    clearTimeout(this.#snapshotDebounceTimer);
    clearTimeout(this.#retryTimer);
    clearInterval(this.#refreshTimer);
    clearInterval(this.#snapshotRefreshTimer);
    this.#refreshTimer = this.#snapshotRefreshTimer = this.#retryTimer = null;
    this.#pending = this.#snapshotPending = false;
    this.#pendingJournalUpload = null;
    this.#syncAbortController?.abort();
    this.#snapshotAbortController?.abort();
  }

  async close() {
    this.#closed = true;
    this.#stopBackground();
    this.#controlWakeChannel.close();
    clearTimeout(this.#controlTimer);
    this.#controlDelayResolve?.();
    this.#controlDelayResolve = null;
    this.#controlAbortController?.abort();
    this.#liveSnapshotAbortController.abort();
    await this.#syncing?.catch(() => {});
    await this.#snapshotSyncing?.catch(() => {});
    await this.#controlLoop?.catch(() => {});
    await this.#controlPolling?.catch(() => {});
    await Promise.allSettled([...this.#liveSnapshotCommands.values(), ...this.#voiceDictationCommands.values()]);
    await this.#journalPublication?.close();
    this.#pendingJournalUpload = null;
    await this.#backgroundStateWrites.catch(() => {});
    if (this.#ownsJournalDatabase) this.#journalDatabase.close();
  }
}
