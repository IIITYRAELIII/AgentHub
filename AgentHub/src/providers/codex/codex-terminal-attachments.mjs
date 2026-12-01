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
    foreground = false, onRolloutTiming, imageGenerationCount = 0,
  } = {}) {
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
        return Array.isArray(attachments)
          ? attachments.map((attachment) => ({ ...attachment }))
          : [];
      }
      let bestAttachments = [];
      const delays = run?.historicalRecovery === true ? retryDelaysMs.slice(0, 1) : retryDelaysMs;
      for (const retryDelayMs of delays) {
        if (retryDelayMs > 0) await wait(retryDelayMs);
        const rolloutPath = String(run?.rolloutPath ?? "").trim()
          || await knownRolloutPath?.(run?.threadId, run?.startedAt);
        if (!rolloutPath) continue;
        const options = {
          freshnessMs: Number.POSITIVE_INFINITY,
          tailBytes: CODEX_TERMINAL_ATTACHMENT_TAIL_BYTES,
          reparseTail: true,
        };
        const activity = foreground
          ? await readTerminalRolloutActivity(rolloutPath, options, onRolloutTiming)
          : await readRolloutActivity(rolloutPath, options);
        const sources = codexTerminalAttachmentSources(activity, normalizedTurnId);
        const imageTools = imageGenerationTools(activity, normalizedTurnId);
        const aborted = activity?.terminalStatusesByTurnId?.[normalizedTurnId] === "aborted";
        const pendingImage = aborted && (activity.ambiguousGeneratedImageOwner
          || activity.pendingGeneratedImageTurnIds?.includes(normalizedTurnId));
        const expectedImages = Math.max(aborted ? imageGenerationCount || 0 : 0,
          imageTools.filter((item) => item.status === "completed").length);
        if (!sources.length) {
          const settled = aborted
            ? !activity.sourceUnavailable && !pendingImage && !imageTools.length
            : exactTurnFinalized(activity, normalizedTurnId);
          if (settled && expectedImages === 0) {
            return [];
          }
          continue;
        }
        if (typeof importAttachments !== "function") return [];
        const attachments = await importAttachments(sources);
        if (Array.isArray(attachments) && attachments.length) {
          bestAttachments = attachments.map((attachment) => ({ ...attachment }));
          if (!pendingImage && bestAttachments.length >= Math.max(1, expectedImages)) return bestAttachments;
        }
      }
      return bestAttachments;
    } catch (error) {
      logger.error(`Cannot capture terminal attachments for Codex turn ${turnId}:`, error.message);
      return [];
    }
  };
}
