import { setImmediate } from "node:timers/promises";
import { canonicalPath } from "../infrastructure/filesystem/config.mjs";
import {
  taskCatalogTitleSignature,
} from "../domain/task-catalog-titles.mjs";
import {
  taskOrderingActivityAtMs,
} from "../application/task-catalog-projection.mjs";
import { catalogEntryIsSelected } from "../domain/task-catalog-identity.mjs";
import { statusTaskEntries } from "../interfaces/telegram/task-catalog-presentation.mjs";
import { taskDisplayTitle } from "../domain/task-display-title.mjs";
import { updateTaskRunTitle } from "../domain/task-runs.mjs";

export function createTaskCatalogFinalizationComposition({
  projects,
  titleReconcileIntervalMs,
  journalDatabaseFile,
  projectionProjectRoots,
  workLogUsageStore,
  taskRuns,
  savedLastTaskMessageRecord,
  deferredTaskMessageAtMs,
  selectedTask,
  getActiveThreadTitle,
  selectionStore,
  taskSyncStore,
  saveState,
  commandTrace = null,
  logger = console,
}) {
  let synchronizedTitleSignature = "";
  let titlesSynchronizedAt = 0;
  let titleProjectionPending = false;
  let pendingCatalog = null;
  let titleDrain = null;

  function span(stage, traceCommandId, metadata = {}) {
    return commandTrace?.startBestEffortSpan?.({
      commandId: traceCommandId, stage, transport: "server-runtime", metadata, recordStarted: true,
    });
  }

  function reconcileTitles(entries, { traceCommandId = "" } = {}) {
    const queue = span("task-catalog-title-queue", traceCommandId, { projectCount: projects.length });
    pendingCatalog?.queue?.finish({ outcome: "succeeded", metadata: { superseded: true } });
    pendingCatalog = {
      entries: entries.map(({ provider, threadId, projectRoot, title }) => ({ provider, threadId, projectRoot, title })),
      traceCommandId, queue,
    };
    // One in-flight catalog and the latest published catalog, independent of
    // the refresh promise. A later rename is applied after an older write.
    titleDrain ??= setImmediate().then(drainTitles);
    return titleDrain;
  }

  async function drainTitles() {
    try {
      while (pendingCatalog) {
        const { entries, traceCommandId, queue } = pendingCatalog;
        pendingCatalog = null;
        queue?.finish({ outcome: "succeeded" });
        const run = span("task-catalog-title-reconcile", traceCommandId, {
          projectCount: projects.length, titleCount: entries.length,
        });
        try {
          await synchronizeTitles(entries, traceCommandId);
          run?.finish({ outcome: titleProjectionPending ? "failed" : "succeeded" });
        } catch (error) {
          titleProjectionPending = true;
          run?.finish({ outcome: "failed" });
          logger.warn("Journal title reconciliation failed; it will be retried on the next catalog refresh.",
            typeof error?.code === "string" ? error.code : "unknown");
        }
      }
    } finally {
      titleDrain = null;
    }
  }

  async function synchronizeTitles(entries, traceCommandId) {
    const signature = taskCatalogTitleSignature(entries);
    if (!titleProjectionPending && signature === synchronizedTitleSignature
      && Date.now() - titlesSynchronizedAt < titleReconcileIntervalMs) return;

    const paths = new Map();
    const keyFor = (value) => {
      if (!paths.has(value)) {
        const canonical = canonicalPath(value);
        paths.set(value, process.platform === "win32" ? canonical.toLowerCase() : canonical);
      }
      return paths.get(value);
    };
    const titlesByProject = new Map(projects.map(({ path }) => [keyFor(path), []]));
    for (const { provider, threadId, projectRoot, title } of entries) {
      if (projectRoot) titlesByProject.get(keyFor(projectRoot))?.push({ provider, threadId, taskTitle: title });
    }

    let projectionDeferred = false;
    for (const [projectIndex, project] of projects.entries()) {
      const titles = titlesByProject.get(keyFor(project.path));
      const projectSpan = span("task-catalog-title-project", traceCommandId, { projectIndex, titleCount: titles.length });
      try {
        await workLogUsageStore.synchronizeTaskTitlesAndProject({
          titles, projectRoot: project.path, journalDatabaseFile, projectionProjectRoots, traceCommandId,
        });
        projectSpan?.finish({ outcome: "succeeded" });
      } catch (error) {
        projectSpan?.finish({ outcome: "failed" });
        if (error?.code !== "JOURNAL_PROJECTION_CONFLICT") throw error;
        projectionDeferred = true;
        logger.warn("Journal title projection deferred after a revision conflict; the catalog is already saved.");
      }
    }
    titleProjectionPending = projectionDeferred;
    if (!projectionDeferred) {
      synchronizedTitleSignature = signature;
      titlesSynchronizedAt = Date.now();
    }
  }

  async function finalize(mergedEntries, { traceCommandId = "" } = {}) {
    let nextCatalog = mergedEntries;
    for (const entry of nextCatalog) {
      entry.displayTitle = taskDisplayTitle(entry);
      taskRuns.bindStream?.(entry);
      entry.orderingActivityAtMs = taskOrderingActivityAtMs(entry, {
        run: taskRuns.forTask(entry),
        lastMessage: savedLastTaskMessageRecord(entry),
        userMessageAtMs: deferredTaskMessageAtMs(entry),
      });
    }
    nextCatalog = statusTaskEntries(nextCatalog, nextCatalog.length);
    let titleChanged = false;
    for (const run of taskRuns.values()) {
      const entry = nextCatalog.find((item) => catalogEntryIsSelected(item, run));
      if (entry) titleChanged = updateTaskRunTitle(run, entry.displayTitle) || titleChanged;
    }
    const current = nextCatalog.find((entry) => catalogEntryIsSelected(entry, selectedTask()));
    if (current?.streamId && current.streamId !== selectionStore.streamId) {
      selectionStore.setThread(current.threadId, {
        provider: current.provider,
        streamId: current.streamId,
      });
      titleChanged = true;
    }
    if (current?.displayTitle && current.displayTitle !== getActiveThreadTitle()) {
      selectionStore.setTitle(current.displayTitle);
      titleChanged = true;
    }
    const save = span("task-catalog-durable-save", traceCommandId, { entryCount: nextCatalog.length });
    const timing = {};
    const onTiming = save ? ({ queueWaitMs, executionMs, contentionWaitMs }) => {
      Object.assign(timing, { catalogQueueWaitMs: queueWaitMs, catalogExecutionMs: executionMs,
        catalogContentionWaitMs: contentionWaitMs });
    } : null;
    try {
      await taskSyncStore.recordCatalog(nextCatalog, undefined, { onTiming });
      if (titleChanged) await saveState();
      save?.finish({ outcome: "succeeded", metadata: timing });
    } catch (error) {
      save?.finish({ outcome: "failed", metadata: timing });
      throw error;
    }
    return nextCatalog;
  }

  return { finalize, reconcileTitles };
}
