import { clientCommandAckTraceSpan } from "./client-command-trace.mjs";

const ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u;
const TOKEN = /^[a-z][a-z0-9.-]{0,63}$/u;
const RENDER_SAMPLE_ID = /^ui-render-sample:[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u;
const STAGES = new Set(["ui-interaction", "ui-navigation", "ui-render", "ui-render-sample", "ui-long-task", "ui-snapshot", "ui-control", "attachment-upload", "context-estimate-paint"]);
const LABELS = new Set(["action", "surface", "view", "trigger", "render", "decision",
  "beforeRun", "afterRun", "beforeProviderStart", "afterProviderStart", "providerLink",
  "clientAssetRevision"]);
const IDENTIFIERS = new Set(["documentInstanceId", "previousDocumentInstanceId", "serverReleaseId", "snapshotVersion",
  "requestTraceId", "turnId", "beforeTurnId", "afterTurnId", "threadId", "streamId",
  "finalTurnId", "finalRevision", "runId"]);
const NUMBERS = new Set(["count", "longTaskCount", "maxLongTaskMs", "totalLongTaskMs", "droppedEvents", "droppedCount", "queueDepth",
  "chunkIndex", "attachmentIndex", "queueAgeMs", "serverAuthMs", "serverBodyMs", "serverStorageMs", "serverOwnerMs",
  "browserBeforeRequestMs", "browserRequestToHeadersMs", "browserBodyTransferMs",
  "encodedBodyBytes", "decodedBodyBytes"]);
const FAILURE_KINDS = new Set(["aborted", "timeout", "error", "hidden", "superseded"]);
const RENDER_SAMPLE_COUNTS = new Set(["mountedMessageCount", "mountedLiveMessageCount", "mountedJournalRowCount",
  "snapshotApplyCount", "messageProjectionCount", "streamTabRenderCount", "activityCardRenderCount"]);
const READ_IDS = new Set(["streamId", "threadId", "turnId", "instanceId", "releaseId", "documentId"]);
const READ_FLAGS = new Set(["viewport", "tabReady", "cardReady", "tabPresent", "cardPresent"]);
const RAIL_FLAGS = new Set(["snapshotRunning", "snapshotUnknown", "snapshotUnread", "running",
  "preparing", "activityUnknown", "unread", "openQuestion", "compacting"]);
const READ_HTTP_DURATIONS = new Set(["sessionWaitMs", "fetchToRequestMs", "requestToHeadersMs"]);
const CITATION_TRACE_COUNTS = {
  "terminal-live-final-received": ["citationReferenceCount"],
  "terminal-citation-received": ["citationCount", "citationReferenceCount", "citationSameTurnSourceCount"],
  "history-retrieved": ["citationReferenceCount", "citationSameTurnSourceCount", "historyCitationReferenceCount"],
  "terminal-citation-paint": ["citationCount", "citationFallbackCount"],
  "history-terminal-paint": ["citationCount", "citationFallbackCount", "historyCitationReferenceCount"],
};

// Client diagnostics are measurements, never command or lifecycle authority.
// Accept only content-free fields; no arbitrary metadata, error text or URLs.
export function clientPerformanceTraceSpans(body, { now = Date.now() } = {}) {
  if (!Array.isArray(body?.events) || body.events.length > 32) throw new TypeError("Expected at most 32 trace events");
  return body.events.map((event) => {
    if (!ID.test(String(event?.commandId ?? ""))) throw new TypeError("Invalid trace identity");
    if (event.stage === "client-ack") return clientCommandAckTraceSpan({
      commandId: event.commandId, timing: event.timing, reportedAtMs: now,
      outcome: event.outcome, transport: TOKEN.test(event.surface) ? event.surface : "client",
    });
    if (!STAGES.has(event.stage) || !["started", "succeeded", "failed", "cancelled"].includes(event.outcome)) {
      throw new TypeError("Invalid client trace stage or outcome");
    }
    if (event.stage === "ui-render-sample" && (typeof event.spanId !== "string" || !RENDER_SAMPLE_ID.test(event.spanId))) {
      throw new TypeError("Invalid renderer sample identity");
    }
    const at = event.observedAtMs;
    const duration = event.monotonicDurationMs;
    if (!Number.isSafeInteger(at) || at < now - 86_400_000 || at > now + 60_000
      || !Number.isFinite(duration) || duration < 0 || duration > 86_400_000) {
      throw new TypeError("Invalid client trace timing");
    }
    const metadata = {};
    const action = String(event.metadata?.action ?? "");
    const citationCounts = Object.hasOwn(CITATION_TRACE_COUNTS, action) ? CITATION_TRACE_COUNTS[action] : null;
    for (const [key, value] of Object.entries(event.metadata ?? {})) {
      if (LABELS.has(key) && typeof value === "string" && TOKEN.test(value)) metadata[key] = value;
      if (IDENTIFIERS.has(key) && typeof value === "string" && ID.test(value)) metadata[key] = value;
      if (key === "provider" && ["codex", "claude", "opencode"].includes(value)) metadata[key] = value;
      if (["selected-gate", "snapshot-live-dom"].includes(action) && key === "receivedText"
        && ["present", "absent", "unknown"].includes(value)) metadata[key] = value;
      if (NUMBERS.has(key) && Number.isFinite(value) && value >= 0 && value <= 1_000_000_000) metadata[key] = value;
      if (event.stage === "ui-render-sample" && action === "renderer-sample") {
        if (RENDER_SAMPLE_COUNTS.has(key) && Number.isSafeInteger(value)
          && value >= 0 && value <= 1_000_000_000) metadata[key] = value;
        if ((key === "theme" || key === "background") && typeof value === "string"
          && TOKEN.test(value)) metadata[key] = value;
        if (key === "backgroundMotion" && ["on", "off"].includes(value)) metadata[key] = value;
        if (key === "streamStatusEffect" && ["static", "dynamic"].includes(value)) metadata[key] = value;
        if ((key === "reducedMotion" || key === "documentHidden") && typeof value === "boolean") metadata[key] = value;
      }
      if (event.stage === "ui-render" && action === "chat-scroll-series") {
        if (["inputCount", "frameCount", "maxFrameGapMs", "estimatedMissedFrames60Hz",
          "snapshotCount", "snapshotApplyMs"].includes(key)
          && Number.isFinite(value) && value >= 0 && value <= 86_400_000) metadata[key] = value;
        if (key === "snapshotTraceId" && typeof value === "string" && ID.test(value)) metadata[key] = value;
      }
      if (key === "operationSpanId" && typeof value === "string" && ID.test(value)) metadata[key] = value;
      if (["uploadId", "uploadAttemptId", "messageRequestId", "httpRequestId"].includes(key) && typeof value === "string" && ID.test(value)) metadata[key] = value;
      if (key === "uploadState" && ["absent", "expired", "cancelled"].includes(value)) metadata[key] = value;
      if (key === "terminalRevision" && Number.isSafeInteger(value) && value > 0) metadata[key] = value;
      if (["terminal-citation-received", "terminal-citation-paint", "history-terminal-paint"].includes(action)) {
        if (key === "source" && ["live-final", "snapshot-final"].includes(value)) metadata[key] = value;
        if (key === "textRendered" && typeof value === "boolean") metadata[key] = value;
      }
      if (action === "history-terminal-paint" && typeof value === "boolean"
        && ["textInViewport", "rootUserRendered", "rootUserInViewport"].includes(key)) metadata[key] = value;
      if (citationCounts?.includes(key)
        && Number.isSafeInteger(value) && value >= 0 && value <= 1_000) metadata[key] = value;
      if (citationCounts && key === "citationItemId" && typeof value === "string" && ID.test(value)) metadata[key] = value;
      if (key === "startedAtMs" && Number.isSafeInteger(value)
        && value >= now - 86_400_000 && value <= at) metadata[key] = value;
      if (key === "statusCode" && Number.isInteger(value) && value >= 0 && value <= 599) metadata[key] = value;
      if (key === "failureKind" && FAILURE_KINDS.has(value)) metadata[key] = value;
      if (action.startsWith("read-marker-")) {
        if (READ_IDS.has(key) && typeof value === "string" && ID.test(value)) metadata[key] = value;
        if (key === "provider" && ["codex", "claude"].includes(value)) metadata[key] = value;
        if (key === "terminalRevision" && Number.isSafeInteger(value) && value > 0) metadata[key] = value;
        if (READ_FLAGS.has(key) && typeof value === "boolean") metadata[key] = value;
        if (key === "codeMarker" && typeof value === "string" && TOKEN.test(value)) metadata[key] = value;
      }
      if (action === "activity-rail-card") {
        if (key === "compactionTurnId" && typeof value === "string" && ID.test(value)) metadata[key] = value;
        if (RAIL_FLAGS.has(key) && typeof value === "boolean") metadata[key] = value;
        if (key === "section" && ["active", "recent"].includes(value)) metadata[key] = value;
        if (key === "previousSection" && ["active", "recent", "absent"].includes(value)) metadata[key] = value;
        if (key === "rotation" && ["", "manual-rotation", "automatic-rotation"].includes(value)) metadata[key] = value;
        if (key === "maintenanceReason" && ["automatic-post-turn", "automatic-post-turn-rotation",
          "manual-compaction", "automatic-rotation", "manual-rotation"].includes(value)) metadata[key] = value;
        if (key === "maintenancePhase" && ["preparing", "starting", "running", "measuring"].includes(value)) metadata[key] = value;
      }
      if (action === "read-marker-http") {
        if (READ_HTTP_DURATIONS.has(key) && Number.isFinite(value) && value >= 0 && value <= duration) {
          metadata[key] = value;
        }
        if (key === "fetchCount" && Number.isInteger(value) && value >= 0 && value <= 2) metadata[key] = value;
        if (key === "fetchInvokedAtMs" && Number.isSafeInteger(value)
          && value >= now - 86_400_000 && value <= at) metadata[key] = value;
        if (key === "httpProtocol" && ["http/1.1", "h2", "h3"].includes(value)) metadata[key] = value;
      }
      if (action === "http-history-resource"
        || (action === "http-control-resource"
          && ["stream-selection", "stop-run", "deferred-input", "move-stream", "send-message",
            "board-task-move", "open-turn", "workspace-message-open"].includes(event.metadata?.trigger))) {
        if (key === "fetchCount" && Number.isInteger(value) && value >= 0 && value <= 2) metadata[key] = value;
        if (["fetchInvokedAtMs", "browserRequestStartedAtMs"].includes(key) && Number.isSafeInteger(value)
          && value >= now - 86_400_000 && value <= at) metadata[key] = value;
      }
      if (action === "selected-gate" || action === "snapshot-live-dom") {
        if (key === "connectionState" && ["resuming", "retrying", "switching-http", "authorizing", "lost"].includes(value)) {
          metadata[key] = value;
        }
        if (key === "connectionRevision" && typeof value === "string" && /^[1-9]\d{0,8}$/u.test(value)) metadata[key] = value;
        if (key === "connectionPainted" && typeof value === "boolean") metadata[key] = value;
        if ((["beforeUnread", "afterUnread"].includes(key) || READ_FLAGS.has(key))
          && typeof value === "boolean") metadata[key] = value;
      }
      if (action === "queue-edit-draft-paint" || action === "queue-edit-retired-paint") {
        if (key === "targetClientUserMessageId" && typeof value === "string" && ID.test(value)) metadata[key] = value;
        if (key === "retained" && typeof value === "boolean") metadata[key] = value;
      }
      if (action === "queue-steer-ack-paint" && key === "targetClientUserMessageId"
        && typeof value === "string" && ID.test(value)) metadata[key] = value;
      if (["opencode-steer-message-paint", "opencode-steer-inbox-paint"].includes(action)) {
        if (key === "nativeMessageId" && typeof value === "string" && ID.test(value)) metadata[key] = value;
        if (key === "rendered" && typeof value === "boolean") metadata[key] = value;
      }
    }
    return {
      ...(event.stage === "ui-render-sample" ? { spanId: event.spanId } : {}),
      commandId: event.commandId, stage: event.stage, outcome: event.outcome,
      transport: "client", observedAtMs: at, monotonicDurationMs: duration, metadata,
    };
  });
}
