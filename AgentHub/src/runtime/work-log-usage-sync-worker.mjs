import crypto from "node:crypto";
import path from "node:path";
import { setImmediate as yieldToWriters } from "node:timers/promises";
import { parentPort, threadId, workerData } from "node:worker_threads";

import {
  normalizePersistedWorkLog,
  normalizedLedger,
  publishedJournalLeaves,
  normalizeProjectRoot,
  projectWorkLogAccountUsage,
  sameProjectRoot,
  syncedUsageRecords,
  taskThreadId,
  WORK_LOG_ACCOUNT_USAGE_PROJECTION_VERSION,
  workLogAccountUsageWindow,
} from "../application/work-log-usage-projection.mjs";
import { renderJournalAtRevision, accountingRecord, journalProjectionVersion } from "../application/incremental-journal-projection.mjs";
import { WORK_LOG_ACCOUNTING_PROJECTION_VERSION } from "../domain/quota-units.mjs";
import { JournalDatabase } from "../infrastructure/persistence/journal-database.mjs";
import { AsyncSqliteMutationQueue } from "../infrastructure/persistence/async-sqlite-mutation-queue.mjs";
import { WorkLogUsageSyncStore } from "../infrastructure/persistence/work-log-usage-sync-store.mjs";
import { readTurnMetadataCandidates, synchronizeTurnMetadata } from "./work-log-turn-metadata.mjs";
import { projectUsageHistory } from "./usage-history-projection.mjs";

const store = new WorkLogUsageSyncStore(workerData);
const journal = new JournalDatabase(workerData.databaseFile, { readOnly: workerData.historyReadOnly });
const journalOperations = new AsyncSqliteMutationQueue();
let usageHistoryMigration = null;
let closing = false;
const workspaceRequests = new Map();
const mutationRequests = new Map();
// One bounded receipt of a verified rendering in this worker lifetime. It
// retains only hashes/scalars, not HTML/facts/records; SQLite remains authority.
// Restart, a failed rendering or any changed dependency requires reconstruction.
let journalReuse = null;
let publishedDay = null;
const preparedUsageFacts = new WeakMap();
// Accounting and sync rows are replaced on correction. Keep costs only for their lifetime.
const usageByRecord = new WeakMap();
// Titles are derived metadata. Keep the journal write lock short even when a
// whole task's history needs renaming, and yield between committed slices.
const TASK_TITLE_WRITE_BATCH = 16;

// An unchanged title only needs journal rows changed after its last successful
// pass. A cold worker reconstructs the checkpoint from the existing SQLite owner.
const checkedTaskTitlesByProject = new Map();

