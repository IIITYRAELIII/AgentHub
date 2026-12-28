import path from "node:path";
import { stat } from "node:fs/promises";
import { generatedImagePathIdentity } from "./codex-generated-image-path.mjs";
import { codexTerminalTraceInput } from "./codex-terminal-trace.mjs";

export const CODEX_TERMINAL_ATTACHMENT_TAIL_BYTES = 16 * 1024 * 1024;
export const CODEX_TERMINAL_ATTACHMENT_RETRY_DELAYS_MS = Object.freeze([0, 100, 300, 600, 1_000, 2_000]);
const NON_GENERATING_TERMINAL_ITEMS = new Set(["userMessage", "agentMessage", "plan", "reasoning", "contextCompaction"]);

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function exactTurnFinalized(activity, turnId) {
  return Object.prototype.hasOwnProperty.call(activity?.finalMessages ?? {}, turnId);
}

function imageGenerationTools(activity, turnId) {
  return (Array.isArray(activity?.activityGroups?.[turnId]) ? activity.activityGroups[turnId] : [])
    .flatMap((group) => Array.isArray(group?.activities) ? group.activities : [])
    .filter((item) => (
      item?.type === "tool"
      && item?.detail === "image_gen__imagegen"
    ));
}

export function codexTerminalAttachmentSources(activity, turnId) {
  return (Array.isArray(activity?.generatedImageSources?.[turnId])
    ? activity.generatedImageSources[turnId]
    : [])
    .filter((source) => source?.type === "generated-path")
    .map((source) => ({ ...source }));
}

function completedGeneratedImagePath(item) {
  const saved = item?.type === "imageGeneration" && item.status === "completed"
    && item.failure == null && typeof item.savedPath === "string" ? item.savedPath.trim() : "";
  return saved ? generatedImagePathIdentity(path.resolve(saved)) : "";
}

export function createCodexGeneratedImageCapture({ importAttachments, commandTrace, logger = console }) {
  const runs = new WeakMap();
  function observe(run, threadId, turnId, item, completedAtMs) {
    const value = completedGeneratedImagePath(item);
    if (!value || !threadId || !turnId || threadId !== run.threadId || turnId !== run.turnId) return;
    let images = runs.get(run);
    if (!images || images.turnId !== turnId || images.threadId !== threadId) {
      images = { turnId, threadId, files: new Map() };
      runs.set(run, images);
    }
    if (images.files.size >= 8 || images.files.has(value)) return;
    images.complete = false;
    const file = { attachment: null };
    images.files.set(value, file);
    const input = commandTrace && codexTerminalTraceInput(run, turnId, "codex-image-import");
    const span = input && commandTrace.startBestEffortSpan({ ...input, recordStarted: true });
    const onGeneratedImageReady = input && ((mtimeMs) => {
      const observedAtMs = Math.trunc(mtimeMs);
      if (!Number.isSafeInteger(observedAtMs) || observedAtMs < 0) return;
      commandTrace.recordBestEffort({
        ...input, stage: "codex-image-file-ready", outcome: "succeeded", observedAtMs,
        metadata: { ...input.metadata, ...(Number.isSafeInteger(completedAtMs) ? { completedAtMs } : {}) },
      });
    });
    file.done = Promise.resolve().then(() => importAttachments([{ type: "generated-path", value }], {
      onGeneratedImageReady,
    })).then(([attachment] = []) => {
      if (attachment && !attachment.missing) file.attachment = attachment;
      span?.finish({ outcome: file.attachment ? "succeeded" : "failed" });
    }).catch(() => {
      span?.finish({ outcome: "failed" });
      logger.warn?.("Cannot import completed Codex ImageGen output for its exact turn");
    });
  }
  function confirm(run, threadId, turn) {
    const images = runs.get(run);
    if (!images || turn?.itemsView !== "full" || threadId !== run.threadId || turn.id !== run.turnId
      || images.threadId !== threadId || images.turnId !== turn.id || !Array.isArray(turn.items)) return;
    images.complete = false;
    const paths = new Set();
    for (const item of turn.items) {
      if (NON_GENERATING_TERMINAL_ITEMS.has(item?.type)) continue;
      // Other tools can publish legacy generated outputs in the rollout.
      const saved = completedGeneratedImagePath(item);
      if (!saved) return;
      paths.add(saved);
    }
    images.complete = paths.size === images.files.size && [...images.files.keys()].every((value) => paths.has(value));
  }
  function read(run, turnId) {
    const images = runs.get(run);
    if (!images || images.turnId !== turnId || images.threadId !== run.threadId) return null;
    const files = [...images.files.values()];
    const available = () => [...new Map(files.flatMap((file) =>
      file.attachment ? [[file.attachment.id, file.attachment]] : [])).values()];
    const attachments = available();
    return {
      attachments,
      expectedCount: files.length,
      sources: [...images.files.keys()].map(value => ({ type: "generated-path", value })),
      complete: images.complete,
      ...(attachments.length < files.length
        ? { finish: async () => { await Promise.all(files.map((file) => file.done)); return available(); } }
        : {}),
    };
  }
  return { observe, confirm, read };
}

