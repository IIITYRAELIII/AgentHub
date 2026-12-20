import { createHash } from "node:crypto";

// The same canonical answer and cursor projection is used for addressed reads
// and for the Desktop snapshot worker.
export function projectReadyAnswers(store, accountId, source, hasUnread, readIndexed = (provider, threadId, cursor) =>
  store.readyAnswers?.(provider, threadId, cursor) ?? []) {
  const { savedFinal, directFinal } = source;
  const retained = (final) => final && !store.supersedes?.(final) ? final : null;
  const saved = retained(savedFinal);
  const provider = saved?.provider ?? source.provider;
  const threadId = saved?.threadId ?? source.threadId;
  const identified = ["codex", "claude", "opencode"].includes(provider) && Boolean(threadId);
  const cursor = identified && typeof store.get === "function"
    ? store.get({ accountId, provider, threadId }) : null;
  const indexed = identified ? readIndexed(provider, threadId, cursor) : [];
  if (indexed === null) return null;
  const direct = retained(directFinal);
  const byTurn = new Map();
  for (const final of [direct, saved, ...indexed]) {
    if (!final) continue;
    const previous = byTurn.get(final.turnId);
    if (previous && previous.revision > final.revision) continue;
    if (previous?.revision === final.revision) {
      // Keep the legacy cursor guard and a saved direct title while the
      // background fills the index. The exact index owns classification.
      byTurn.set(final.turnId, { ...final,
        ...(previous.migrationGuard ? { migrationGuard: previous.migrationGuard } : {}),
        ...(!final.interstreamOnly && !final.title && previous.title ? { title: previous.title } : {}),
      });
    } else {
      byTurn.set(final.turnId, final);
    }
  }
  const ordered = [...byTurn.values()].sort((a, b) => Date.parse(a.completedAt) - Date.parse(b.completedAt)
    || (a.turnId < b.turnId ? -1 : a.turnId > b.turnId ? 1 : 0));
  const latestFinal = ordered.at(-1) ?? null;
  const isUnread = final => final && hasUnread({
    accountId,
    provider: final.provider, threadId: final.threadId, answerAt: final.completedAt,
    answerTurnId: final.turnId, answerRevision: final.revision, migrationGuard: final.migrationGuard,
  }, cursor);
  const readyAnswers = ordered.filter(isUnread);
  const unread = readyAnswers.length > 0;
  const priority = latestFinal?.interstreamOnly && readyAnswers.findLast(answer => !answer.interstreamOnly);
  return {
    readyAnswers, latestFinal,
    ...(priority ? { priorityFinal: priority } : {}),
    readCursor: cursor ? { answerAtMs: cursor.answerAtMs, answerTurnId: cursor.answerTurnId,
      answerRevision: cursor.answerRevision } : null,
    unread,
  };
}

export function summarizeReadyAnswers({ readyAnswers, ...answerState }) {
  return {
    ...answerState,
    readyAnswerQueue: {
      first: readyAnswers[0] ?? null,
      tail: readyAnswers.at(-1) ?? null,
      direct: readyAnswers.findLast(answer => !answer.interstreamOnly) ?? null,
      failed: readyAnswers.findLast(answer => answer.status === "failed") ?? null,
      count: readyAnswers.length,
      version: createHash("sha256").update(JSON.stringify(readyAnswers)).digest("base64url").slice(0, 22),
    },
  };
}

export function pageReadyAnswers(projection, { after, limit, since = 0 }) {
  const answers = since ? projection.readyAnswers.filter(answer => Date.parse(answer.completedAt) >= since)
    : projection.readyAnswers;
  const start = after ? answers.findIndex(answer => answer.turnId === after.turnId
    && answer.revision === after.revision && answer.completedAt === after.completedAt) + 1 : 0;
  if (after && !start) return { answers: [], next: null, reset: true };
  const page = answers.slice(start, start + limit);
  return { answers: page, next: start + page.length < answers.length ? page.at(-1) : null };
}
