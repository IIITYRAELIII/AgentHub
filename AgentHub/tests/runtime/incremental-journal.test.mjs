import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { JournalDatabase } from '../../src/infrastructure/persistence/journal-database.mjs';
import { WorkLogUsageSyncWorkerStore } from '../../src/runtime/work-log-usage-sync-worker-client.mjs';
import { projectWorkLogUsage, normalizePersistedWorkLog, sameProjectRoot } from '../../src/application/work-log-usage-projection.mjs';
import { buildLazyJournalPayload } from '../../src/application/journal-projection-data.mjs';
import { journalProjectionVersion, renderJournalAtRevision } from '../../src/application/incremental-journal-projection.mjs';

test('full and partial journal version hashes retain the original JSON byte order and escaping', () => {
  const escaped = 'Кириллица "\n😀\ud800';
  const empty = buildLazyJournalPayload('');
  for (const payload of [empty, { ...empty, days: { [escaped]: escaped }, turns: { 12: 'x', 1: escaped },
    entries: [{ html: escaped, turnRef: 'a' }, { html: '', turnRef: 'b' }], virtualComplete: false }]) {
    const expected = createHash('sha256').update(JSON.stringify([42, payload])).digest('hex');
    assert.equal(journalProjectionVersion(42, payload), 'sha256:' + expected);
  }
});

test('cold journal accounting uses completed compact rows and preserves the published account panel', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ah-compact-accounting-'));
  const databaseFile = path.join(root, 'journal.sqlite');
  const journal = new JournalDatabase(databaseFile);
  t.after(async () => { journal.close(); await rm(root, { recursive: true, force: true }); });
  const now = Date.parse('2026-09-29T12:00:00Z');
  const options = { projectRoots: [root], defaultProjectRoot: root, now, includeClaudeUsage: true };
  const publish = async () => {
    const worker = new WorkLogUsageSyncWorkerStore({ databaseFile });
    try { return await worker.projectJournal(options); }
    finally { await worker.close(); }
  };
  const scope = { projectRoot: root, provider: 'codex', threadId: 'fixture-thread',
    accountKey: 'fixture-account', accountLabel: 'Fixture Account', accountType: 'subscription',
    accountPlan: 'pro', accountAttribution: 'exact', model: 'gpt-5.6-sol',
    body: 'A historical reply', usageReported: true, usage: { inputTokens: 2000, outputTokens: 50 } };
  const dated = { ...scope, turnId: 'dated', startedAt: '2026-09-29T10:00:00Z', completedAt: '2026-09-29T11:00:00Z',
    usage: { inputTokens: 10_000_000_000_000_000, outputTokens: 50 } };
  const undated = { ...scope, turnId: 'undated', startedAt: '2026-09-29T09:00:00Z', completedAt: '',
    usageReported: false, imageGenerationCount: 1, prompt: 'Create a synthetic fixture image' };
  await journal.upsertRecords([dated, undated]);
  assert.equal((await publish()).projectionMode, 'full');
  const before = await journal.snapshot();
  assert.match(before.html, /Fixture Account/);
  journal.close();

  const legacy = new DatabaseSync(databaseFile);
  try {
    if (legacy.prepare('PRAGMA table_info(journal_usage_history)').all()
      .some(column => column.name === 'projection_account_json')) {
      legacy.exec('DROP INDEX journal_usage_history_projection_pending');
      legacy.exec('ALTER TABLE journal_usage_history DROP COLUMN projection_account_json');
    }
  } finally { legacy.close(); }

  const fallback = await publish();
  assert.equal(fallback.accountingCompactRows ?? 0, 0);
  assert.equal(fallback.accountingRecordsRead, 2);
  assert.deepEqual(await journal.snapshot(), before);

  const firstBatch = await journal.migrateUsageHistoryBatch(1);
  assert.equal(firstBatch.payloadReads, 1);
  assert.equal(firstBatch.complete, false);
  assert.equal((await publish()).accountingCompactRows, 0);
  const lastBatch = await journal.migrateUsageHistoryBatch(1);
  assert.equal(lastBatch.payloadReads, 1);
  assert.equal(lastBatch.complete, true);

  const compact = await publish();
  assert.equal(compact.projectionMode, 'days');
  assert.equal(compact.accountingCompactRows, 2);
  assert.equal(compact.fullTurnRowsRead ?? 0, 0);
  assert.deepEqual(await journal.snapshot(), before);
  await journal.upsertRecords([{ ...dated, accountLabel: 'Renamed Account',
    accountKey: 'renamed-account', accountAttribution: 'inferred' }]);
  assert.equal((await publish()).accountingCompactRows, 2);
  const after = await journal.snapshot();
  assert.match(after.html, /Renamed Account/);

  const priorWriter = new DatabaseSync(databaseFile);
  try { priorWriter.exec('UPDATE journal_usage_history SET projection_account_json = NULL'); }
  finally { priorWriter.close(); }
  assert.equal((await publish()).accountingCompactRows, 0);
  assert.deepEqual(await journal.snapshot(), after);
});