async function synchronizeTaskTitles(payload, measurements = {}, acquireMutation) {
  const startedAt = performance.now();
  const phases = Object.assign(measurements, { metadataReadMs: 0, recordReadMs: 0, normalizeMs: 0, commitMs: 0,
    workerProcessId: process.pid, workerThreadId: threadId, sqlWriteAttempts: 0,
    sqlRowPreparationMs: 0, sqlBeginMs: 0, sqlTransactionMs: 0, sqlMaxTransactionMs: 0, sqlTransactionCount: 0,
    sqlFirstLockAtMs: 0, sqlFirstReleaseAtMs: 0, sqlLastLockAtMs: 0, sqlLastReleaseAtMs: 0, sqlUnreleasedTransactions: 0,
    sqlQueueWaitMs: 0, sqlExecutionMs: 0, sqlRetries: 0, sqlExhausted: 0,
    sqlBeginRefused: 0, sqlRolledBack: 0, sqlCommitted: 0, sqlRollbackRefused: 0,
    titleMetadataPointReads: 0, titleMetadataDeltaReads: 0, titleMetadataRows: 0, mutationOwnerWaitMs: 0, updated: 0 });
  const recordMutationTiming = sample => {
    phases.sqlWriteAttempts += 1;
    phases.sqlRowPreparationMs += sample.rowPreparationMs;
    phases.sqlBeginMs += sample.beginMs;
    phases.sqlTransactionMs += sample.transactionMs;
    phases.sqlMaxTransactionMs = Math.max(phases.sqlMaxTransactionMs, sample.transactionMs);
    phases.sqlBeginRefused += Number(sample.outcome === "begin-refused");
    phases.sqlRolledBack += Number(sample.outcome === "rolled-back");
    phases.sqlCommitted += Number(sample.outcome === "committed");
    phases.sqlRollbackRefused += Number(sample.outcome === "rollback-refused");
    if (sample.lockAcquiredAtMs !== null) {
      phases.sqlTransactionCount += 1;
      if (!phases.sqlFirstLockAtMs) {
        phases.sqlFirstLockAtMs = sample.lockAcquiredAtMs;
        phases.sqlFirstReleaseAtMs = sample.lockReleasedAtMs ?? 0;
      }
      phases.sqlLastLockAtMs = sample.lockAcquiredAtMs;
      phases.sqlLastReleaseAtMs = sample.lockReleasedAtMs ?? 0;
      phases.sqlUnreleasedTransactions += Number(sample.lockReleasedAtMs === null);
    }
  };
  const recordQueueTiming = sample => {
    phases.sqlQueueWaitMs += sample.queueWaitMs;
    phases.sqlExecutionMs += sample.executionMs;
    phases.sqlRetries += sample.retries;
    phases.sqlExhausted += Number(sample.exhausted);
  };
  const measure = async (name, operation) => {
    const start = performance.now();
    try { return await operation(); }
    finally { phases[name] += performance.now() - start; }
  };
  const titles = new Map((payload.titles ?? []).map((item) => {
    const provider = String(item?.provider ?? "").trim().toLowerCase();
    const threadId = String(item?.threadId ?? "").trim();
    const taskTitle = String(item?.taskTitle ?? "").replace(/\s+/g, " ").trim();
    return provider && threadId && taskTitle
      ? [`${provider}\0${threadId}`, { provider, threadId, taskTitle }] : null;
  }).filter(Boolean));
  const expectedRevision = await journalOperations.run(() => journal.currentRevision());
  const source = await journal.projectionSource();
  const covered = source && (!source.projectRoots.some(Boolean)
    || source.projectRoots.some((root) => sameProjectRoot(root, payload.projectRoot)));
  let previous = checkedTaskTitlesByProject.get(payload.projectRoot);
  if (previous && (previous.revision > expectedRevision
    || [...previous.titles.keys()].some(key => !titles.has(key)))) previous = null;
  let latestRelevantRevision = previous?.latestRelevantRevision ?? null;
  const records = [];
  const accountForMetadata = async (title, metadata) => {
    if (!sameProjectRoot(metadata.projectRoot, payload.projectRoot)) return;
    latestRelevantRevision = Math.max(latestRelevantRevision ?? 0, metadata.changedRevision);
    if (metadata.taskTitle === title.taskTitle) return;
    const record = await measure("recordReadMs", () => journal.getRecord(metadata));
    if (!record) return;
    const key = `${record.provider}\0${record.threadId}\0${record.turnId}`;
    const normalized = await measure("normalizeMs", () => normalizePersistedWorkLog({ version: 9, turns: { [key]: record } }, {
      defaultProjectRoot: payload.defaultProjectRoot,
    }));
    if (normalized.ledger.turns[key]) records.push({ ...record, taskTitle: title.taskTitle });
  };
  const changedTitles = [...titles].filter(([key, title]) => previous?.titles.get(key)?.taskTitle !== title.taskTitle)
    .map(([, title]) => title);
  const batch = changedTitles.length > 1
    ? await measure("metadataReadMs", () => journal.taskTitleMetadataForCatalog(changedTitles)) : null;
  if (batch) {
    phases.titleMetadataBatchReads = 1;
    phases.titleMetadataRows += batch.length;
    for (const metadata of batch) {
      await accountForMetadata(titles.get(`${metadata.provider}\0${metadata.taskThreadId}`), metadata);
    }
  } else {
    for (const title of changedTitles) {
      phases.titleMetadataPointReads += 1;
      const rows = await measure("metadataReadMs", () => journal.taskTitleMetadata(title));
      phases.titleMetadataRows += rows.length;
      for (const metadata of rows) await accountForMetadata(title, metadata);
    }
  }
  if (previous && previous.revision < expectedRevision) {
    phases.titleMetadataDeltaReads += 1;
    const delta = await measure("metadataReadMs",
      () => journal.taskTitleMetadataSince(previous.revision, expectedRevision));
    phases.titleMetadataRows += delta.length;
    for (const metadata of delta) {
      const key = `${metadata.provider}\0${metadata.taskThreadId}`;
      const title = titles.get(key);
      if (title && previous.titles.get(key)?.taskTitle === title.taskTitle) {
        await accountForMetadata(title, metadata);
      }
    }
  }
  if (records.length && acquireMutation) await measure("mutationOwnerWaitMs", acquireMutation);
  let revision = expectedRevision;
  for (let offset = 0; offset < records.length; offset += TASK_TITLE_WRITE_BATCH) {
    if (offset > 0) await yieldToWriters();
    const batch = records.slice(offset, offset + TASK_TITLE_WRITE_BATCH);
    const result = await measure("commitMs", () => journalOperations.run(() => journal.upsertRecords(batch,
      { expectedRevision: revision, recordMutationTiming }), { recordMutationTiming: recordQueueTiming }));
    phases.updated += result.upserted;
    revision = result.revision;
  }
  if (phases.updated) latestRelevantRevision = revision;
  checkedTaskTitlesByProject.set(payload.projectRoot, { titles, revision, latestRelevantRevision });
  return {
    revision,
    projectionRequired: phases.updated > 0
      || (latestRelevantRevision !== null && (!covered || latestRelevantRevision > source.revision)),
    ...phases,
    workerThreadId: threadId, durationMs: performance.now() - startedAt,
  };
}

