import { readyAnswerFields, readyAnswerIsInterstream } from "./ready-answer-index.mjs";

const PAGE_SIZE = 8;

function keyFor(row) {
  return { provider: row.provider, threadId: row.thread_id, turnId: row.turn_id,
    terminalRevision: row.terminal_revision };
}

function staleReadyAnswers(db, after, lookupOrigin) {
  const rows = db.prepare(`SELECT t.provider,t.thread_id,t.turn_id,t.terminal_revision,
      t.last_message_json,t.payload_json,
      COALESCE(substr(json_extract(t.last_message_json,'$.text'),1,512),'') AS prefix
    FROM stale_ready_answer s CROSS JOIN provider_turn_terminals t
    WHERE (s.provider,s.thread_id,s.turn_id) > (?,?,?)
      AND (t.provider,t.thread_id,t.turn_id) = (s.provider,s.thread_id,s.turn_id)
    ORDER BY s.provider,s.thread_id,s.turn_id LIMIT ?`).all(...after, PAGE_SIZE);
  const last = rows.at(-1);
  return {
    next: rows.length === PAGE_SIZE ? [last.provider, last.thread_id, last.turn_id] : null,
    rows: rows.map(row => {
      const key = keyFor(row);
      return { key, prefix: row.prefix, fields: readyAnswerFields(db, key, JSON.parse(row.last_message_json),
        JSON.parse(row.payload_json), lookupOrigin) };
    }),
  };
}

function readyAnswerTitles(db, lookupOrigin) {
  const rows = db.prepare(`WITH page AS MATERIALIZED (
      SELECT provider,thread_id,turn_id,revision FROM ready_answer_title WHERE prefix IS NULL LIMIT ?
    ) SELECT p.provider,p.thread_id,p.turn_id,p.revision AS terminal_revision,
      COALESCE(substr(json_extract(t.last_message_json,'$.text'),1,512),'') AS prefix,
      CASE WHEN json_extract(t.payload_json,'$.history.providerStart.clientUserMessageId') LIKE 'mcp:%'
        THEN t.payload_json END AS audited_payload
    FROM page p LEFT JOIN provider_turn_terminals t
      ON (t.provider,t.thread_id,t.turn_id,t.terminal_revision) = (p.provider,p.thread_id,p.turn_id,p.revision)`).all(PAGE_SIZE);
  return {
    next: rows.length === PAGE_SIZE,
    rows: rows.map(row => {
      const key = keyFor(row);
      return { key, prefix: row.prefix, interstream: Boolean(lookupOrigin && row.audited_payload
        && readyAnswerIsInterstream(key, JSON.parse(row.audited_payload), lookupOrigin)) };
    }),
  };
}

function pendingReadyAnswers(db, after, lookupOrigin) {
  const candidates = db.prepare(`WITH page AS MATERIALIZED (
      SELECT o.provider,o.thread_id,o.turn_id,o.terminal_revision
      FROM provider_turn_terminal_outbox o INDEXED BY terminal_pending_read_keys_by_turn
      JOIN provider_turn_terminals t INDEXED BY terminal_current_revision
        USING(provider,thread_id,turn_id,terminal_revision)
      WHERE o.state IN ('pending','projecting')
        AND (o.provider,o.thread_id,o.turn_id,o.terminal_revision) > (?,?,?,?)
        AND NOT EXISTS (SELECT 1 FROM ready_answer_index i WHERE i.provider=o.provider
          AND i.thread_id=o.thread_id AND i.turn_id=o.turn_id)
        AND NOT EXISTS (SELECT 1 FROM pending_ready_answer p WHERE p.provider=o.provider
          AND p.thread_id=o.thread_id AND p.turn_id=o.turn_id AND p.revision=o.terminal_revision)
      ORDER BY o.provider,o.thread_id,o.turn_id,o.terminal_revision LIMIT ?
    ) SELECT page.*,t.last_message_json,t.payload_json FROM page
      JOIN provider_turn_terminals t USING(provider,thread_id,turn_id,terminal_revision)
      ORDER BY page.provider,page.thread_id,page.turn_id,page.terminal_revision`).all(...after, PAGE_SIZE);
  const rows = [];
  for (const row of candidates) {
    const key = keyFor(row);
    let message, payload;
    try {
      message = JSON.parse(row.last_message_json);
      payload = JSON.parse(row.payload_json);
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    let missingOrigin = false;
    const fields = readyAnswerFields(db, key, message, payload, id => {
      const evidence = lookupOrigin?.(id);
      missingOrigin = !evidence;
      return evidence;
    });
    // The audited origin may arrive after the terminal. Keep its exact fallback
    // readable while the origin is unresolved.
    if (!missingOrigin) rows.push({ ...key, completed: fields?.completed_ms ?? null,
      interstream: fields?.interstream ?? null,
      prefix: fields && !fields.interstream ? Buffer.from(String(message.text).slice(0, 512), "utf16le") : null });
  }
  const last = candidates.at(-1);
  return { rows, next: candidates.length === PAGE_SIZE
    ? [last.provider, last.thread_id, last.turn_id, last.terminal_revision] : null };
}

export function readReadyAnswerRecoveryPage(db, { step, after }, lookupOrigin) {
  switch (step) {
    case "stale": return staleReadyAnswers(db, after, lookupOrigin);
    case "titles": return readyAnswerTitles(db, lookupOrigin);
    case "pending": return pendingReadyAnswers(db, after, lookupOrigin);
    default: throw new Error("Unknown ready-answer recovery page");
  }
}