test('full and incremental journal renders stop between days when another writer advances the revision', async () => {
  const turns = {};
  for (let day = 1; day <= 3; day++) {
    turns[`codex\0thread\0t${day}`] = { provider: 'codex', threadId: 'thread', turnId: `t${day}`,
      projectRoot: '/test', completedAt: `2026-09-0${day}T12:00:00Z`, body: 'answer' };
  }
  for (const full of [true, false]) {
    let revisionChecks = 0;
    const options = { full, currentHtml: '', turns, accounting: {}, dirtyDates: [],
      options: { now: Date.UTC(2026, 8, 5, 12) }, expectedRevision: 4 };
    const stale = await renderJournalAtRevision({ ...options, currentRevision: () => ++revisionChecks < 2 ? 4 : 5 });
    assert.deepEqual(stale, { conflict: true, revision: 5, renderedDayCount: 1 });
    const stable = await renderJournalAtRevision({ ...options, currentRevision: () => 4 });
    assert.equal(stable.renderedDayCount, 3);
    assert.ok(stable.payload.html);
    if (full) {
      const previous = buildLazyJournalPayload(projectWorkLogUsage('# Глобальный журнал работ\n', turns, options.options));
      assert.equal(journalProjectionVersion(4, stable.payload), journalProjectionVersion(4, previous));
    }
  }
});

test('incremental days match full projection after correction, move, delete, restart and conflict', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(),'ah-incremental-'));
  const databaseFile = path.join(root,'journal.sqlite');
  const journal = new JournalDatabase(databaseFile);
  let worker = new WorkLogUsageSyncWorkerStore({ databaseFile });
  const options = { projectRoots:[root], defaultProjectRoot:root, now:Date.parse('2026-09-29T12:00:00Z'), includeClaudeUsage:true };
  const records = Array.from({length:30}, (_,i)=>({ provider:'codex',threadId:`thread-${i}`,turnId:`turn-${i}`,
    projectRoot:root, completedAt:new Date(Date.UTC(2026,8,i+1,12)).toISOString(),
    startedAt:new Date(Date.UTC(2026,8,i+1,11)).toISOString(), body:`answer-${i}`, prompt:`prompt-${i}`,
    estimatedCredits:i+1, usageReported:true }));
  const parity = async () => {
    const expected=buildLazyJournalPayload(projectWorkLogUsage('# Глобальный журнал работ\n',
      normalizePersistedWorkLog(await journal.loadLedger(),{defaultProjectRoot:root}).ledger.turns,
      {...options, accountCatalog:await journal.accountCatalog(), syncedUsageEvents:await worker.facts()}));
    const actual=await journal.snapshot();
    assert.equal(actual.html,expected.html);
    assert.deepEqual(actual.days,expected.days);
    assert.deepEqual(actual.turns,expected.turns);
    assert.deepEqual(actual.summary,expected.summary);
  };
  try {
    await journal.upsertRecords(records);
    assert.equal((await worker.projectJournal(options)).recordCount,30);
    await parity();
    const original=await journal.snapshot();
    await journal.upsertRecords([{...records[2],body:'corrected',estimatedCredits:80}]);
    const changed=await worker.projectJournal(options);
    assert.equal(changed.recordCount,1);
    assert.equal(changed.projectionMode,'days');
    assert.equal(changed.accountingRecordsRead,1);
    assert.equal(changed.changedDayCount,1);
    assert.equal((await journal.snapshot()).days['10.09.2026'],original.days['10.09.2026']);
    await parity();
    const moved={...records[2],completedAt:records[3].completedAt,body:'moved'};
    await journal.upsertRecords([moved]);
    await worker.close();
    worker=new WorkLogUsageSyncWorkerStore({databaseFile});
    const movedResult=await worker.projectJournal(options);
    assert.equal(movedResult.projectionMode,'days');
    assert.equal(movedResult.changedDayCount,2);
    await parity();
    await journal.deleteRecords([records[3]]);
    await worker.projectJournal(options);
    await parity();
    const revision=await journal.currentRevision();
    const oldVersion=(await journal.snapshot()).version;
    await journal.upsertRecords([{...records[0],body:'latest'}]);
    assert.equal((await worker.projectJournal({...options,expectedRevision:revision})).conflict,true);
    assert.ok((await journal.projectionInput()).dirtyDates.length);
    await worker.projectJournal(options);
    assert.notEqual((await journal.snapshot()).version,oldVersion);
    await parity();
    assert.equal((await journal.projectionInput()).dirtyDates.length,0);
  } finally { await worker.close(); journal.close(); await rm(root,{recursive:true,force:true}); }
});