async function projectJournal(payload, id) {
  const startedAt = performance.now();
  const phases = {};
  const measure = async (name, operation) => {
    const start = performance.now();
    try { return await operation(); }
    finally { phases[name] = performance.now() - start; }
  };
  const roots = (payload.projectRoots ?? []).map(root => normalizeProjectRoot(root));
  const recorded = payload.includeNestedProjects && roots.some(Boolean)
    ? await measure("recordedProjectRootsMs", () => journalOperations.run(() => journal.recordedProjectRoots())) : null;
  const requestedRevision = payload.expectedRevision ?? recorded?.revision;
  const configuredRoots = roots.filter(Boolean);
  for (const root of recorded?.roots ?? []) {
    if (roots.some(existing => sameProjectRoot(existing, root))) continue;
    if (configuredRoots.some(configured => {
      const relative = path.relative(configured, root);
      return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    })) roots.push(root);
  }
  const dashBotThreadIds = new Set(payload.dashBotThreadIds ?? []);
  const scope = JSON.stringify([roots, payload.includeClaudeUsage, Boolean(payload.resolveWorkspaces),
    payload.defaultProjectRoot, Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...(dashBotThreadIds.size ? [[...dashBotThreadIds]] : [])]);
  const scoped = roots.some(Boolean);
  const rootMatches = new Map();
  const selectProjectRoot = candidate => {
    if (!rootMatches.has(candidate)) rootMatches.set(candidate, roots.some(root => sameProjectRoot(candidate, root)));
    return rootMatches.get(candidate);
  };
  const selectRecord = record => !scoped || selectProjectRoot(record.projectRoot ?? payload.defaultProjectRoot);
  const accountingProjector = record => accountingRecord(record, payload.defaultProjectRoot);
  // Render filters and workspace bindings change which days to publish. Only
  // the default root changes how accountingRecord normalizes a retained row.
  const inputOptions = { scope, publishedDay, accountingScope: JSON.stringify([payload.defaultProjectRoot]),
    selectRecord, accountingProjector, deferFullTurns: true, expectedRevision: requestedRevision,
    compactAccountingProjector: (record, supplement) => ({
      ...record,
      ...supplement,
      projectRoot: normalizeProjectRoot(supplement.projectRoot ?? record.projectRoot, payload.defaultProjectRoot),
    }),
  };
  phases.accountingIdentityScans = 0;
  phases.accountingDeltaReads = 0;
  phases.accountingCompactRows = 0;
  phases.ledgerReadMs = 0;
  const readInput = async options => {
    const started = performance.now();
    try {
      const input = await journalOperations.run(() => journal.projectionInput(options));
      phases.accountingIdentityScans += input.accountingIdentityScans ?? 0;
      phases.accountingDeltaReads += input.accountingDeltaReads ?? 0;
      phases.accountingCompactRows += input.accountingCompactRows ?? 0;
      return input;
    } finally { phases.ledgerReadMs += performance.now() - started; }
  };
  let input = await readInput(inputOptions);
  const expectedRevision = requestedRevision ?? input.revision;
  inputOptions.expectedRevision = expectedRevision;
  const stale = revision => {
    journalReuse = null;
    return { projected: false, conflict: true, projectionDeferred: true, projectionReused: false,
      reason: "stale-journal-revision", renderSkipped: true, revision, expectedRevision, recordCount: 0,
      accountingRecordsRead: input.accountingRecordsRead ?? 0, factsSourceRead: false,
      accountingPointReads: input.accountingPointReads ?? 0, accountingBulkRead: input.accountingBulkRead ?? false,
      factsReadMs: 0, renderMs: 0, ...phases,
      durationMs: performance.now() - startedAt, workerThreadId: threadId };
  };
  if ((input.full || input.conflict) && input.source?.incrementalVersion === 1 && input.source.scope !== scope) {
    phases.fullRenderReason = "scope";
    const components = ["projectRoots", "includeClaudeUsage", "resolveWorkspaces", "defaultProjectRoot",
      "timeZone", "dashBotThreads"];
    try {
      const previous = JSON.parse(input.source.scope);
      const next = JSON.parse(scope);
      phases.scopeChanges = components.filter((_, index) =>
        JSON.stringify(previous?.[index]) !== JSON.stringify(next[index])).join(",") || "unknown";
    } catch { phases.scopeChanges = "unknown"; }
  } else if (input.full) phases.fullRenderReason = "initial";
  if (input.conflict) return stale(input.revision);
  const readFullInput = () => readInput({ ...inputOptions, full: true });
  let accountingVersionCurrent = await journal.pricingProjectionVersion()
    === WORK_LOG_ACCOUNTING_PROJECTION_VERSION;
  if (!input.full && !accountingVersionCurrent) {
    phases.fullRenderReason = "pricing-version";
    input = await readFullInput();
    if (input.conflict) return stale(input.revision);
  }
  const previousSource = input.source;
  const current = input.current;
  let full = input.full;
  const select = turns => Object.fromEntries(Object.entries(turns).filter(([, record]) => (
    !scoped || selectProjectRoot(record.projectRoot)
  )));
  const accounting = select(input.accounting);
  const bindings = new Map();
  const bindingKey = reference => `${reference.provider}\0${reference.threadId}`;
  const workspaceStartedAt = performance.now();
  phases.workspaceReferenceCount = 0;
  phases.workspaceBatchCount = 0;
  if (payload.resolveWorkspaces) {
    const references = [...new Map(Object.values(accounting).map(record => {
      const reference = { provider: record.provider, threadId: taskThreadId(record), projectRoot: record.projectRoot };
      return [bindingKey(reference), reference];
    })).values()];
    phases.workspaceReferenceCount = references.length;
    try {
      for (let offset = 0; offset < references.length; offset += 128) {
        const batch = references.slice(offset, offset + 128);
        phases.workspaceBatchCount += 1;
        const resolved = await new Promise((resolve, reject) => {
          workspaceRequests.set(id, { resolve, reject });
          parentPort.postMessage({ id, type: "journal-workspaces", references: batch });
        });
        batch.forEach((reference, index) => bindings.set(bindingKey(reference), resolved[index] ?? null));
      }
    } catch (error) {
      error.measurements = { ...phases, workspaceResolveMs: performance.now() - workspaceStartedAt,
        durationMs: performance.now() - startedAt, workerThreadId: threadId };
      throw error;
    }
  }
  phases.workspaceResolveMs = performance.now() - workspaceStartedAt;
  const staleProjectionBeforeRender = revision => ({
    projected: false, conflict: true, projectionDeferred: true, projectionReused: false,
    reason: "stale-journal-revision", renderSkipped: true, revision, expectedRevision, recordCount: 0,
    accountingRecordsRead: input.accountingRecordsRead, factsSourceRead: false,
    accountingPointReads: input.accountingPointReads, accountingBulkRead: input.accountingBulkRead,
    factsReadMs: 0, renderMs: 0, ...phases,
    durationMs: performance.now() - startedAt, workerThreadId: threadId,
  });
  // Workspace callbacks yield to other journal writers. A changed revision is
  // already known to fail the final CAS: avoid reading all usage facts and
  // rendering a journal which cannot be committed. The caller retains its
  // existing bounded retry; the consuming transaction still checks again.
  const observedRevision = await measure("revisionCheckMs", () => journal.currentRevision());
  if (observedRevision !== expectedRevision) {
    journalReuse = null;
    return staleProjectionBeforeRender(observedRevision);
  }
  // Callbacks may let another SQLite owner change markers without changing the
  // journal revision. Initial observations cannot authorize the consuming path.
  accountingVersionCurrent = await journal.pricingProjectionVersion()
    === WORK_LOG_ACCOUNTING_PROJECTION_VERSION;
  // Rebinding existing Threads can affect historical days without a ledger edit.
  // New Threads only affect their dirty dates. Scope/version changes use one rebuild.
  if (!full && (!accountingVersionCurrent
    || (previousSource.bindings ?? []).some(([key, value]) => bindings.has(key)
      && JSON.stringify(bindings.get(key)) !== JSON.stringify(value)))) {
    if (!accountingVersionCurrent) phases.fullRenderReason = "pricing-version";
    else phases.fullRenderReason = "workspace-binding";
    full = true;
    input = await readFullInput();
    if (input.conflict) return stale(input.revision);
  }
  const factsIdentity = await measure("factsRevisionReadMs", () => store.projectionFactsIdentity());
  const accountCatalog = await measure("accountCatalogReadMs", () => journal.accountCatalog());
  const now = payload.now === undefined ? Date.now() : Number(payload.now);
  const options = {
    usageByRecord,
    preferredOpenDate: input.openDate,
    includeClaudeUsage: payload.includeClaudeUsage,
    isBackgroundThread: record => record?.provider === "codex" &&
      (dashBotThreadIds.has(record.threadId) || dashBotThreadIds.has(record.taskThreadId)),
    workspaceResolver: payload.resolveWorkspaces ? (reference) => bindings.get(bindingKey(reference)) : null,
    accountCatalog,
    localDeviceId: payload.localDeviceId,
    localDeviceLabel: payload.localDeviceLabel,
    now,
  };
  const reuseKey = version => {
    const hash = crypto.createHash("sha256");
    hash.update(JSON.stringify([scope, version,
      payload.localDeviceId, payload.localDeviceLabel, new Date().toLocaleDateString("ru-RU")]));
    // Hash each existing scalar binding/catalog object; retain no second set.
    for (const entry of bindings) hash.update(JSON.stringify(entry));
    for (const account of accountCatalog) hash.update(JSON.stringify(account));
    return hash.digest("hex");
  };
  phases.reuseCheckMs = 0;
  const reuseCandidate = journalReuse;
  const reuseEligible = !full && input.dirtyDates.length === 0 && accountingVersionCurrent
    && expectedRevision === input.revision && expectedRevision === reuseCandidate?.revision
    && reuseCandidate.key === reuseKey(current?.version)
    && factsIdentity.revision === reuseCandidate.factsRevision
    && factsIdentity.generation === reuseCandidate.factsGeneration
    && Number.isSafeInteger(now) && now >= reuseCandidate.window.from && now < reuseCandidate.window.until;
  if (reuseEligible && await measure("reuseCheckMs", () => journal.projectionReuseFence({
      revision: expectedRevision, factsRevision: factsIdentity.revision, factsGeneration: factsIdentity.generation,
      pricingProjectionVersion: WORK_LOG_ACCOUNTING_PROJECTION_VERSION,
    }).catch(() => false))) {
    return {
      projected: false, reason: "unchanged", projectionReused: true,
      version: current.version, revision: expectedRevision,
      recordCount: 0, accountingRecordsRead: input.accountingRecordsRead,
      accountingPointReads: input.accountingPointReads, accountingBulkRead: input.accountingBulkRead,
      projectionMode: "days", changedDayCount: 0, invalidRecordCount: 0, invalidRecordReasonCounts: {},
      eventCount: reuseCandidate.eventCount, factsSourceRead: false,
      factsCacheBytes: reuseCandidate.factsCacheBytes, factsCacheRetained: reuseCandidate.factsCacheRetained,
      ...phases, factsReadMs: 0, renderMs: 0, durationMs: performance.now() - startedAt, workerThreadId: threadId,
    };
  }
  journalReuse = null;
  if (reuseEligible) {
    phases.fullRenderReason = "reuse-fence";
    // Reuse may have failed because a write invalidated this attempt, or
    // because an input marker changed without advancing the journal revision.
    const revision = await measure("reuseRevisionCheckMs", () => journal.currentRevision());
    if (revision !== expectedRevision) return staleProjectionBeforeRender(revision);
    full = true;
    input = await readFullInput();
    if (input.conflict) return stale(input.revision);
  }
  const publishedIndex = await journal.loadProjectionIndexHtml(expectedRevision);
  if (publishedIndex.conflict) return staleProjectionBeforeRender(publishedIndex.revision);
  const currentHtml = publishedIndex.html ?? "";
  // A cold accounting pass already has the bodies. A warm full rebuild only
  // needs them after workspace resolution and its revision check have passed.
  let sourceTurns = input.turns;
  if (!sourceTurns) {
    const read = await measure("fullTurnReadMs", () => journal.loadProjectionTurns({
      expectedRevision, selectProjectRoot: scoped ? selectProjectRoot : null, measurements: phases,
    }));
    if (read.conflict) return stale(read.revision);
    sourceTurns = read.turns;
  }
  const normalized = await measure("normalizeMs", () => normalizedLedger({ version: 9, turns: sourceTurns }, {
    defaultProjectRoot: payload.defaultProjectRoot,
  }));
  const invalidRecordReasonCounts = {};
  for (const invalid of normalized.invalidRecords) {
    const reason = invalid.error === "inherited parent turn was copied into a subagent rollout"
      ? "inherited-parent-turn"
      : invalid.error === "work-log id must be a UUID" ? "invalid-work-log-id" : "normalization-error";
    invalidRecordReasonCounts[reason] = (invalidRecordReasonCounts[reason] ?? 0) + 1;
  }
  const turns = select(normalized.ledger.turns);
  if (input.reusedTurnCount) phases.reusedTurnCount = input.reusedTurnCount;
  const factsSnapshot = await measure("factsReadMs", () => store.projectionFacts({
    excludedDeviceId: options.localDeviceId,
  }));
  const syncedUsageFacts = factsSnapshot.facts;
  options.preparedSyncedUsageRecords = await measure("factsPrepareMs", () => {
    let records = preparedUsageFacts.get(syncedUsageFacts);
    if (!records) {
      records = syncedUsageRecords(syncedUsageFacts);
      if (factsSnapshot.cacheRetained) preparedUsageFacts.set(syncedUsageFacts, records);
    }
    return records;
  });
  const rendered = await measure("renderMs", () => renderJournalAtRevision({
    full, currentHtml, turns, accounting, dirtyDates: input.dirtyDates,
    options, expectedRevision, currentRevision: () => journal.currentRevision(),
  }));
  phases.renderedDayCount = rendered.renderedDayCount;
  if (rendered.conflict) {
    return { projected: false, conflict: true, projectionDeferred: true, projectionReused: false,
      reason: "stale-journal-revision", revision: rendered.revision, expectedRevision,
      recordCount: Object.keys(turns).length, projectionMode: full ? "full" : "days",
      accountingRecordsRead: input.accountingRecordsRead, accountingPointReads: input.accountingPointReads,
      accountingBulkRead: input.accountingBulkRead, factsSourceRead: factsSnapshot.sourceRead,
      ...phases, durationMs: performance.now() - startedAt, workerThreadId: threadId };
  }
  const lazyPayload = rendered.payload;
  let result;
  const projectionSource = { revision: expectedRevision, projectRoots: roots,
    incrementalVersion: 1, scope, bindings: [...bindings], openDate: input.openDate };
  if (!full && input.dirtyDates.length === 0 && current && currentHtml === lazyPayload.html
    && accountingVersionCurrent
    && await journal.currentRevision() === expectedRevision
    && previousSource?.revision + 1 >= expectedRevision
    && JSON.stringify(previousSource.projectRoots) === JSON.stringify(roots)) {
    result = { projected: false, reason: "unchanged", version: current.version, revision: expectedRevision };
  } else {
    const version = journalProjectionVersion(expectedRevision, lazyPayload);
    result = await measure("commitMs", () => journalOperations.run(() => journal.replaceProjection(lazyPayload, {
      expectedRevision, version, projectionSource,
      incrementalSource: true,
      accountUsageProjectionVersion: WORK_LOG_ACCOUNT_USAGE_PROJECTION_VERSION,
      pricingProjectionVersion: WORK_LOG_ACCOUNTING_PROJECTION_VERSION,
    })));
  }
  try {
    if (result.projected && (full || input.dirtyDates.length)) {
      // Retain only the active edit day, never the source bodies or expanded HTML.
      const date = full || input.dirtyDates.includes(input.openDate) ? input.openDate : input.dirtyDates[0];
      publishedDay = { date, revision: result.revision, version: result.version,
        leaves: publishedJournalLeaves(turns, lazyPayload.turns, date) };
    } else if (result.projected && publishedDay && publishedDay.version === current?.version) {
      // Account-only publication leaves every day intact.
      publishedDay = { ...publishedDay, revision: result.revision, version: result.version };
    }
    if (!result.conflict && factsSnapshot.revision && factsSnapshot.generation) {
      const window = await measure("reuseWindowMs", () => workLogAccountUsageWindow(accounting, options));
      if (window && await journal.projectionReuseFence({
        revision: result.revision, factsRevision: factsSnapshot.revision, factsGeneration: factsSnapshot.generation,
        pricingProjectionVersion: WORK_LOG_ACCOUNTING_PROJECTION_VERSION,
      })) {
        journalReuse = { key: reuseKey(result.version), revision: result.revision,
          factsRevision: factsSnapshot.revision, factsGeneration: factsSnapshot.generation, window,
          eventCount: syncedUsageFacts.length, factsCacheBytes: factsSnapshot.cacheBytes,
          factsCacheRetained: factsSnapshot.cacheRetained };
      }
    }
  } catch {
    // An optional reuse receipt cannot turn a committed projection into a
    // failure. No proof means no reuse; the next request reconstructs normally.
    journalReuse = null;
    phases.reuseReceiptFailed = 1;
  }
  // Keep the worker receipt compact, including when reuse counters are present.
  for (const key of Object.keys(phases)) {
    if (key.endsWith("Ms") && Number.isFinite(phases[key])) phases[key] = Number(phases[key].toFixed(4));
  }
  return {
    ...result,
    projectionReused: false,
    ...(result.conflict ? { projectionDeferred: true, reason: "stale-journal-revision" } : {}),
    recordCount: Object.keys(turns).length,
    accountingRecordsRead: input.accountingRecordsRead,
    accountingPointReads: input.accountingPointReads, accountingBulkRead: input.accountingBulkRead,
    projectionMode: full ? "full" : "days",
    changedDayCount: input.dirtyDates.length,
    invalidRecordCount: normalized.invalidRecords.length,
    invalidRecordReasonCounts,
    eventCount: syncedUsageFacts.length,
    factsSourceRead: factsSnapshot.sourceRead,
    factsCacheBytes: factsSnapshot.cacheBytes ?? null,
    factsCacheRetained: factsSnapshot.cacheRetained ?? true,
    ...phases,
    durationMs: performance.now() - startedAt,
    workerThreadId: threadId,
  };
}

