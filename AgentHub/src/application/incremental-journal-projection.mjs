import { createHash } from 'node:crypto';
import { projectWorkLogUsageByDay, projectWorkLogAccountUsage, normalizedLedger } from './work-log-usage-projection.mjs';
import { buildLazyJournalPayload, extractRateLimitsHtml, extractAccountPanelHtml } from './journal-projection-data.mjs';
import { virtualJournalDaySections } from '../domain/journal-virtual-projection.mjs';

export function journalProjectionVersion(revision, payload) {
  // Preserve the persisted digest of JSON.stringify([revision, payload]) while
  // encoding the large fragment collections one day, turn or index row at a time.
  const hash = createHash('sha256');
  hash.update(`[${JSON.stringify(revision)},{`);
  let separator = '';
  for (const [key, value] of Object.entries(payload)) {
    hash.update(separator + JSON.stringify(key) + ':');
    separator = ',';
    if (key === 'days' || key === 'turns') {
      hash.update('{');
      let memberSeparator = '';
      for (const id of Object.keys(value)) {
        hash.update(memberSeparator + JSON.stringify(id) + ':');
        hash.update(JSON.stringify(value[id]));
        memberSeparator = ',';
      }
      hash.update('}');
    } else if (key === 'entries') {
      hash.update('[');
      for (let i = 0; i < value.length; i++) {
        if (i) hash.update(',');
        hash.update(JSON.stringify(value[i]));
      }
      hash.update(']');
    } else {
      hash.update(JSON.stringify(value));
    }
  }
  return 'sha256:' + hash.update('}]').digest('hex');
}

// Only day fragments are incremental. The existing account owner still computes
// its rolling windows from scalar inputs; no second pricing/attribution owner.
export function accountingRecord(record, defaultProjectRoot, version = 9) {
  const key = `${record.provider}\0${record.threadId}\0${record.turnId}`;
  const normalized = normalizedLedger({ version, turns: { [key]: record } }, { defaultProjectRoot }).ledger.turns[key];
  if (!normalized) return null;
  // Normalize BEFORE dropping content: legacy empty compaction filtering and
  // image estimates inspect prompt/body/tool evidence. Never normalize this
  // compact projection again as if it were an original ledger record.
  const { body, prompt, diff, changedFiles, skillsUsed, mcpCalls, ...scalar } = normalized;
  return scalar;
}

export async function renderJournalAtRevision({
  full, currentHtml, turns, accounting, dirtyDates, options, expectedRevision, currentRevision,
}) {
  const rateLimits = full ? extractRateLimitsHtml(currentHtml).html : '';
  const header = '# Глобальный журнал работ\n' + (rateLimits ? rateLimits + '\n' : '');
  // This renderer starts with a header only. The projection yields each distinct
  // ledger date in descending order, which is also the ordering of virtual buckets.
  const sections = [];
  const fragments = { days: {}, turns: {}, summary: { version: 1, buckets: [] },
    entries: [], virtualDates: [], virtualComplete: true };
  const collectDay = section => {
    const day = buildLazyJournalPayload(section);
    sections.push(day.html);
    Object.assign(fragments.days, day.days);
    Object.assign(fragments.turns, day.turns);
    for (const bucket of day.summary.buckets) fragments.summary.buckets.push(bucket);
    for (const entry of day.entries) fragments.entries.push(entry);
    fragments.virtualDates.push(...day.virtualDates);
  };
  const days = projectWorkLogUsageByDay(header, turns, {
    ...options, includeAccountPanel: full && options.includeAccountPanel !== false, collectDay,
  });
  let renderedDayCount = 0;
  for (;;) {
    const revision = await currentRevision();
    if (revision !== expectedRevision) return { conflict: true, revision, renderedDayCount };
    const step = days.next();
    if (step.done) {
      const changed = sections.length ? {
        html: [rateLimits, extractAccountPanelHtml(step.value).html, ...sections].filter(Boolean).join('\n'),
        ...fragments,
      } : buildLazyJournalPayload(step.value);
      const payload = full ? changed : mergeJournalDays(currentHtml, changed, accounting, dirtyDates, options);
      const finalRevision = await currentRevision();
      if (finalRevision !== expectedRevision) return { conflict: true, revision: finalRevision, renderedDayCount };
      return { payload, renderedDayCount };
    }
    renderedDayCount = step.value;
  }
}

function mergeJournalDays(currentHtml, changed, accounting, dirtyDates, options) {
  const dates = new Set(dirtyDates);
  const sections = new Map(virtualJournalDaySections(currentHtml)
    .filter(section => !dates.has(section.date)).map(section => [section.date, section.html]));
  for (const section of virtualJournalDaySections(changed.html)) sections.set(section.date, section.html);
  const dateTime = value => {
    const [day, month, year] = value.split('.').map(Number);
    return Date.UTC(year, month - 1, day);
  };
  const account = extractAccountPanelHtml(projectWorkLogAccountUsage('', accounting, { ...options, normalized: true })).html;
  return {
    ...changed,
    html: [extractRateLimitsHtml(currentHtml).html, account,
      ...[...sections].sort(([a], [b]) => dateTime(b) - dateTime(a)).map(([, html]) => html),
    ].filter(Boolean).join('\n'),
    virtualDates: [...dates],
    virtualComplete: false,
  };
}