test('a warm render scope change keeps accounting and reads complete bodies only after workspace validation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ah-render-scope-'));
  const databaseFile = path.join(root, 'journal.sqlite');
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile });
  const options = { projectRoots: [root], defaultProjectRoot: root, now: Date.UTC(2026, 8, 10) };
  const record = { provider: 'codex', threadId: 'thread', turnId: 'turn', projectRoot: root,
    completedAt: '2026-09-08T12:00:00Z', body: 'Initial answer' };
  try {
    await journal.upsertRecords([record]);
    const initial = await worker.projectJournal(options);
    assert.equal(initial.accountingRecordsRead, 1);
    const original = await journal.snapshot();
    const corrected = { ...record, body: 'Answer from the concurrent write' };
    const stale = await worker.projectJournal(options, { workspaceResolver: async () => {
      await journal.upsertRecords([corrected]);
      return null;
    } });
    assert.equal(stale.conflict, true);
    assert.equal(stale.accountingRecordsRead, 0);
    assert.equal(stale.fullTurnReadMs, undefined);
    assert.equal((await journal.snapshot()).version, original.version);
    const stable = await worker.projectJournal(options, { workspaceResolver: () => null });
    assert.equal(stable.projected, true);
    assert.equal(stable.accountingRecordsRead, 1);
    assert.ok(Number.isFinite(stable.fullTurnReadMs));
    assert.equal(stable.scopeChanges, 'resolveWorkspaces');
    assert.equal(stable.fullTurnRowsRead, 1);
    assert.match(JSON.stringify((await journal.snapshot()).turns), /Answer from the concurrent write/u);
    const changedRoot = await worker.projectJournal({ ...options, defaultProjectRoot: path.join(root, 'other') });
    assert.equal(changedRoot.accountingBulkRead, true);
    assert.equal(changedRoot.accountingRecordsRead, 1);
  } finally {
    await worker.close();
    journal.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('accounting reads only committed revision deltas and rebuilds after invalidating writes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ah-accounting-delta-'));
  const databaseFile = path.join(root, 'journal.sqlite');
  const journal = new JournalDatabase(databaseFile);
  const writer = new JournalDatabase(databaseFile);
  const coldReader = new JournalDatabase(databaseFile);
  let raw;
  const row = (threadId, turnId, body = turnId) => ({ provider: 'codex', threadId, turnId, body,
    completedAt: '2026-09-06T10:00:00Z', projectRoot: root });
  const corrected = row('thread', 'turn-z', 'new text');
  const victim = row('thread', 'turn-c');
  const astral = row('\u{10000}', 'turn');
  const added = row('\uE000', 'turn');
  const read = () => journal.projectionInput();
  const assertColdParity = async actual => {
    coldReader.close();
    const cold = await coldReader.projectionInput();
    assert.deepEqual(Object.entries(actual.accounting), Object.entries(cold.accounting));
  };
  try {
    await writer.upsertRecords([corrected, victim, astral]);
    assert.equal((await read()).accountingIdentityScans, 1);
    await writer.upsertRecords([added, { ...corrected, body: 'corrected after warming' }]);
    // Publications advance the revision but do not invalidate accounting.
    await writer.replaceIndexProjection('Index', { expectedRevision: await writer.currentRevision() });
    const delta = await read();
    assert.equal(delta.accountingIdentityScans, 0);
    assert.equal(delta.accountingDeltaReads, 1);
    assert.equal(delta.accountingRecordsRead, 2);
    await assertColdParity(delta);
    assert.deepEqual(Object.values(delta.accounting).map(record => record.threadId), ['thread', 'thread', added.threadId, astral.threadId]);

    await writer.deleteRecords([victim]);
    await writer.upsertRecords([row('thread', 'turn-b')]);
    const deletion = await read();
    assert.equal(deletion.accountingIdentityScans, 1);
    assert.equal(Object.values(deletion.accounting).some(record => record.turnId === victim.turnId), false);
    await assertColdParity(deletion);

    raw = new DatabaseSync(databaseFile);
    const updateUnversioned = raw.prepare('UPDATE journal_records SET record_json = ? WHERE provider = ? AND thread_id = ? AND turn_id = ?');
    const before = await writer.currentRevision();
    raw.exec('BEGIN IMMEDIATE');
    updateUnversioned.run(JSON.stringify({ ...corrected, body: 'rolled back' }), 'codex', 'thread', 'turn-z');
    raw.exec('ROLLBACK');
    assert.equal((await read()).accountingIdentityScans, 0);
    updateUnversioned.run(JSON.stringify({ ...corrected, body: 'legacy backfill' }), 'codex', 'thread', 'turn-z');
    assert.equal(await writer.currentRevision(), before);
    const backfill = await read();
    assert.equal(backfill.accountingIdentityScans, 1);
    assert.equal(Object.values(backfill.accounting).find(record => record.turnId === 'turn-z').body, 'legacy backfill');
    await assertColdParity(backfill);

    await writer.replaceLedger({ turns: { only: row('replacement', 'turn') } });
    const replacement = await read();
    assert.equal(replacement.accountingIdentityScans, 1);
    assert.deepEqual(Object.values(replacement.accounting).map(record => record.threadId), ['replacement']);
    await assertColdParity(replacement);
  } finally {
    raw?.close();
    journal.close();
    writer.close();
    coldReader.close();
    await rm(root, { recursive: true, force: true });
  }
});

