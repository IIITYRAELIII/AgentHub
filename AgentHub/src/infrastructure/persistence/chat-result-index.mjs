import "../../../assets/web-app/message-view-controller.js";
import "../../../assets/web-app/messages/lifecycle.js";
import { isCodexAutoCompactionTurnId } from "../../domain/codex-internal-turn.mjs";
import { isLegacyCodexContextProbeTurn } from "../../domain/legacy-codex-context-probe.mjs";

const { markdownResultLinks } = globalThis.AgentHubMessageView;
const { historicalMessagesForDisplay } = globalThis.AgentHubMessageLifecycle;
const PAGE_SIZE = 7;

export function configureChatResultIndex(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS task_chat_result_links (
      provider TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      message_position INTEGER NOT NULL,
      link_position INTEGER NOT NULL,
      chronology_ms INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      occurred_at TEXT,
      markdown TEXT NOT NULL,
      attachments_json TEXT NOT NULL,
      PRIMARY KEY (provider, thread_id, turn_id, message_position, link_position)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS task_chat_result_links_page
      ON task_chat_result_links(provider, thread_id, chronology_ms DESC,
        turn_id DESC, message_position DESC, link_position DESC);
  `);
}

function epoch(value) {
  const ms = Date.parse(value ?? "");
  return Number.isFinite(ms) ? ms : null;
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

export function chatResultWriter(database, projectAttachments = attachments => attachments ?? []) {
  const replaceRevision = database.prepare(`
    INSERT INTO task_read_model_meta (key, value) VALUES (?, '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
  `);
  const read = database.prepare(`
    SELECT message_position, link_position, chronology_ms, item_id, occurred_at, markdown, attachments_json
    FROM task_chat_result_links WHERE provider = ? AND thread_id = ? AND turn_id = ?
    ORDER BY message_position, link_position
  `);
  const remove = database.prepare(`
    DELETE FROM task_chat_result_links WHERE provider = ? AND thread_id = ? AND turn_id = ?
  `);
  const insert = database.prepare(`
    INSERT INTO task_chat_result_links (
      provider, thread_id, turn_id, message_position, link_position, chronology_ms,
      item_id, occurred_at, markdown, attachments_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  return (provider, threadId, turn, knownAnswer) => {
    if (turn.active === true) return;
    const messages = annotatedTurnResults({ ...turn, provider });
    const identity = [provider, threadId, turn.id];
    if (!messages.length
      || (provider === "codex" && (isCodexAutoCompactionTurnId(turn.id) || isLegacyCodexContextProbeTurn(turn)))) {
      if (remove.run(...identity).changes) replaceRevision.run(revisionKey(provider, threadId));
      return;
    }
    const dated = [turn.time, turn.completedAt, ...messages.map(message => message.time)].map(epoch).filter(ms => ms !== null);
    const chronology = epoch(turn.startedAt) ?? (dated.length ? Math.min(...dated) : 0);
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
    const previous = read.all(...identity).map(row => Object.values(row));
    if (JSON.stringify(previous) === JSON.stringify(rows)) return;
    // Saving a new turn often includes an unchanged slice of older answers.
    // Keep an existing index current without importing that slice on replay.
    if (!previous.length && rows.length && knownAnswer && sources.every(knownAnswer)) return;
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
    if (Array.isArray(cursor) && cursor.length === 6) {
      cursorThread = threads.findIndex(thread => thread.provider === cursor[1] && thread.threadId === cursor[2]);
    }
    if (cursorThread < 0 || !Number.isSafeInteger(cursor[0]) || typeof cursor[3] !== "string"
      || !Number.isSafeInteger(cursor[4]) || !Number.isSafeInteger(cursor[5])) {
      throw new Error("Некорректная страница результатов.");
    }
  }
  const select = predicate => database.prepare(`
    SELECT provider, thread_id, turn_id, message_position, link_position, chronology_ms, item_id, occurred_at,
      markdown, attachments_json FROM task_chat_result_links
    WHERE provider = ? AND thread_id = ? ${predicate}
    ORDER BY chronology_ms DESC, turn_id DESC, message_position DESC, link_position DESC
    LIMIT ${PAGE_SIZE + 1}
  `);
  const read = select("");
  const earlier = cursor && select("AND chronology_ms < ?");
  const earlierOrTie = cursor && select("AND chronology_ms <= ?");
  const sameThread = cursor && select("AND (chronology_ms, turn_id, message_position, link_position) < (?, ?, ?, ?)");
  const newestFirst = threads.flatMap(({ provider, threadId }, index) => {
    const rows = !cursor ? read.all(provider, threadId)
      : index === cursorThread ? sameThread.all(provider, threadId, cursor[0], ...cursor.slice(3))
        : (index < cursorThread ? earlierOrTie : earlier).all(provider, threadId, cursor[0]);
    return rows.map(row => ({ ...row, index }));
  }).sort((a, b) => b.chronology_ms - a.chronology_ms || b.index - a.index);
  const page = newestFirst.slice(0, PAGE_SIZE);
  const last = page.at(-1);
  return {
    links: page.reverse().map(row => ({
      provider: row.provider, threadId: row.thread_id, turnId: row.turn_id, itemId: row.item_id,
      time: row.occurred_at, markdown: row.markdown, attachments: JSON.parse(row.attachments_json),
    })),
    nextBefore: newestFirst.length > PAGE_SIZE
      ? JSON.stringify([last.chronology_ms, last.provider, last.thread_id, last.turn_id, last.message_position, last.link_position])
      : null,
  };
}
