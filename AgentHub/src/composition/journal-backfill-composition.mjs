import { setImmediate } from "node:timers/promises";
import { WORK_LOG_ACCOUNTING_PROJECTION_VERSION } from "../domain/quota-units.mjs";
import { scanPricingUsageInWorker } from "../providers/codex/codex-historical-backfill.mjs";
import {
  findCodexRolloutPath,
  scanCodexTurnPricingMetadata,
} from "../providers/codex/codex-turn-usage.mjs";

export function createJournalBackfillComposition({
  projects,
  workLogUsageStore,
  projectionProjectRoots,
  logger = console,
  commandTrace = null,
}) {
  let attempted = false;
  const measure = (stage, metadata, operation) => commandTrace?.measureBestEffort
    ? commandTrace.measureBestEffort({ commandId: "startup-provider-metadata", stage,
      transport: "server-runtime", metadata }, operation) : operation();

  async function backfill(codexThreads, { signal, propagateErrors = false } = {}) {
    signal?.throwIfAborted();
    if (attempted) return;
    attempted = true;
    try {
      const missing = await measure("pricing-missing-turns", {}, () => workLogUsageStore.missingPricingTurns({ provider: "codex" }));
      const missingByThread = new Map();
      for (const item of missing) {
        const values = missingByThread.get(item.threadId) ?? [];
        values.push(item);
        missingByThread.set(item.threadId, values);
      }
      const threadsById = new Map(
        (codexThreads ?? []).map((thread) => [String(thread.id), thread]),
      );
      const resolved = [];
      for (const [threadId, turns] of missingByThread) {
        await setImmediate(undefined, { signal });
        signal?.throwIfAborted();
        let rolloutPath = String(threadsById.get(threadId)?.path ?? "").trim();
        if (!rolloutPath) rolloutPath = await findCodexRolloutPath(threadId, turns[0]?.startedAt);
        if (!rolloutPath) continue;
        const turnIds = turns.map(item => item.turnId);
        const recoverUsageIds = turns.filter(item => item.recoverUsage).map(item => item.turnId);
        const metrics = { threadId, turnCount: turns.length };
        const options = { signal, onReadBytes: bytes => { metrics.readBytes = bytes; } };
        const metadata = await measure("pricing-rollout-scan", metrics, () => recoverUsageIds.length
          ? scanPricingUsageInWorker(rolloutPath, threadId, turnIds, recoverUsageIds, options)
          : scanCodexTurnPricingMetadata(rolloutPath, turnIds, options));
        for (const item of turns) {
          const pricing = metadata.get(item.turnId);
          if (pricing?.model || pricing?.exactUsage) resolved.push({ ...item, ...pricing });
        }
      }
      for (const project of projects) {
        await setImmediate(undefined, { signal });
        signal?.throwIfAborted();
        await measure("pricing-metadata-project", { turnCount: resolved.length }, () => workLogUsageStore.synchronizePricingMetadataAndProject({
          items: resolved,
          projectRoot: project.path,
          projectionProjectRoots,
        }));
      }

      // Prices are derived from immutable token facts. A shipped tariff change
      // needs one full projection even when every turn already has metadata.
      if (projects.length && typeof workLogUsageStore.pricingProjectionVersion === "function"
        && await workLogUsageStore.pricingProjectionVersion() !== WORK_LOG_ACCOUNTING_PROJECTION_VERSION) {
        signal?.throwIfAborted();
        await measure("pricing-version-project", {}, () => workLogUsageStore.project(null, {
          projectRoot: projects[0].path, projectionProjectRoots,
        }));
      }
      if (resolved.length) {
        logger.log(`Backfilled credit pricing metadata for ${resolved.length} journal turn(s)`);
      }
    } catch (error) {
      attempted = false;
      logger.error("Cannot backfill journal credit pricing metadata:", error.message);
      if (propagateErrors) throw error;
    }
  }

  return { backfill };
}
