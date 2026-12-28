// A negative discovery result belongs to one exact revision of each database.
// Keep the stamps in the source transactions. A concurrent change during a
// scan makes the old receipt unusable even if it is persisted afterwards.
export function trackHistoryRecoverySource(database, table) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS history_recovery_stamps (
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, stamp TEXT NOT NULL,
      PRIMARY KEY(provider, thread_id)
    ) WITHOUT ROWID;
    INSERT OR IGNORE INTO history_recovery_stamps VALUES ('', '${table}', hex(randomblob(16)));
  `);
  const touch = row => `
    INSERT INTO history_recovery_stamps VALUES (${row}.provider, ${row}.thread_id, hex(randomblob(16)))
    ON CONFLICT(provider, thread_id) DO UPDATE SET stamp=excluded.stamp;`;
  database.exec(`
    CREATE TRIGGER IF NOT EXISTS ${table}_recovery_insert AFTER INSERT ON ${table}
    BEGIN ${touch("new")} END;
    CREATE TRIGGER IF NOT EXISTS ${table}_recovery_delete AFTER DELETE ON ${table}
    BEGIN ${touch("old")} END;
    CREATE TRIGGER IF NOT EXISTS ${table}_recovery_update AFTER UPDATE ON ${table}
    BEGIN ${touch("new")} END;
    CREATE TRIGGER IF NOT EXISTS ${table}_recovery_move AFTER UPDATE OF provider,thread_id ON ${table}
    WHEN old.provider != new.provider OR old.thread_id != new.thread_id
    BEGIN ${touch("old")} END;
  `);
}

export function configureHistoryRecoveryChecks(database) {
  trackHistoryRecoverySource(database, "task_read_model_turns");
  database.exec(`
    CREATE TABLE IF NOT EXISTS history_recovery_checks (
      provider TEXT NOT NULL, thread_id TEXT NOT NULL, source_stamp TEXT NOT NULL,
      PRIMARY KEY(provider, thread_id)
    ) WITHOUT ROWID
  `);
}

function sourceStamps(db, refs, sources) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='history_recovery_stamps'").get()) return null;
  const seed = db.prepare("SELECT stamp FROM history_recovery_stamps WHERE provider='' AND thread_id=?");
  const initial = sources.map(table => seed.get(table)?.stamp);
  if (!initial.every(Boolean)) return null;
  const result = db.prepare(`
    SELECT r.key AS position, s.stamp FROM json_each(?) r
    LEFT JOIN history_recovery_stamps s
      ON s.provider=json_extract(r.value,'$.provider') AND s.thread_id=json_extract(r.value,'$.threadId')
    ORDER BY r.key
  `).all(refs);
  return result.map(row => initial.join("") + (row.stamp ?? ""));
}

export function historyRecoveryChecks(database, terminals, references, historyLimit, maximumPayloadBytes) {
  const refs = JSON.stringify(references);
  const local = sourceStamps(database, refs, ["journal_records", "task_read_model_turns"]);
  const remote = local && sourceStamps(terminals, refs, ["provider_turn_terminals"]);
  if (!remote) return null;
  const previous = database.prepare(`
    SELECT c.source_stamp FROM json_each(?) r
    LEFT JOIN history_recovery_checks c
      ON c.provider=json_extract(r.value,'$.provider') AND c.thread_id=json_extract(r.value,'$.threadId')
    ORDER BY r.key
  `).all(refs);
  return references.map(({ provider, threadId }, index) => {
    const stamp = JSON.stringify([1, historyLimit, maximumPayloadBytes, local[index], remote[index]]);
    return previous[index].source_stamp === stamp ? null : [provider, threadId, stamp];
  });
}

export function saveHistoryRecoveryChecks(database, checks) {
  database.prepare(`
    INSERT OR REPLACE INTO history_recovery_checks
    SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]')
    FROM json_each(?)
  `).run(JSON.stringify(checks));
}
