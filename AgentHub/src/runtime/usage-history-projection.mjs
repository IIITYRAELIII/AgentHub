import {
  buildWorkLogUsageHistory,
  taskThreadId,
  usageHistoryWindow,
} from "../application/work-log-usage-projection.mjs";
import { accountingRecord } from "../application/incremental-journal-projection.mjs";
import { usageTurnFactId } from "../domain/usage-facts.mjs";

// Journal columns and sync facts are read from the same WAL snapshot.
export async function projectUsageHistory({ journal, store, payload, resolveWorkspaces, measurements }) {
  const window = usageHistoryWindow(payload.range, payload.now, payload.turnTimeMode);
  const { turns, duplicates, facts } = await journal.loadUsageHistory({
    fromMs: window.fromMs,
    toMs: window.normalizedTimeMode === "end" ? window.toMs : null,
    columns: {
      toMs: window.toMs, turnTimeMode: window.normalizedTimeMode, provider: payload.provider, accountKey: payload.accountKey,
    },
    readFacts: (database, indexed) => store.readHistoryFacts(database, payload.localDeviceId, indexed, measurements),
    projectScope: payload.defaultProjectRoot,
    projectRecord: (record, version) => accountingRecord(record, payload.defaultProjectRoot, version),
    measurements,
  });
  let phaseAt = performance.now();
  const duplicateLocalUsageEventIds = Object.values(duplicates).map(usageTurnFactId);
  const bindings = new Map();
  const key = (reference) => `${reference.provider}\0${reference.threadId}`;
  if (payload.resolveWorkspaces) {
    const references = [...new Map(Object.values(turns).map((record) => {
      const reference = {
        provider: record.provider, threadId: taskThreadId(record), projectRoot: record.projectRoot,
      };
      return [key(reference), reference];
    })).values()];
    for (let offset = 0; offset < references.length; offset += 128) {
      const batch = references.slice(offset, offset + 128);
      const resolved = await resolveWorkspaces(batch);
      batch.forEach((reference, index) => bindings.set(key(reference), resolved[index] ?? null));
    }
  }
  measurements.workspaceReadMs = performance.now() - phaseAt;
  phaseAt = performance.now();
  const history = buildWorkLogUsageHistory(turns, {
    ...payload,
    now: window.toMs,
    syncedUsageEvents: facts,
    duplicateLocalUsageEventIds,
    workspaceResolver: payload.resolveWorkspaces ? (reference) => bindings.get(key(reference)) : null,
  });
  measurements.aggregateMs = performance.now() - phaseAt;
  measurements.recordCount = Object.keys(turns).length;
  measurements.factCount = facts.length;
  return { history, measurements };
}