function serializedError(error, measurements = null) {
  return {
    message: String(error?.message ?? error),
    code: error?.code,
    errcode: error?.errcode,
    stack: error?.stack,
    ...((measurements || error?.measurements)
      ? { measurements: { ...error?.measurements, ...measurements } } : {}),
  };
}

async function projectAccountUsage(payload = {}) {
  const startedAt = performance.now();
  const [syncedUsageFacts, turns] = await Promise.all([
    store.facts(),
    store.journalTurns({ projectRoots: payload.projectRoots }),
  ]);
  const updatedHtml = projectWorkLogAccountUsage(payload.html, turns, {
    accountCatalog: payload.accountCatalog,
    syncedUsageEvents: syncedUsageFacts,
    localDeviceId: payload.localDeviceId,
    localDeviceLabel: payload.localDeviceLabel,
    now: payload.now,
  });
  const unchanged = updatedHtml === String(payload.html ?? "");
  const projected = payload.force === true || !unchanged;
  return {
    projected,
    reason: unchanged ? (payload.force === true ? "forced" : "unchanged") : "updated",
    ...(projected ? {
      html: updatedHtml,
      version: `sha256:${crypto.createHash("sha256").update(updatedHtml, "utf8").digest("hex")}`,
    } : {}),
    workerThreadId: threadId,
    eventCount: syncedUsageFacts.length,
    durationMs: performance.now() - startedAt,
  };
}