for (const schema of ['legacy rowid', 'alternate unique index', 'temporary unique index']) {
  test(`accounting drops a record displaced by REPLACE in a ${schema} ledger`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ah-accounting-replace-'));
    const databaseFile = path.join(root, 'journal.sqlite');
    const journal = new JournalDatabase(databaseFile);
    const coldReader = new JournalDatabase(databaseFile);
    const raw = new DatabaseSync(databaseFile);
    const rowidSchema = schema === 'legacy rowid';
    const temporaryIndex = schema === 'temporary unique index';
    const createAlternateIndex = 'CREATE UNIQUE INDEX fixture_task_unique ON journal_records(task_thread_id)';
    const record = (threadId, turnId) => ({ provider: 'codex', threadId, turnId, projectRoot: root,
      completedAt: '2026-09-06T10:00:00Z', body: turnId });
    try {
      raw.exec('PRAGMA recursive_triggers = OFF');
      if (rowidSchema) {
        raw.exec(`CREATE TABLE journal_records (
          provider TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
          project_root TEXT NOT NULL, task_thread_id TEXT NOT NULL, completed_at_ms INTEGER,
          record_json TEXT NOT NULL, PRIMARY KEY (provider, thread_id, turn_id)
        )`);
      }
      const victim = record('a', 'removed');
      const other = record('z', 'stays');
      const replacement = { ...record('b', 'replacement'), taskThreadId: victim.threadId };
      const initial = await journal.upsertRecords([victim, other]);
      if (!rowidSchema && !temporaryIndex) raw.exec(createAlternateIndex);
      const identities = input => Object.values(input.accounting).map(row => row.turnId);
      assert.deepEqual(identities(await journal.projectionInput()), ['removed', 'stays']);

      raw.exec('BEGIN IMMEDIATE');
      if (temporaryIndex) raw.exec(createAlternateIndex);
      const replacedRowid = rowidSchema
        ? [raw.prepare('SELECT rowid FROM journal_records WHERE turn_id = ?').get(victim.turnId).rowid]
        : [];
      const date = Date.parse(replacement.completedAt);
      raw.prepare(`INSERT OR REPLACE INTO journal_records
        (${rowidSchema ? 'rowid, ' : ''}provider, thread_id, turn_id, project_root, task_thread_id,
          completed_at_ms, observed_at_ms, changed_revision, record_json)
        VALUES (${rowidSchema ? '?, ' : ''}?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(...replacedRowid, replacement.provider, replacement.threadId, replacement.turnId, root,
          replacement.taskThreadId, date, date, initial.revision + 1, JSON.stringify(replacement));
      raw.prepare("UPDATE journal_store_meta SET value = ? WHERE key = 'revision'").run(String(initial.revision + 1));
      if (temporaryIndex) raw.exec('DROP INDEX fixture_task_unique');
      raw.exec('COMMIT');

      const actual = await journal.projectionInput();
      const cold = await coldReader.projectionInput();
      assert.equal(actual.accountingDeltaReads, 0);
      assert.equal(actual.accountingIdentityScans, 1);
      assert.deepEqual(identities(actual), ['replacement', 'stays']);
      assert.deepEqual(Object.entries(actual.accounting), Object.entries(cold.accounting));
      assert.equal((await journal.projectionInput()).accountingIdentityScans, 0);
    } finally {
      raw.close();
      journal.close();
      coldReader.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('accounting preserves column collation when its primary index uses a different order', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ah-accounting-column-order-'));
  const databaseFile = path.join(root, 'journal.sqlite');
  const journal = new JournalDatabase(databaseFile);
  const writer = new JournalDatabase(databaseFile);
  const raw = new DatabaseSync(databaseFile);
  const record = threadId => ({ provider: 'codex', threadId, turnId: 'turn', projectRoot: root,
    completedAt: '2026-09-06T10:00:00Z', body: threadId });
  const sqlOrder = () => raw.prepare('SELECT thread_id FROM journal_records ORDER BY provider, thread_id, turn_id')
    .all().map(row => row.thread_id);
  const accountingOrder = input => Object.values(input.accounting).map(row => row.threadId);
  try {
    raw.exec(`CREATE TABLE journal_records (
      provider TEXT NOT NULL, thread_id TEXT COLLATE NOCASE NOT NULL, turn_id TEXT NOT NULL,
      project_root TEXT NOT NULL, task_thread_id TEXT NOT NULL, completed_at_ms INTEGER, record_json TEXT NOT NULL,
      PRIMARY KEY (provider COLLATE BINARY, thread_id COLLATE BINARY, turn_id COLLATE BINARY)
    ) WITHOUT ROWID;
    CREATE INDEX fixture_column_order ON journal_records(provider, thread_id, turn_id);`);
    await writer.upsertRecords([record('a'), record('Z')]);
    assert.deepEqual(accountingOrder(await journal.projectionInput()), ['a', 'Z']);
    await writer.upsertRecords([record('b')]);
    const warm = await journal.projectionInput();
    assert.equal(warm.accountingDeltaReads, 0);
    assert.deepEqual(sqlOrder(), ['a', 'b', 'Z']);
    assert.deepEqual(accountingOrder(warm), sqlOrder());
    journal.close();
    assert.deepEqual(accountingOrder(await journal.projectionInput()), sqlOrder());
  } finally {
    raw.close();
    journal.close();
    writer.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('scoped journal bodies and expected revision share one SQLite snapshot', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ah-turn-snapshot-'));
  const databaseFile = path.join(root, 'journal.sqlite');
  const journal = new JournalDatabase(databaseFile);
  let writer;
  const identity = { provider: 'codex', threadId: 'thread', turnId: 'selected' };
  const record = { ...identity, projectRoot: root + '/folder/..',
    completedAt: '2026-09-08T12:00:00Z', body: 'old answer' };
  try {
    await journal.upsertRecords([record, { ...record, projectRoot: path.join(root, 'other'), turnId: 'excluded' },
      { ...record, projectRoot: '', turnId: 'legacy' }]);
    writer = new DatabaseSync(databaseFile);
    const revision = await journal.currentRevision();
    const measurements = {};
    let updated = false;
    const selectProjectRoot = candidate => {
      if (!updated) {
        writer.exec('BEGIN IMMEDIATE');
        writer.prepare('UPDATE journal_records SET record_json = ? WHERE turn_id = ?')
          .run(JSON.stringify({ ...record, body: 'new answer' }), identity.turnId);
        writer.exec("UPDATE journal_store_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision'");
        writer.exec('COMMIT');
        updated = true;
      }
      return candidate === '' || sameProjectRoot(candidate, root);
    };
    const original = await journal.loadProjectionTurns({ expectedRevision: revision, selectProjectRoot, measurements });
    assert.equal(original.revision, revision);
    assert.deepEqual(Object.values(original.turns).map(turn => turn.turnId), ['legacy', 'selected']);
    assert.equal(original.turns['codex\0thread\0selected'].body, 'old answer');
    assert.equal(measurements.fullTurnRowsRead, 2);
    const stale = await journal.loadProjectionTurns({ expectedRevision: revision,
      selectProjectRoot: () => assert.fail('A stale request accessed the root index'), measurements: {} });
    assert.deepEqual(stale, { conflict: true, revision: revision + 1 });
    const retry = await journal.loadProjectionTurns({ expectedRevision: revision + 1, selectProjectRoot, measurements: {} });
    assert.equal(retry.turns['codex\0thread\0selected'].body, 'new answer');
  } finally {
    writer?.close();
    journal.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('compact accounting preserves nonempty legacy compactions and prompt-based image estimates', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ah-accounting-parity-'));
  const databaseFile = path.join(root, 'journal.sqlite');
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile });
  const at = '2026-09-01T12:00:00Z';
  const rows = [
    { turnId:'auto-compact-content', body:'Retained result', status:'aborted', usageReported:false },
    { turnId:'auto-compact-tools', changedFiles:['file.mjs'], status:'aborted', usageReported:false },
    { turnId:'auto-compact-empty', status:'aborted', usageReported:false },
    { turnId:'image', prompt:'generate an image', status:'completed', usageReported:false },
  ].map(row => ({provider:'codex',threadId:'legacy',projectRoot:root,completedAt:at,...row}));
  const options = {projectRoots:[root], now:Date.parse('2026-09-29T12:00:00Z')};
  try {
    await journal.upsertRecords(rows);
    await worker.projectJournal(options);
    await journal.upsertRecords([{...rows[0],body:'Corrected legacy result'}]);
    const delta = await worker.projectJournal(options);
    assert.equal(delta.accountingRecordsRead,1);
    const actual = await journal.snapshot();
    const expected = buildLazyJournalPayload(projectWorkLogUsage('# Глобальный журнал работ\n',
      normalizePersistedWorkLog(await journal.loadLedger()).ledger.turns, options));
    assert.equal(actual.html,expected.html);
    assert.deepEqual(actual.summary,expected.summary);
    assert.deepEqual(actual.turns,expected.turns);
    await worker.importSnapshot({events:[{
      deviceId:'remote',provider:'codex',threadId:'remote-thread',turnId:'remote-turn',
      completedAt:at,estimatedCredits:12,
    }]});
    const remote = await worker.projectJournal(options);
    assert.equal(remote.recordCount,0);
    assert.equal(remote.accountingRecordsRead,0);
    const remoteSnapshot = await journal.snapshot();
    const remoteExpected = buildLazyJournalPayload(projectWorkLogUsage('# Глобальный журнал работ\n',
      normalizePersistedWorkLog(await journal.loadLedger()).ledger.turns,
      {...options,syncedUsageEvents:await worker.facts()}));
    assert.equal(remoteSnapshot.html,remoteExpected.html);
    assert.deepEqual(remoteSnapshot.days,actual.days);
  } finally {await worker.close();journal.close();await rm(root,{recursive:true,force:true});}
});

test('scope changes and existing workspace rebindings rebuild once with canonical open day', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ah-journal-scope-'));
  const other = path.join(root,'other');
  const databaseFile = path.join(root,'journal.sqlite');
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({databaseFile});
  const rows = [
    {provider:'codex',threadId:'one',turnId:'one',projectRoot:root,completedAt:'2026-09-01T12:00:00Z',body:'One'},
    {provider:'claude',threadId:'two',turnId:'two',projectRoot:other,completedAt:'2026-09-02T12:00:00Z',body:'Two'},
  ];
  let binding = {workspaceId:'workspace',workspaceName:'Before',streamId:'stream',streamName:'Stream'};
  const options = {projectRoots:[root],includeClaudeUsage:true,now:Date.parse('2026-09-29T12:00:00Z')};
  const resolver = {workspaceResolver:()=>binding};
  const parity = async roots => {
    const all = normalizePersistedWorkLog(await journal.loadLedger()).ledger.turns;
    const selected = Object.fromEntries(Object.entries(all).filter(([,row])=>roots.includes(row.projectRoot)));
    const expected = buildLazyJournalPayload(projectWorkLogUsage('# Глобальный журнал работ\n',selected,
      {...options,workspaceResolver:()=>binding}));
    const actual = await journal.snapshot();
    assert.equal(actual.html,expected.html);
    assert.deepEqual(actual.summary,expected.summary);
    assert.deepEqual(actual.days,expected.days);
  };
  try {
    await journal.upsertRecords(rows);
    await worker.projectJournal(options,resolver);
    await parity([root]);
    await journal.upsertRecords([{...rows[1],body:'Other scope correction'}]);
    assert.equal((await worker.projectJournal(options,resolver)).recordCount,0);
    await parity([root]);
    binding = {...binding,workspaceName:'After'};
    const rebound = await worker.projectJournal(options,resolver);
    assert.equal(rebound.projectionMode,'full');
    assert.equal(rebound.fullRenderReason,'workspace-binding');
    await parity([root]);
    const rescaled = await worker.projectJournal({...options,projectRoots:[root,other]},resolver);
    assert.equal(rescaled.projectionMode,'full');
    assert.equal(rescaled.fullRenderReason,'scope');
    await parity([root,other]);
    assert.equal((await worker.projectJournal({...options,projectRoots:[root,other]},resolver)).reason,'unchanged');
  } finally {await worker.close();journal.close();await rm(root,{recursive:true,force:true});}
});

test("an edit reuses only unchanged published leaves and preserves full output across moves and new children", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ah-journal-leaves-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const journal = new JournalDatabase(databaseFile);
  const worker = new WorkLogUsageSyncWorkerStore({ databaseFile });
  t.after(async () => { await worker.close(); journal.close(); await rm(root, { recursive: true, force: true }); });
  const now = Date.parse("2026-09-29T12:00:00Z");
  const options = { projectRoots: [root], defaultProjectRoot: root, now, includeClaudeUsage: true };
  const records = Array.from({ length: 5 }, (_, i) => ({
    provider: "codex", threadId: i < 2 ? "same" : "t-" + i, turnId: "turn-" + i, projectRoot: root,
    startedAt: new Date(now - 1000).toISOString(), completedAt: new Date(now + i).toISOString(),
    body: "Answer " + i + ". More here.", prompt: "User " + i, changedFiles: ["file"], diff: "+line",
    toolMetricsKnown: true, estimatedCredits: i + 1, usageReported: true,
  }));
  const publish = async changes => {
    await journal.upsertRecords(changes);
    const result = await worker.projectJournal(options);
    const expected = buildLazyJournalPayload(projectWorkLogUsage("# Глобальный журнал работ\n",
      normalizePersistedWorkLog(await journal.loadLedger(), { defaultProjectRoot: root }).ledger.turns,
      { ...options, accountCatalog: await journal.accountCatalog(), syncedUsageEvents: await worker.facts() }));
    const actual = await journal.snapshot();
    for (const key of ["html", "days", "turns", "summary"]) assert.deepEqual(actual[key], expected[key], key);
    return result;
  };
  await publish(records);
  await publish([{ ...records[0], body: "first correction" }]);
  const changed = await publish([{ ...records[0], body: "next", estimatedCredits: 91, completedAt: new Date(now + 12).toISOString() }]);
  assert.equal(changed.reusedTurnCount, 4);
  const child = { ...records[4], threadId: "child", turnId: "new", parentThreadId: "same", parentTurnId: "turn-1",
    taskThreadId: "same", aggregateOnly: true };
  await publish([child]);
  const older = { ...records[3], completedAt: new Date(now - 86400000).toISOString() };
  await publish([older]);
  await publish([{ ...older, estimatedCredits: 127, model: "gpt-5.4", usage: { inputTokens: 32000, outputTokens: 800 } }]);
  await journal.deleteRecords([child]);
  await publish([]);
});