async function fileRevision(file) {
  const info = await stat(file, { bigint: true }).catch(() => null);
  return info?.isFile() && info.size > 0n
    ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":") : null;
}

async function revisionOfImages(files) {
  const revisions = await Promise.all(files.map(fileRevision));
  return revisions.every(Boolean) ? revisions.join("|") : null;
}

export function createCodexTerminalAttachmentResolver({
  knownRolloutPath,
  readRolloutActivity,
  readTerminalRolloutActivity = readRolloutActivity,
  readAttachmentRecoveryActivity = readRolloutActivity,
  importAttachments,
  retryDelaysMs = CODEX_TERMINAL_ATTACHMENT_RETRY_DELAYS_MS,
  wait = delay,
  logger = console,
}) {
  // A completed native item can carry the saved path but no call_id. Keep
  // polling for late output without re-importing the same proven files.
  const pendingImages = new Map();
  return async function resolveCodexTerminalAttachments(run, turnId, {
    foreground = false, onRolloutTiming, onRolloutLookup, imageGenerationCount = 0,
    verifySnapshotCompleteness = false, onSettled, onRecoveryCheck,
  } = {}) {
    let bestAttachments = [];
    try {
      const normalizedTurnId = String(turnId ?? "").trim();
      const exactSources = (Array.isArray(run?.generatedImageSources)
        ? run.generatedImageSources
        : []).filter((source) => (
        source?.type === "generated-path" && String(source.value ?? "").trim()
      ));
      const historical = run?.historicalRecovery === true && verifySnapshotCompleteness
        && onSettled && !foreground && !run.nativeCaptureComplete;
      const key = historical && JSON.stringify([run.threadId, normalizedTurnId]);
      let checkedPath;
      let rolloutRevision;
      let identity;
      if (historical) {
        const lookup = () => knownRolloutPath?.(run.threadId, run.startedAt);
        checkedPath = String(run.rolloutPath ?? "").trim() || await (onRolloutLookup ? onRolloutLookup(lookup) : lookup());
        const previous = pendingImages.get(key);
        pendingImages.delete(key);
        if (checkedPath) {
          identity = JSON.stringify([checkedPath, imageGenerationCount, exactSources.map(source => source.value)]);
          rolloutRevision = await fileRevision(checkedPath);
          if (rolloutRevision && previous?.identity === identity && previous.revision === rolloutRevision
              && await revisionOfImages(previous.files) === previous.images) {
            pendingImages.set(key, previous);
            onRecoveryCheck?.("image-evidence", { reusedImages: true });
            return previous.attachments.map(item => ({ ...item }));
          }
        }
      }
      if (exactSources.length) {
        if (typeof importAttachments !== "function") return [];
        const attachments = await importAttachments(exactSources);
        bestAttachments = Array.isArray(attachments) ? attachments.map((attachment) => ({ ...attachment })) : [];
        if (onSettled && run.nativeCaptureComplete === true) {
          if (bestAttachments.filter(item => !item.missing).length >= Math.max(exactSources.length, imageGenerationCount)) {
            onSettled();
          }
          return bestAttachments;
        }
        if (!verifySnapshotCompleteness) return bestAttachments;
      }
      // A Stop hook captured an exact set at its own position in the rollout.
      // Keep that set as a seed when the caller has evidence of later outputs.
      const observedSources = verifySnapshotCompleteness
        ? new Map(exactSources.map((source) => [generatedImagePathIdentity(source.value), source])) : null;
      const delays = run?.historicalRecovery === true ? retryDelaysMs.slice(0, 1) : retryDelaysMs;
      for (const retryDelayMs of delays) {
        if (retryDelayMs > 0) await wait(retryDelayMs);
        const rolloutPath = historical ? checkedPath : String(run?.rolloutPath ?? "").trim()
          || (onRolloutLookup
            ? await onRolloutLookup(() => knownRolloutPath?.(run?.threadId, run?.startedAt))
            : await knownRolloutPath?.(run?.threadId, run?.startedAt));
        if (!rolloutPath) {
          onRecoveryCheck?.("rollout-not-found");
          continue;
        }
        const options = {
          ...(onSettled ? { exactTerminalTurnId: normalizedTurnId } : {}),
          freshnessMs: Number.POSITIVE_INFINITY,
          tailBytes: CODEX_TERMINAL_ATTACHMENT_TAIL_BYTES,
          reparseTail: true,
        };
        const activity = foreground
          ? await readTerminalRolloutActivity(rolloutPath, options, onRolloutTiming)
          : run?.historicalRecovery === true && onSettled
            ? await readAttachmentRecoveryActivity(rolloutPath, { ...options, attachmentRecoveryThreadId: run.threadId })
            : await readRolloutActivity(rolloutPath, options);
        const sources = codexTerminalAttachmentSources(activity, normalizedTurnId);
        for (const source of sources) observedSources?.set(generatedImagePathIdentity(source.value), source);
        const imageTools = imageGenerationTools(activity, normalizedTurnId);
        const terminalStatus = activity?.terminalStatusesByTurnId?.[normalizedTurnId];
        const aborted = terminalStatus === "aborted";
        const finalObserved = exactTurnFinalized(activity, normalizedTurnId);
        const pendingImage = (aborted || verifySnapshotCompleteness) && (activity?.ambiguousGeneratedImageOwner
          || activity?.pendingGeneratedImageTurnIds?.includes(normalizedTurnId));
        const expectedImages = Math.max(aborted || onSettled ? imageGenerationCount || 0 : 0,
          activity.expectedGeneratedImageCount ?? 0, imageTools.filter((item) => item.status === "completed").length);
        onRecoveryCheck?.(activity.sourceUnavailable ? "rollout-unavailable"
          : sources.length || pendingImage || expectedImages ? "image-evidence" : "turn-evidence-incomplete");
        if (!sources.length) {
          const settled = aborted
            ? !activity.sourceUnavailable && !pendingImage && !imageTools.length
            : finalObserved || Boolean(onSettled && terminalStatus);
          const availableCount = onSettled ? bestAttachments.filter(item => !item.missing).length : 0;
          if (settled && !activity.sourceUnavailable && !pendingImage
            && availableCount >= Math.max(expectedImages, onSettled ? observedSources?.size ?? 0 : 0)) {
            onSettled?.();
            return verifySnapshotCompleteness ? bestAttachments : [];
          }
          continue;
        }
        if (typeof importAttachments !== "function") return [];
        const files = [];
        const attachments = await importAttachments(observedSources ? [...observedSources.values()] : sources,
          historical ? { onGeneratedImageFiles: (source, target) => files.push(source, target) } : undefined);
        if (Array.isArray(attachments) && attachments.length) {
          if (observedSources) {
            const byId = new Map(bestAttachments.map((attachment) => [attachment.id, attachment]));
            for (const attachment of attachments) {
              if (!attachment.missing || !byId.has(attachment.id)) byId.set(attachment.id, { ...attachment });
            }
            bestAttachments = [...byId.values()];
            const availableCount = bestAttachments.filter((attachment) => !attachment.missing).length;
            const completeSet = availableCount >= Math.max(expectedImages, observedSources.size);
            if (historical && pendingImage && completeSet && !activity.sourceUnavailable && terminalStatus
                && files.length === observedSources.size * 2 && rolloutRevision
                && bestAttachments.every(item => !item.missing)) {
              const images = await revisionOfImages(files);
              if (images && await fileRevision(checkedPath) === rolloutRevision) {
                pendingImages.set(key, { identity, revision: rolloutRevision, files, images,
                  attachments: bestAttachments.map(item => ({ ...item })) });
                if (pendingImages.size > 128) pendingImages.delete(pendingImages.keys().next().value);
              }
            }
            if (!pendingImage && completeSet) {
              if (!activity.sourceUnavailable && (finalObserved || terminalStatus)) onSettled?.();
              return bestAttachments;
            }
          } else {
            bestAttachments = attachments.map((attachment) => ({ ...attachment }));
            if (!pendingImage && bestAttachments.length >= Math.max(1, expectedImages)) return bestAttachments;
          }
        }
      }
      return bestAttachments;
    } catch (error) {
      onRecoveryCheck?.("read-failed");
      logger.error(`Cannot capture terminal attachments for Codex turn ${turnId}:`, error.message);
      return verifySnapshotCompleteness ? bestAttachments : [];
    }
  };
}
