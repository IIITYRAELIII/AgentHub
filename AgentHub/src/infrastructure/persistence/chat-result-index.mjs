import "../../../assets/web-app/message-view-controller.js";
import "../../../assets/web-app/messages/lifecycle.js";
import { isCodexAutoCompactionTurnId } from "../../domain/codex-internal-turn.mjs";
import { isLegacyCodexContextProbeTurn } from "../../domain/legacy-codex-context-probe.mjs";
import { historyTurnTimestamp } from "../../domain/history-chronology.mjs";

const { markdownResultLinks } = globalThis.AgentHubMessageView;
const { historicalMessagesForDisplay } = globalThis.AgentHubMessageLifecycle;
const PAGE_SIZE = 7;

export function configureChatResultIndex(database) {
  const existed = database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'task_chat_result_links'").get();
  database.exec(`
    CREATE TABLE IF NOT EXISTS task_chat_result_links (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      turn_position REAL NOT NULL,
      message_position INTEGER NOT NULL,
      link_position INTEGER NOT NULL,
      chronology_ms INTEGER,
      item_id TEXT NOT NULL,
      occurred_at TEXT,
      markdown TEXT NOT NULL,
      attachments_json TEXT NOT NULL,
      first_dated_ms INTEGER,
      last_dated_ms INTEGER,
      PRIMARY KEY (provider, thread_id, turn_id, message_position, link_position)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS task_chat_result_links_page
      ON task_chat_result_links(provider, thread_id, chronology_ms DESC,
        turn_position DESC, turn_id DESC, message_position DESC, link_position DESC)
      WHERE turn_id <> '';
  `);
  // A reserved empty turn ID stores Thread boundaries in the results index.
  // Copy only the dated boundaries on upgrade. There are no links to import here.
  if (!existed) database.exec(`
    INSERT OR IGNORE INTO task_chat_result_links (
      provider, thread_id, turn_id, turn_position, message_position, link_position,
      item_id, markdown, attachments_json, first_dated_ms, last_dated_ms
    )
    SELECT t.provider, t.thread_id, '', 0, -1, -1, '', '', '[]',
      (SELECT dated_ms FROM task_chat_result_chronology d
        WHERE d.provider = t.provider AND d.thread_id = t.thread_id AND dated_ms IS NOT NULL
        ORDER BY position, turn_id LIMIT 1),
      (SELECT dated_ms FROM task_chat_result_chronology d
        WHERE d.provider = t.provider AND d.thread_id = t.thread_id AND dated_ms IS NOT NULL
        ORDER BY position DESC, turn_id DESC LIMIT 1)
    FROM (SELECT DISTINCT provider, thread_id FROM task_chat_result_chronology WHERE dated_ms IS NOT NULL) t
  `);
}

function annotatedTurnResults(turn) {
  if (!(String(turn.answer ?? "").includes('"hub-result"')
    || turn.messages?.some(message => message.role === "agent" && String(message.text ?? "").includes('"hub-result"')))) return [];
  return historicalMessagesForDisplay(turn);
}

function revisionKey(provider, threadId) {
  return "chat_result_revision:" + JSON.stringify([provider, threadId]);
}

export function readChatResultRevision(database, provider, threadId) {
  return Number(database.prepare("SELECT value FROM task_read_model_meta WHERE key = ?")
    .get(revisionKey(provider, threadId))?.value ?? 0);
}

function resultRevisionWriter(database) {
  return database.prepare(`
    INSERT INTO task_read_model_meta (key, value) VALUES (?, '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
  `);
}

export function writeChatResultThreadBounds(database, provider, threadId, first, last) {
  const change = first === null
    ? database.prepare(`
      DELETE FROM task_chat_result_links
      WHERE provider = ? AND thread_id = ? AND turn_id = '' AND message_position = -1 AND link_position = -1
    `).run(provider, threadId)
    : database.prepare(`
      INSERT INTO task_chat_result_links (
        provider, thread_id, turn_id, turn_position, message_position, link_position,
        item_id, markdown, attachments_json, first_dated_ms, last_dated_ms
      ) VALUES (?, ?, '', 0, -1, -1, '', '', '[]', ?, ?)
      ON CONFLICT(provider, thread_id, turn_id, message_position, link_position) DO UPDATE SET
        first_dated_ms = excluded.first_dated_ms, last_dated_ms = excluded.last_dated_ms
      WHERE first_dated_ms IS NOT excluded.first_dated_ms OR last_dated_ms IS NOT excluded.last_dated_ms
    `).run(provider, threadId, first, last);
  if (change.changes) resultRevisionWriter(database).run(revisionKey(provider, threadId));
}

