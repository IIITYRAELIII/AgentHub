import { generatedImagePathIdentity } from "./codex-generated-image-path.mjs";

export const CODEX_TERMINAL_ATTACHMENT_TAIL_BYTES = 16 * 1024 * 1024;
export const CODEX_TERMINAL_ATTACHMENT_RETRY_DELAYS_MS = Object.freeze([0, 100, 300, 600, 1_000, 2_000]);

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

export function createCodexTerminalAttachmentResolver({
  knownRolloutPath,
  readRolloutActivity,
  readTerminalRolloutActivity = readRolloutActivity,
  importAttachments,
  retryDelaysMs = CODEX_TERMINAL_ATTACHMENT_RETRY_DELAYS_MS,
  wait = delay,
  logger = console,
}) {
  return async function resolveCodexTerminalAttachments(run, turnId, {
    foreground = false, onRolloutTiming, onRolloutLookup, imageGenerationCount = 0,
    verifySnapshotCompleteness = false, onSettled,
  } = {}) {
    let bestAttachments = [];
    try {
      const normalizedTurnId = String(turnId ?? "").trim();
      const exactSources = (Array.isArray(run?.generatedImageSources)
        ? run.generatedImageSources
        : []).filter((source) => (
        source?.type === "generated-path" && String(source.value ?? "").trim()
      ));
      if (exactSources.length) {
        if (typeof importAttachments !== "function") return [];
        const attachments = await importAttachments(exactSources);
        bestAttachments = Array.isArray(attachments) ? attachments.map((attachment) => ({ ...attachment })) : [];
        if (!verifySnapshotCompleteness) return bestAttachments;
      }
      // A Stop hook captured an exact set at its own position in the rollout.
      // Keep that set as a seed when the caller has evidence of later outputs.
      const observedSources = verifySnapshotCompleteness
        ? new Map(exactSources.map((source) => [generatedImagePathIdentity(source.value), source])) : null;
      const delays = run?.historicalRecovery === true ? retryDelaysMs.slice(0, 1) : retryDelaysMs;
      for (const retryDelayMs of delays) {
        if (retryDelayMs > 0) await wait(retryDelayMs);
        const rolloutPath = String(run?.rolloutPath ?? "").trim()
          || (onRolloutLookup
            ? await onRolloutLookup(() => knownRolloutPath?.(run?.threadId, run?.startedAt))
            : await knownRolloutPath?.(run?.threadId, run?.startedAt));
        if (!rolloutPath) continue;
        const options = {
          ...(onSettled ? { exactTerminalTurnId: normalizedTurnId } : {}),
          freshnessMs: Number.POSITIVE_INFINITY,
          tailBytes: CODEX_TERMINAL_ATTACHMENT_TAIL_BYTES,
          reparseTail: true,
        };
        const activity = foreground
          ? await readTerminalRolloutActivity(rolloutPath, options, onRolloutTiming)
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
          imageTools.filter((item) => item.status === "completed").length);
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
        const attachments = await importAttachments(observedSources ? [...observedSources.values()] : sources);
        if (Array.isArray(attachments) && attachments.length) {
          if (observedSources) {
            const byId = new Map(bestAttachments.map((attachment) => [attachment.id, attachment]));
            for (const attachment of attachments) {
              if (!attachment.missing || !byId.has(attachment.id)) byId.set(attachment.id, { ...attachment });
            }
            bestAttachments = [...byId.values()];
            const availableCount = bestAttachments.filter((attachment) => !attachment.missing).length;
            if (!pendingImage && availableCount >= Math.max(expectedImages, observedSources.size)) {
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
      logger.error(`Cannot capture terminal attachments for Codex turn ${turnId}:`, error.message);
      return verifySnapshotCompleteness ? bestAttachments : [];
    }
  };
}
