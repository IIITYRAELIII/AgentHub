(function installCommandTrace(global) {
  "use strict";

  const MAX_PENDING = 256;
  const BATCH_SIZE = 32;
  const UPLOAD_TRACE_KEY = "agent-hub-upload-trace-v1";
  const UPLOAD_TRACE_TTL_MS = 24 * 60 * 60 * 1_000;
  const RENDER_SAMPLE_INTERVAL_MS = 10_000;
  const RENDER_SAMPLE_TTL_MS = 5 * 60 * 1_000;
  const pending = [];
  const retainedUploadEvents = new Map();
  const citedHistoryFinals = new Set();
  const objectIds = new WeakMap();
  const interactionEvents = new WeakMap();
  const recentInteractions = [];
  const views = new Set(["chat", "dashboard", "journal", "statistics", "background", "server", "tasks"]);
  const intentGroups = new Set(["approval", "attachment", "bug-report", "clipboard", "comparison", "connection",
    "context", "devices", "history", "hub", "limits", "message-pin", "message-pins", "message", "queue",
    "selection", "server", "status", "stream", "task", "usage", "workspace-search", "workspace"]);
  const targets = [
    ["[data-theme-select]", "theme-change"], ["[data-theme-variant-select]", "theme-variant-change"],
    ["[data-background-select]", "background-change"], ["[data-background-motion-toggle]", "background-motion-change"],
    ["[data-composer]", "composer"], ["[data-view-button]", "navigation"],
    ["[data-mobile-button]", "navigation"], ["[data-workspace-select]", "workspace"], ["[data-stream-task-id]", "stream"],
    ["[data-task-card-modal]", "task-card"], ["[data-task-board]", "task-board"],
    ["[data-queue]", "queue"], ["[data-journal-view]", "journal"], ["[data-server-view]", "server"],
    ["[data-statistics-view]", "statistics"],
  ];
  let reporter = null;
  let timer = null;
  let flushing = false;
  let collectorUnavailable = false;
  let droppedCount = 0;
  let reportedCount = 0;
  let failedBatches = 0;
  let activeId = "";
  let retryDelayMs = 1_000;
  const pendingPaints = new Set();
  const watchedResources = new Set();
  let resourceObserver = null;
  let documentContext;
  let renderSampleTimer = null;
  let renderSampleStarted;
  let previousRenderState;
  const renderWork = { snapshotApplyCount: 0, messageProjectionCount: 0,
    streamTabRenderCount: 0, activityCardRenderCount: 0 };
  const now = () => global.performance.now();
  const newId = () => typeof global.crypto.randomUUID === "function" ? global.crypto.randomUUID()
    : `ui-${Array.from(global.crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const surface = () => global.__agentHubVscode ? "vscode-webview"
    : global.Telegram?.WebApp?.initData ? "telegram-mini-app"
    : global.AgentHubAndroid ? "android" : "browser";
  const view = () => views.has(global.document?.documentElement?.dataset?.view)
    ? global.document.documentElement.dataset.view : "chat";
  const historyCitationDiagnostic = (event) =>
    (event?.stage === "ui-control" && event.metadata?.action === "history-retrieved")
    || (event?.stage === "ui-render" && event.metadata?.action === "history-terminal-paint");
  function historyCitationKey(event) {
    const { provider, threadId, turnId, citationItemId, terminalRevision } = event.metadata;
    if (!threadId || !turnId || !citationItemId || !Number.isSafeInteger(terminalRevision) || terminalRevision < 1) return null;
    return JSON.stringify([event.commandId, provider, threadId, turnId, citationItemId, terminalRevision]);
  }
  function rememberCitedHistoryFinal(event) {
    const key = historyCitationKey(event);
    if (!key) return;
    citedHistoryFinals.add(key);
    if (citedHistoryFinals.size > MAX_PENDING) citedHistoryFinals.delete(citedHistoryFinals.values().next().value);
  }
  const citedHistoryDiagnostic = (event) => historyCitationDiagnostic(event)
    && (event.metadata.historyCitationReferenceCount > 0 || citedHistoryFinals.has(historyCitationKey(event)));
  const boardMoveDiagnostic = (event) => {
    const metadata = event?.metadata;
    return metadata?.trigger === "board-task-move" || (typeof metadata?.action === "string"
      && (metadata.action.startsWith("board-move-") || metadata.action.startsWith("http-board-move-")));
  };
  const retainDiagnostic = (event) => event?.stage === "attachment-upload"
    || (event?.stage === "ui-render" && event.metadata?.action === "addressed-turn-paint" && event.outcome !== "started")
    || (["ui-control", "ui-render"].includes(event?.stage) && event.metadata?.action?.startsWith?.("voice-dictation-"))
    || (event?.stage === "ui-interaction" && event.metadata?.action === "workspace-open")
    || (event?.stage === "ui-navigation" && event.metadata?.action === "workspace-route")
    || (event?.stage === "ui-control" && event.metadata?.action === "terminal-live-final-received")
    || (event?.stage === "ui-render" && event.metadata?.action === "terminal-live-final-paint")
    || (event?.stage === "ui-render"
      && ["opencode-steer-message-paint", "opencode-steer-inbox-paint"].includes(event.metadata?.action))
    || (event?.stage === "ui-render" && event.metadata?.action === "attachment-viewer-load"
      && event.outcome === "failed")
    || (event?.stage === "ui-control" && event.outcome === "failed"
      && ["open-turn", "workspace-message-open", "board-task-read", "attachment-viewer-body"]
        .includes(event.metadata?.action))
    || (event?.stage === "ui-control" && event.metadata?.action === "http-history-resource"
      && event.metadata?.trigger === "exact-quote")
    || (event?.stage === "ui-control" && event.outcome === "failed"
      && ["queue-thumbnail-access", "queue-thumbnail-access-result", "queue-thumbnail-session",
        "queue-thumbnail-headers", "queue-thumbnail-body"].includes(event.metadata?.action))
    || (event?.stage === "ui-render" && event.outcome === "succeeded" && event.metadata?.action === "queue-thumbnail-paint")
    || ["ui-control", "ui-render"].includes(event?.stage)
      && ["terminal-citation-received", "terminal-citation-paint", "startup-health-authenticated", "startup-health-headers", "startup-health-body", "startup-health-read", "startup-health-paint", "startup-first-working-paint"].includes(event?.metadata?.action);

  function persistUploadEvents() {
    try {
      const current = Date.now();
      const cutoff = current - UPLOAD_TRACE_TTL_MS;
      for (const [id, event] of retainedUploadEvents) {
        if (!Number.isSafeInteger(event.observedAtMs) || event.observedAtMs < cutoff
          || event.observedAtMs > current + 60_000) retainedUploadEvents.delete(id);
      }
      global.localStorage?.setItem(UPLOAD_TRACE_KEY, JSON.stringify([...retainedUploadEvents.values()]));
    } catch { /* Diagnostics must never change the upload outcome. */ }
  }

  function pruneExpiredPending() {
    const current = Date.now();
    const cutoff = current - UPLOAD_TRACE_TTL_MS;
    let cacheChanged = false;
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const event = pending[index];
      if (event.stage === "client-ack" && !boardMoveDiagnostic(event)) continue;
      const eventCutoff = event.stage === "ui-render-sample" ? current - RENDER_SAMPLE_TTL_MS : cutoff;
      if (Number.isSafeInteger(event.observedAtMs) && event.observedAtMs >= eventCutoff
        && event.observedAtMs <= current + 60_000) continue;
      pending.splice(index, 1);
      if (retainedUploadEvents.delete(event.traceEventId)) cacheChanged = true;
      droppedCount += 1;
    }
    if (cacheChanged) persistUploadEvents();
  }

  try {
    const cutoff = Date.now() - UPLOAD_TRACE_TTL_MS;
    const saved = JSON.parse(global.localStorage?.getItem(UPLOAD_TRACE_KEY) || "[]");
    if (Array.isArray(saved)) for (const event of saved.slice(-MAX_PENDING)) {
      if ((retainDiagnostic(event) || historyCitationDiagnostic(event) || boardMoveDiagnostic(event))
        && typeof event.traceEventId === "string"
        && Number.isSafeInteger(event.observedAtMs) && event.observedAtMs >= cutoff
        && event.observedAtMs <= Date.now() + 60_000) {
        if (historyCitationDiagnostic(event)) rememberCitedHistoryFinal(event);
        retainedUploadEvents.set(event.traceEventId, event);
        pending.push(event);
      }
    }
  } catch { /* An unavailable or damaged diagnostic cache cannot block the app. */ }
  persistUploadEvents();

  function schedule() {
    if (timer !== null || !reporter || !pending.length) return;
    timer = global.setTimeout(() => { timer = null; void flush(); }, retryDelayMs);
  }

  async function flush() {
    pruneExpiredPending();
    if (flushing || !reporter || !pending.length) return;
    flushing = true;
    const events = pending.splice(0, BATCH_SIZE);
    try {
      await reporter({ events });
      collectorUnavailable = false;
      reportedCount += events.length;
      retryDelayMs = 1_000;
      for (const event of events) retainedUploadEvents.delete(event.traceEventId);
      persistUploadEvents();
    } catch {
      collectorUnavailable = true;
      failedBatches += 1;
      retryDelayMs = Math.min(60_000, retryDelayMs * 2);
      const retryable = events.filter(event => retainDiagnostic(event)
        || citedHistoryDiagnostic(event) || boardMoveDiagnostic(event) || event.stage === "ui-render-sample");
      let cacheChanged = false;
      // Persist additional operation evidence only after a failed transmission.
      // The successful rendering and reporting path uses the original batch.
      for (const event of [...retryable, ...pending.filter(boardMoveDiagnostic)]) {
        if (event.traceEventId || (!citedHistoryDiagnostic(event) && !boardMoveDiagnostic(event))) continue;
        event.traceEventId = newId();
        retainedUploadEvents.set(event.traceEventId, event);
        cacheChanged = true;
      }
      droppedCount += events.length - retryable.length;
      pending.unshift(...retryable);
      pruneExpiredPending();
      if (pending.length > MAX_PENDING) {
        const evicted = pending.splice(MAX_PENDING);
        for (const event of evicted) retainedUploadEvents.delete(event.traceEventId);
        droppedCount += evicted.length;
        cacheChanged = true;
      }
      if (cacheChanged) persistUploadEvents();
    }
    finally { flushing = false; schedule(); }
  }

  function enqueue(event) {
    pruneExpiredPending();
    const shouldRetain = retainDiagnostic(event) || (collectorUnavailable && boardMoveDiagnostic(event));
    if (pending.length >= MAX_PENDING) {
      if (!shouldRetain) { droppedCount += 1; return; }
      const evicted = pending.shift();
      retainedUploadEvents.delete(evicted.traceEventId);
      droppedCount += 1;
    }
    if (shouldRetain) {
      event.traceEventId = newId();
      retainedUploadEvents.set(event.traceEventId, event);
      if (retainedUploadEvents.size > MAX_PENDING) retainedUploadEvents.delete(retainedUploadEvents.keys().next().value);
      persistUploadEvents();
    }
    if (historyCitationDiagnostic(event) && event.metadata.historyCitationReferenceCount > 0) rememberCitedHistoryFinal(event);
    pending.push(event);
    schedule();
  }

  function record(stage, action, durationMs, commandId = activeId || newId(), metadata = {}, observedAtMs = Date.now(), outcome = "succeeded") {
    enqueue({
      commandId, stage, outcome, observedAtMs,
      ...(stage === "ui-render-sample" ? { spanId: `ui-render-sample:${newId()}` } : {}),
      monotonicDurationMs: Math.max(0, Number(durationMs) || 0),
      metadata: { action, surface: surface(), view: view(), ...documentContext, ...metadata,
        droppedCount, queueDepth: pending.length },
    });
  }

  function recordRenderSample() {
    const finished = now();
    const durationMs = finished - renderSampleStarted;
    renderSampleStarted = finished;
    const work = { ...renderWork };
    for (const counter of Object.keys(renderWork)) renderWork[counter] = 0;
    if (durationMs > RENDER_SAMPLE_TTL_MS) {
      // Discard the interval if the renderer slept through the sample's lifetime.
      previousRenderState = undefined;
      return;
    }

    const { document } = global;
    const { theme, background, backgroundMotion, streamStatusEffect } = document.documentElement.dataset;
    const mountedLiveMessageCount = document.querySelectorAll(
      "[data-chat-live]:not([hidden]), .stream-chat-preview-live-card:not([hidden])",
    ).length;
    let mountedMessageCount = mountedLiveMessageCount;
    for (const log of document.querySelectorAll("[data-chat-log], .stream-chat-preview-messages")) {
      mountedMessageCount += log.querySelectorAll("[data-message-id]").length;
    }
    const journal = document.querySelector("[data-journal]");
    const state = {
      view: view(), theme, background, backgroundMotion, streamStatusEffect,
      reducedMotion: Boolean(global.matchMedia?.("(prefers-reduced-motion: reduce)").matches),
      documentHidden: document.hidden,
      mountedMessageCount, mountedLiveMessageCount,
      mountedJournalRowCount: journal?.querySelectorAll("[data-work-log-row], [data-work-log-turn-entry]").length ?? 0,
    };
    if (Object.values(work).some(Boolean)
      || !previousRenderState || Object.keys(state).some(key => state[key] !== previousRenderState[key])) {
      record("ui-render-sample", "renderer-sample", durationMs,
        documentContext.documentInstanceId, { ...state, ...work });
    }
    previousRenderState = state;
  }

  function scheduleRenderSample() {
    if (renderSampleTimer !== null || !documentContext
      || surface() !== "browser" || global.document.hidden) return;
    renderSampleStarted ??= now();
    renderSampleTimer = global.setTimeout(() => {
      renderSampleTimer = null;
      recordRenderSample();
      scheduleRenderSample();
    }, RENDER_SAMPLE_INTERVAL_MS);
  }

  function suspendRenderSamples() {
    if (renderSampleTimer === null) return;
    global.clearTimeout(renderSampleTimer);
    renderSampleTimer = null;
    recordRenderSample();
    renderSampleStarted = undefined;
  }

  function begin(stage, action, commandId, started = now(), metadata = {}) {
    const operationSpanId = newId();
    const startedAtMs = Date.now() - Math.max(0, Math.round(now() - started));
    const common = { action, surface: surface(), view: view(), ...documentContext, ...metadata, operationSpanId, startedAtMs };
    enqueue({ commandId, stage, outcome: "started", observedAtMs: startedAtMs,
      monotonicDurationMs: 0, metadata: { ...common, queueDepth: pending.length } });
    let finished = false;
    return (outcome, details = {}) => {
      if (finished) return;
      finished = true;
      enqueue({
        commandId, stage, outcome, observedAtMs: Date.now(),
        monotonicDurationMs: Math.max(0, now() - started),
        metadata: { ...common, ...details },
      });
    };
  }

  let scrollGesture = null;
  const SCROLL_FRAME_MS = 1000 / 60;

  function finishScrollGesture(outcome, timestamp = now()) {
    const gesture = scrollGesture;
    if (!gesture) return;
    scrollGesture = null;
    global.cancelAnimationFrame?.(gesture.frame);
    record("ui-render", "chat-scroll-series", Math.max(0, timestamp - gesture.started), gesture.commandId, {
      inputCount: gesture.inputCount, frameCount: gesture.frameCount, maxFrameGapMs: gesture.maxFrameGapMs,
      estimatedMissedFrames60Hz: gesture.estimatedMissedFrames60Hz, snapshotCount: gesture.snapshotCount,
      snapshotApplyMs: gesture.snapshotApplyMs, snapshotTraceId: gesture.snapshotTraceId,
    }, Date.now(), outcome);
  }

  function noteScrollGesture(navigationId, isCurrent) {
    const time = now();
    if (scrollGesture?.navigationId === navigationId && scrollGesture.isCurrent()) {
      scrollGesture.lastInput = time;
      scrollGesture.inputCount += 1;
      return;
    }
    finishScrollGesture("cancelled", time);
    const gesture = { navigationId, commandId: navigationId || newId(), isCurrent, started: time,
      lastInput: time, lastFrame: time, inputCount: 1, frameCount: 0, maxFrameGapMs: 0,
      estimatedMissedFrames60Hz: 0, snapshotCount: 0, snapshotApplyMs: 0 };
    scrollGesture = gesture;
    const frame = timestamp => {
      if (scrollGesture !== gesture) return;
      if (!gesture.isCurrent() || global.document?.hidden) {
        finishScrollGesture("cancelled", timestamp);
        return;
      }
      const gap = Math.max(0, timestamp - gesture.lastFrame);
      gesture.lastFrame = timestamp;
      gesture.frameCount++;
      gesture.maxFrameGapMs = Math.max(gesture.maxFrameGapMs, gap);
      gesture.estimatedMissedFrames60Hz += Math.max(0, Math.round(gap / SCROLL_FRAME_MS) - 1);
      if (timestamp - gesture.lastInput < 150 && timestamp - gesture.started < 2000) {
        gesture.frame = global.requestAnimationFrame(frame);
        return;
      }
      finishScrollGesture("succeeded", timestamp);
    };
    gesture.frame = global.requestAnimationFrame(frame);
  }

  function measure(stage, action, operation, commandId = activeId || newId(), describeResult, metadata) {
    if (renderSampleStarted !== undefined) {
      if (action === "apply-snapshot") renderWork.snapshotApplyCount += 1;
      if (action === "message-projection") renderWork.messageProjectionCount += 1;
    }
    const gesture = action === "apply-snapshot" ? scrollGesture : null;
    const snapshotStarted = gesture ? now() : 0;
    const previous = activeId;
    activeId = commandId;
    const finish = begin(stage, action, commandId, now(), metadata);
    const succeeded = (value) => {
      // Classification is diagnostic only; it cannot replace the result or
      // turn a successful application operation into an exception.
      let details;
      try { details = describeResult?.(value); } catch { /* Preserve application outcome. */ }
      finish(details?.outcome ?? "succeeded", details?.metadata);
      return value;
    };
    const failed = (error) => {
      const aborted = error?.name === "AbortError";
      finish(aborted ? "cancelled" : "failed", { failureKind: aborted ? "aborted"
        : error?.name === "TimeoutError" ? "timeout" : "error" });
      throw error;
    };
    try {
      const result = operation();
      if (result && typeof result.then === "function") return result.then(
        succeeded, failed,
      );
      return succeeded(result);
    } catch (error) { return failed(error); }
    finally {
      activeId = previous;
      if (gesture && gesture.isCurrent()) {
        gesture.snapshotCount += 1;
        gesture.snapshotApplyMs += now() - snapshotStarted;
        gesture.snapshotTraceId = commandId;
      }
    }
  }

  function upload(action, operation, { uploadId, uploadAttemptId, messageRequestId, httpRequestId, chunkIndex } = {}) {
    if (typeof uploadId !== "string" || !uploadId) return operation();
    const identity = { uploadId, ...(typeof uploadAttemptId === "string" ? { uploadAttemptId } : {}),
      ...(typeof httpRequestId === "string" ? { httpRequestId } : {}),
      ...(typeof messageRequestId === "string" ? { messageRequestId } : {}),
      ...(Number.isSafeInteger(chunkIndex) && chunkIndex >= 0 ? { chunkIndex } : {}) };
    let finish;
    try { finish = begin("attachment-upload", action, uploadId, now(), identity); }
    catch { return operation(); }
    const safeFinish = (outcome, details) => {
      try { finish(outcome, details); } catch { /* Diagnostics cannot change the upload result. */ }
    };
    const succeeded = (value) => {
      const details = {};
      if (Number.isInteger(value?.status)) details.statusCode = value.status;
      try {
        const timing = value?.headers?.get?.("Server-Timing") ?? "";
        for (const part of timing.split(",")) {
          const match = part.trim().match(/^(auth|body|storage|owner);dur=([0-9]+(?:\.[0-9]+)?)$/u);
          if (match) details[`server${match[1][0].toUpperCase()}${match[1].slice(1)}Ms`] = Number(match[2]);
        }
      } catch { /* Optional server timing must not change the response. */ }
      safeFinish(value?.status >= 400 ? "failed" : "succeeded", details);
      return value;
    };
    const failed = (error) => {
      safeFinish(error?.name === "AbortError" ? "cancelled" : "failed", {
        ...(Number.isInteger(error?.attachmentUploadStatus) ? { statusCode: error.attachmentUploadStatus } : {}),
        ...(["absent", "expired", "cancelled"].includes(error?.attachmentUploadState)
          ? { uploadState: error.attachmentUploadState } : {}),
        failureKind: error?.name === "AbortError" ? "aborted"
          : error?.name === "TimeoutError" ? "timeout" : "error",
      });
      throw error;
    };
    try {
      const result = operation();
      return result && typeof result.then === "function" ? result.then(succeeded, failed) : succeeded(result);
    } catch (error) { return failed(error); }
  }

  function afterPaint(stage, action, started, commandId, metadata = {}, observe = null, isCurrent = null, onSettled = null) {
    // A hidden WebView cannot paint. Never leave per-event frame callbacks
    // accumulating while it is suspended; the immediate stage remains recorded.
    if (pendingPaints.size >= BATCH_SIZE) { droppedCount += 1; return false; }
    const finishSpan = begin(stage, action, commandId, started, metadata);
    const finish = (outcome, details) => {
      finishSpan(outcome, details);
      try { onSettled?.(outcome); } catch { /* One observer cannot interrupt other paint records. */ }
    };
    if (global.document?.hidden) { finish("cancelled", { failureKind: "hidden" }); return false; }
    const entry = { frame: null, finish };
    pendingPaints.add(entry);
    entry.frame = global.requestAnimationFrame(() => {
      if (!pendingPaints.has(entry)) return;
      entry.frame = global.requestAnimationFrame(() => {
        if (!pendingPaints.delete(entry)) return;
        if (global.document?.hidden) { finish("cancelled", { failureKind: "hidden" }); return; }
        let current = true;
        try { if (isCurrent) current = isCurrent() === true; } catch { current = false; }
        if (!current) { finish("cancelled", { failureKind: "superseded", view: view() }); return; }
        try {
          const observation = observe?.();
          finish(observation?.outcome ?? "succeeded", observation?.metadata);
        } catch {
          finish("failed", { failureKind: "error" });
        }
      });
    });
    return true;
  }

  function rememberResourceEntries(entries) {
    for (const entry of entries) {
      if (entry.initiatorType !== "fetch") continue;
      for (const watched of watchedResources) {
        if (entry.name === watched.name && watched.matches(entry)) watched.entry = entry;
      }
    }
  }

  function watchResource(name, matches = () => true) {
    const latest = () => global.performance.getEntriesByName?.(name, "resource")?.findLast(matches);
    if (watchedResources.size >= BATCH_SIZE || !global.PerformanceObserver?.supportedEntryTypes?.includes("resource")) {
      return latest;
    }
    const watched = { name, matches, entry: null };
    watchedResources.add(watched);
    if (!resourceObserver) {
      try {
        resourceObserver = new global.PerformanceObserver(list => rememberResourceEntries(list.getEntries()));
        resourceObserver.observe({ type: "resource" });
      } catch { resourceObserver = null; }
    }
    return () => {
      if (resourceObserver) rememberResourceEntries(resourceObserver.takeRecords());
      watchedResources.delete(watched);
      if (watchedResources.size === 0 && resourceObserver) {
        resourceObserver.disconnect();
        resourceObserver = null;
      }
      return watched.entry ?? latest();
    };
  }

  function interaction(event) {
    const target = event.target?.closest?.("button, a, summary, select, input, form, [role='button']");
    if (!target || (event.type === "change" && !target.matches("select, input[type='checkbox'], input[type='radio']"))) return;
    const action = targets.find(([selector]) => target.closest(selector))?.[1] || "control";
    const commandId = newId();
    const started = now();
    // Native dispatch may run a microtask checkpoint between capture and the
    // target listener. Consumers can carry this event's trace past that boundary.
    const captured = Object.freeze({ commandId, started });
    interactionEvents.set(event, captured);
    recentInteractions.push(captured);
    if (recentInteractions.length > BATCH_SIZE) recentInteractions.shift();
    record("ui-interaction", action, 0, commandId, { trigger: event.type });
    // Only the synchronous event dispatch shares this identity. An unrelated
    // later event must never be attributed to an earlier user action.
    activeId = commandId;
    global.queueMicrotask(() => { if (activeId === commandId) activeId = ""; });
    afterPaint("ui-render", action, started, commandId, { trigger: "next-paint" });
  }

  for (const name of ["click", "change", "submit"]) {
    global.document?.addEventListener(name, interaction, { capture: true, passive: true });
  }
  if (global.PerformanceObserver?.supportedEntryTypes?.includes("longtask")) {
    try {
      const observer = new global.PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const ended = entry.startTime + entry.duration;
          const interaction = recentInteractions.findLast((item) => item.started >= entry.startTime && item.started <= ended);
          record("ui-long-task", "main-thread", entry.duration, interaction?.commandId, {},
            Math.round(global.performance.timeOrigin + ended));
        }
      });
      observer.observe({ type: "longtask", buffered: true });
    } catch { /* Unsupported WebViews retain interaction and render timings. */ }
  }
  global.document?.addEventListener("visibilitychange", () => {
    if (global.document.hidden) {
      finishScrollGesture("cancelled");
      suspendRenderSamples();
      for (const entry of pendingPaints.values()) {
        global.cancelAnimationFrame?.(entry.frame);
        entry.finish("cancelled", { failureKind: "hidden" });
      }
      pendingPaints.clear();
      void flush();
    } else {
      scheduleRenderSample();
    }
  });
  global.addEventListener?.("pageshow", scheduleRenderSample);
  global.addEventListener?.("pagehide", () => {
    finishScrollGesture("cancelled");
    suspendRenderSamples();
    void flush();
  });

  global.AgentHubCommandTrace = Object.freeze({
    noteScrollGesture,
    record, measure, upload, afterPaint, watchResource, now, newId, surface,
    bindDocument(documentInstanceId, clientAssetRevision) {
      documentContext = { documentInstanceId, clientAssetRevision };
      scheduleRenderSample();
    },
    countStreamCardRenders({ tabs = 0, activity = 0 }) {
      if (renderSampleStarted === undefined) return;
      renderWork.streamTabRenderCount += tabs;
      renderWork.activityCardRenderCount += activity;
    },
    http(action, operation, commandId) {
      return measure("ui-control", action, operation, commandId, (response) => ({
        outcome: response.status >= 400 ? "failed" : "succeeded",
        metadata: { statusCode: response.status },
      }));
    },
    currentId: () => activeId,
    interactionFor: (event) => interactionEvents.get(event),
    intent(type, detail, operation, commandId) {
      const group = String(type).split(":")[0];
      return measure("ui-interaction", intentGroups.has(group) ? `${group}-intent` : "intent", operation,
        type === "message:send" ? detail.requestId : commandId);
    },
    objectId: (object) => object && typeof object === "object" ? objectIds.get(object) : undefined,
    associate(object, commandId) {
      if (object && typeof object === "object") objectIds.set(object, commandId);
      if (object?.snapshot && typeof object.snapshot === "object") objectIds.set(object.snapshot, commandId);
      if (object?.history && typeof object.history === "object") objectIds.set(object.history, commandId);
      return object;
    },
    ack(commandId, timing, outcome, metadata) {
      const observedAtMs = Date.now();
      enqueue({ commandId, stage: "client-ack", outcome, surface: surface(), observedAtMs, metadata, timing: {
        ...timing, clientAckAtMs: observedAtMs, clientAckMonotonicMs: now(),
      } });
    },
    bindReporter(value) { reporter = value; schedule(); },
    flush,
    diagnostics: () => ({ pending: pending.length, retainedUpload: retainedUploadEvents.size,
      paintPending: pendingPaints.size,
      flushing, droppedCount, reportedCount, failedBatches }),
  });
})(window);