async function usageSyncSnapshot(payload = {}) {
  const startedAt = performance.now();
  const snapshot = await store.usageSyncSnapshot(payload);
  return { ...snapshot, durationMs: performance.now() - startedAt, workerThreadId: threadId };
}

async function handle(message) {
  switch (message.type) {
    case "events": return store.events();
    case "facts": return store.facts();
    case "prepare-usage-history": {
      const startedAt = performance.now();
      try {
        await store.prepareHistoryRead(message.measurements);
        message.measurements.factsPrepareMs = performance.now() - startedAt;
        const journalAt = performance.now();
        try { await journalOperations.run(() => journal.prepareUsageHistoryRead()); }
        finally { message.measurements.journalOpenMs = performance.now() - journalAt; }
      } finally {
        message.measurements.durationMs = performance.now() - startedAt;
        message.measurements.workerThreadId = threadId;
      }
      return null;
    }
    case "usage-history": {
      const startedAt = performance.now();
      message.measurements.workerThreadId = threadId;
      try {
        return await projectUsageHistory({
          journal, store, payload: message.payload, measurements: message.measurements,
          resolveWorkspaces: (references) => new Promise((resolve, reject) => {
            workspaceRequests.set(message.id, { resolve, reject });
            parentPort.postMessage({ id: message.id, type: "journal-workspaces", references });
          }),
        });
      } finally {
        message.measurements.durationMs = performance.now() - startedAt;
      }
    }
    case "import-snapshot": return store.importSnapshot(message.payload.snapshot);
    case "ensure-turn-fact": {
      const startedAt = performance.now();
      message.measurements.workerThreadId = threadId;
      try {
        return await store.ensureTurnFact(message.payload.fact);
      } finally {
        message.measurements.durationMs = performance.now() - startedAt;
      }
    }
    case "reconcile-snapshot": return store.reconcileSnapshot(message.payload.snapshot);
    case "replace-events": return store.replaceEvents(message.payload.events);
    case "adopt-device-ids": return store.adoptDeviceIds(message.payload.deviceIds);
    case "project-account-usage": return projectAccountUsage(message.payload);
    case "project-journal": return {
      ...await projectJournal(message.payload, message.id), queueWaitMs: message.queueWaitMs,
    };
    case "read-turn-metadata-candidates": {
      const result = await readTurnMetadataCandidates(journal, message.payload);
      return { ...result, candidateCount: result.candidates.length, workerThreadId: threadId,
        queueWaitMs: message.queueWaitMs };
    }
    case "synchronize-task-titles": {
      message.measurements = { queueWaitMs: message.queueWaitMs };
      const acquireMutation = message.payload.serializeMutation ? () => new Promise((resolve, reject) => {
        mutationRequests.set(message.id, { resolve, reject });
        parentPort.postMessage({ id: message.id, type: "journal-mutation" });
      }) : null;
      return { ...await synchronizeTaskTitles(message.payload, message.measurements, acquireMutation),
        queueWaitMs: message.queueWaitMs };
    }
    case "synchronize-turn-metadata": {
      if (message.payload.serializeMutation) {
        await new Promise((resolve, reject) => {
          mutationRequests.set(message.id, { resolve, reject });
          parentPort.postMessage({ id: message.id, type: "journal-mutation" });
        });
      }
      const result = await synchronizeTurnMetadata(journal, journalOperations, message.payload);
      return { ...result, workerThreadId: threadId, queueWaitMs: message.queueWaitMs };
    }
    case "usage-sync-snapshot": return usageSyncSnapshot(message.payload);
    case "usage-sync-state": return store.usageSyncState();
    case "close": {
      closing = true;
      await usageHistoryMigration;
      journal.close();
      return store.close();
    }
    default: throw new Error(`unknown usage sync worker request: ${message.type}`);
  }
}

