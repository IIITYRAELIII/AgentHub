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