export function chatResultWriter(database, {
  projectAttachments = attachments => attachments ?? [],
  batchTurnIds = new Set(),
  insertOnly = false,
} = {}) {
  const replaceRevision = resultRevisionWriter(database);
  const read = database.prepare(`
    SELECT message_position, link_position, chronology_ms, item_id, occurred_at, markdown, attachments_json, turn_position
    FROM task_chat_result_links WHERE provider = ? AND thread_id = ? AND turn_id = ?
    ORDER BY message_position, link_position
  `);
  const remove = database.prepare(`
    DELETE FROM task_chat_result_links WHERE provider = ? AND thread_id = ? AND turn_id = ?
  `);
  const insert = database.prepare(`
    INSERT INTO task_chat_result_links (
      provider, thread_id, turn_id, message_position, link_position, chronology_ms,
      item_id, occurred_at, markdown, attachments_json, turn_position
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const existingOrder = database.prepare(`
    SELECT turn_id, MAX(turn_position) AS position
    FROM task_chat_result_links WHERE provider = ? AND thread_id = ? AND turn_id <> '' AND chronology_ms IS ?
    GROUP BY turn_id
  `);
  const positions = new Map();
  function nextPosition(provider, threadId, chronology) {
    const key = JSON.stringify([provider, threadId, chronology]);
    let position = positions.get(key);
    if (position === undefined) {
      // Turns that rolled out of the incoming history keep their place. Assign
      // new positions to its suffix in the canonical sequence, even on ties.
      position = existingOrder.all(provider, threadId, chronology).reduce((max, row) =>
        batchTurnIds.has(row.turn_id) ? max : Math.max(max, row.position), -1);
    }
    positions.set(key, position + 1);
    return position + 1;
  }
  return (provider, threadId, turn, { knownAnswer, turnPosition, chronology = historyTurnTimestamp(turn) } = {}) => {
    if (turn.active === true) return;
    const messages = annotatedTurnResults({ ...turn, provider });
    const identity = [provider, threadId, turn.id];
    if (!messages.length
      || (provider === "codex" && (isCodexAutoCompactionTurnId(turn.id) || isLegacyCodexContextProbeTurn(turn)))) {
      if (!insertOnly && remove.run(...identity).changes) replaceRevision.run(revisionKey(provider, threadId));
      return;
    }
    const previous = read.all(...identity).map(row => Object.values(row));
    if (insertOnly && previous.length) return;
    const seen = new Set();
    const sources = [];
    const rows = [];
    for (const [position, message] of messages.entries()) {
      if (message.role !== "agent" || !message.itemId || seen.has(message.itemId)) continue;
      seen.add(message.itemId);
      const links = markdownResultLinks(message.text);
      if (!links.length) continue;
      sources.push(message);
      const time = message.time ?? turn.completedAt ?? null;
      const attachments = JSON.stringify(projectAttachments(message.attachments));
      for (const [index, markdown] of links.entries()) {
        rows.push([position, index, chronology, message.itemId, time, markdown, attachments]);
      }
    }
    // Saving a new turn often includes an unchanged slice of older answers.
    // Keep an existing index current without importing that slice on replay.
    if (!previous.length && rows.length && knownAnswer && sources.every(knownAnswer)) return;
    if (rows.length) {
      const position = turnPosition ?? nextPosition(provider, threadId, chronology);
      for (const row of rows) row.push(position);
    }
    if (JSON.stringify(previous) === JSON.stringify(rows)) return;
    remove.run(...identity);
    for (const row of rows) insert.run(...identity, ...row);
    replaceRevision.run(revisionKey(provider, threadId));
  };
}

export function readChatResultPage(database, references, before) {
  const threads = [...new Map(references.map(thread => [
    JSON.stringify([thread.provider, thread.threadId]), thread,
  ])).values()];
  let cursor;
  let cursorThread = -1;
  if (before != null) {
    try { cursor = JSON.parse(before); } catch { /* Invalid cursor is handled below. */ }
    if (Array.isArray(cursor) && cursor.length === 8) {
      cursorThread = threads.findIndex(thread => thread.provider === cursor[1] && thread.threadId === cursor[2]);
    }
    if (cursorThread < 0 || !Number.isSafeInteger(cursor[0]) || typeof cursor[3] !== "boolean"
      || !Number.isFinite(cursor[4]) || typeof cursor[5] !== "string"
      || !Number.isSafeInteger(cursor[6]) || !Number.isSafeInteger(cursor[7])) {
      throw new Error("Некорректная страница результатов.");
    }
  }
  const readBounds = database.prepare(`
    SELECT first_dated_ms, last_dated_ms FROM task_chat_result_links
    WHERE provider = ? AND thread_id = ? AND turn_id = '' AND message_position = -1 AND link_position = -1
  `);
  const bounds = threads.map(({ provider, threadId }) => readBounds.get(provider, threadId));
  const trailingTimes = [];
  let next = null;
  for (let index = threads.length - 1; index >= 0; index -= 1) {
    trailingTimes[index] = next;
    next = bounds[index]?.first_dated_ms ?? next;
  }
  let previous = 0;
  for (let index = 0; index < threads.length; index += 1) {
    previous = bounds[index]?.last_dated_ms ?? previous;
    trailingTimes[index] ??= previous;
  }

  const select = (dated, predicate = "") => database.prepare(`
    SELECT provider, thread_id, turn_id, turn_position, message_position, link_position, chronology_ms, item_id, occurred_at,
      markdown, attachments_json FROM task_chat_result_links
    WHERE provider = ? AND thread_id = ? AND turn_id <> ''
      AND chronology_ms IS ${dated ? "NOT NULL" : "NULL"} ${predicate}
    ORDER BY chronology_ms DESC, turn_position DESC, turn_id DESC, message_position DESC, link_position DESC
    LIMIT ${PAGE_SIZE + 1}
  `);
  const readDated = select(true);
  const earlier = cursor && select(true, "AND chronology_ms < ?");
  const earlierOrTie = cursor && select(true, "AND chronology_ms <= ?");
  const sameThread = cursor && select(true, "AND (chronology_ms, turn_position, turn_id, message_position, link_position) < (?, ?, ?, ?, ?)");
  const readTrailing = select(false);
  const earlierTrailing = cursor && select(false, "AND (turn_position, turn_id, message_position, link_position) < (?, ?, ?, ?)");
  const newestFirst = threads.flatMap(({ provider, threadId }, index) => {
    const dated = !cursor ? readDated.all(provider, threadId)
      : index === cursorThread && !cursor[3] ? sameThread.all(provider, threadId, cursor[0], ...cursor.slice(4))
        : (index <= cursorThread ? earlierOrTie : earlier).all(provider, threadId, cursor[0]);
    const trailingTime = trailingTimes[index];
    let trailing = [];
    if (!cursor || trailingTime < cursor[0] || (trailingTime === cursor[0] && index < cursorThread)) {
      trailing = readTrailing.all(provider, threadId);
    } else if (trailingTime === cursor[0] && index === cursorThread && cursor[3]) {
      trailing = earlierTrailing.all(provider, threadId, ...cursor.slice(4));
    }
    return [...dated.map(row => ({ ...row, index, sortTime: row.chronology_ms, trailing: false })),
      ...trailing.map(row => ({ ...row, index, sortTime: trailingTime, trailing: true }))];
  }).sort((a, b) => b.sortTime - a.sortTime || b.index - a.index || Number(b.trailing) - Number(a.trailing));
  const page = newestFirst.slice(0, PAGE_SIZE);
  const last = page.at(-1);
  return {
    links: page.reverse().map(row => ({
      provider: row.provider, threadId: row.thread_id, turnId: row.turn_id, itemId: row.item_id,
      time: row.occurred_at, markdown: row.markdown, attachments: JSON.parse(row.attachments_json),
    })),
    nextBefore: newestFirst.length > PAGE_SIZE
      ? JSON.stringify([last.sortTime, last.provider, last.thread_id, last.trailing, last.turn_position,
        last.turn_id, last.message_position, last.link_position])
      : null,
  };
}