let queue = Promise.resolve();
parentPort.on("message", (message) => {
  if (message.type === "migrate-usage-history") {
    const startedAt = performance.now();
    const measurements = {
      workerThreadId: threadId, ledgerPayloadReads: 0, historyMigrationBatches: 0,
      sqlTransactionMs: 0, sqlMaxTransactionMs: 0, sqlRetries: 0, sqlQueueWaitMs: 0,
      historyMigrationComplete: 0, historyMigrationReadMs: 0, historyMigrationConflicts: 0,
      ...(Number.isFinite(message.postedAt) ? { workerRequestTransitMs: Math.max(0, startedAt - message.postedAt) } : {}),
    };
    usageHistoryMigration = (async () => {
      try {
        while (!closing) {
          const batch = await journalOperations.run(() => closing ? null : journal.migrateUsageHistoryBatch(), {
            onTiming: timing => {
              measurements.sqlRetries += timing.attempts - 1;
              measurements.sqlQueueWaitMs += timing.queueWaitMs + timing.contentionWaitMs;
            },
          });
          if (!batch) break;
          measurements.historyMigrationBatches += 1;
          measurements.historyMigrationReadMs += batch.readMs;
          measurements.historyMigrationConflicts += Number(Boolean(batch.conflict));
          measurements.ledgerPayloadReads += batch.payloadReads;
          measurements.sqlTransactionMs += batch.transactionMs;
          measurements.sqlMaxTransactionMs = Math.max(measurements.sqlMaxTransactionMs, batch.transactionMs);
          if (batch.complete) { measurements.historyMigrationComplete = 1; break; }
          await yieldToWriters();
        }
        measurements.durationMs = performance.now() - startedAt;
        parentPort.postMessage({ id: message.id, value: measurements, replyPostedAt: performance.now() });
      } catch (error) {
        measurements.durationMs = performance.now() - startedAt;
        parentPort.postMessage({ id: message.id, error: serializedError(error, measurements), replyPostedAt: performance.now() });
      }
    })();
    return;
  }
  if (message.type === "journal-mutation-granted") {
    const request = mutationRequests.get(message.id);
    mutationRequests.delete(message.id);
    if (message.error) request?.reject(new Error(message.error.message));
    else request?.resolve();
    return;
  }
  if (message.type === "journal-workspaces-result") {
    const request = workspaceRequests.get(message.id);
    workspaceRequests.delete(message.id);
    if (message.error) request?.reject(new Error(message.error.message));
    else request?.resolve(message.bindings);
    return;
  }
  const queuedAt = performance.now();
  const measuresTransit = ["usage-history", "prepare-usage-history", "ensure-turn-fact"].includes(message.type);
  queue = queue.then(async () => {
    message.queueWaitMs = performance.now() - queuedAt;
    if (measuresTransit) message.measurements = {
      queueWaitMs: message.queueWaitMs,
      ...(Number.isFinite(message.postedAt) ? { workerRequestTransitMs: Math.max(0, queuedAt - message.postedAt) } : {}),
    };
    try {
      const value = await handle(message);
      parentPort.postMessage({ id: message.id, value,
        ...(measuresTransit ? { measurements: message.measurements, replyPostedAt: performance.now() } : {}) });
      if (message.type === "close") parentPort.close();
    } catch (error) {
      parentPort.postMessage({ id: message.id, error: serializedError(error, message.measurements),
        ...(measuresTransit ? { replyPostedAt: performance.now() } : {}) });
      if (message.type === "close") parentPort.close();
    }
  });
});
