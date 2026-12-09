import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { ProviderTurnTerminalStore } from "../../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { TaskReadStateStore, taskHasUnreadAnswer } from "../../../src/infrastructure/persistence/task-read-state-store.mjs";

test("exact citation reads skip large uncited terminals and survive recovery and reopen", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-cited-answer-"));
  const reader = new TaskReadStateStore({ dataDir: directory });
  const writer = new ProviderTurnTerminalStore({ dataDir: directory });
  const body = "Result Цитата 1";
  const refs = [{ index: 1, position: { start: 7, end: body.length },
    target: { clientUserMessageId: "citation-source", explicitBatch: true, batchScoped: true } }];
  const identities = {};
  try {
    await reader.initialize();
    for (const turnId of ["new-cited", "new-ordinary", "old-cited", "old-ordinary"]) {
      const identity = { provider: "codex", threadId: "thread", turnId };
      const cited = turnId.endsWith("-cited");
      const text = cited ? body : "Ordinary result";
      const completedAt = "2026-11-22T10:00:00.000Z";
      await writer.commit({ ...identity, status: "completed", finalAnswer: text,
        lastMessage: { text, updatedAt: completedAt },
        payload: {
          completion: { finalAnswer: text, completedAt, responseAnnotationReferences: cited ? refs : [] },
          history: { responseText: text, activities: [{ detail: "x".repeat(16 * 1024 * 1024) }] },
        },
      });
      identities[turnId] = { ...identity, revision: 1, citedOnly: true };
    }
    const db = new DatabaseSync(path.join(directory, "runtime.sqlite"));
    try {
      assert.equal(db.prepare("SELECT count(*) AS count FROM provider_turn_terminals WHERE payload_bytes>=16777216")
        .get().count, 4);
      db.exec("DELETE FROM ready_answer_citation WHERE turn_id IN ('old-cited','old-ordinary')");
    } finally { db.close(); }
    const negative = (turnId, stage) => {
      const timings = Array.from({ length: 17 }, () => {
        const start = performance.now();
        const record = reader.committedAnswer(identities[turnId]);
        const elapsed = performance.now() - start;
        assert.equal(record, null);
        return elapsed;
      }).sort((a, b) => a - b);
      t.diagnostic(`${stage} ${turnId}: median exact negative ${timings[8].toFixed(3)} ms`);
    };
    negative("new-ordinary", "fresh");
    negative("old-ordinary", "before backfill");
    assert.deepEqual(reader.committedAnswer(identities["new-cited"]).responseAnnotationReferences, refs);
    assert.equal(reader.committedAnswer(identities["old-cited"]), null);
    assert.equal(reader.citationPresence(identities["old-cited"]), null);
    const missStarted = performance.now();
    const legacyRead = writer.recoverLegacyCitation(identities["old-cited"]);
    assert.equal(writer.recoverLegacyCitation(identities["old-cited"]), legacyRead);
    assert.deepEqual((await legacyRead).responseAnnotationReferences, refs);
    t.diagnostic(`legacy cited exact miss with 16 MiB payload: ${(performance.now() - missStarted).toFixed(1)} ms`);
    assert.equal(reader.citationPresence(identities["old-cited"]), true);
    await writer.backfillReadyAnswerTitles();
    negative("old-ordinary", "after backfill");
    const check = () => {
      assert.deepEqual(reader.committedAnswer(identities["old-cited"]).responseAnnotationReferences, refs);
      assert.equal(reader.citationPresence(identities["old-ordinary"]), false);
      assert.equal(reader.committedAnswer({ ...identities["old-cited"], revision: 2 }), null);
      assert.equal(reader.committedAnswer({ ...identities["old-ordinary"], citedOnly: false }).text, "Ordinary result");
    };
    check();
    await reader.close();
    await reader.initialize();
    check();
  } finally {
    await reader.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("read cursor is shared by account, not trusted device", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-read-state-"));
  const store = new TaskReadStateStore({ dataDir: directory, now: () => 1_700_000_000_000 });
  await store.initialize();
  try {
    const task = {
      accountId: "owner-42",
      provider: "codex",
      threadId: "thread-1",
      answerAt: "2026-08-02T10:00:00.000Z",
      answerTurnId: "turn-1",
      answerRevision: 1,
    };
    assert.equal(taskHasUnreadAnswer(task, store.get(task)), true);
    await store.markRead(task);
    assert.equal(taskHasUnreadAnswer(task, store.get({
      accountId: "owner-42",
      provider: "codex",
      threadId: "thread-1",
    })), false);
    assert.equal(taskHasUnreadAnswer(task, store.get({
      accountId: "another-owner",
      provider: "codex",
      threadId: "thread-1",
    })), true);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("read cursor stays monotonic across stale exact acknowledgements and reorder", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-read-state-"));
  const store = new TaskReadStateStore({ dataDir: directory });
  await store.initialize();
  const base = {
    accountId: "owner",
    provider: "claude",
    threadId: "thread-1",
    answerAt: "2026-08-02T10:00:00.000Z",
    answerTurnId: "turn-1",
    answerRevision: 1,
  };
  try {
    await store.markRead(base);
    assert.equal(taskHasUnreadAnswer({ ...base, answerRevision: 2 }, store.get(base)), true);
    assert.equal(taskHasUnreadAnswer({ ...base, answerTurnId: "turn-2" }, store.get(base)), true);
    assert.equal(taskHasUnreadAnswer({
      ...base,
      answerAt: "2026-08-02T10:00:01.000Z",
      answerTurnId: "turn-2",
    }, store.get(base)), true);
    const before = store.get(base);
    const revisionBeforeRetry = store.revision;
    await store.markRead(base);
    assert.equal(store.revision, revisionBeforeRetry);
    await store.markRead({
      ...base,
      answerAt: "2026-08-02T09:59:59.000Z",
      answerTurnId: "",
      answerRevision: 0,
    });
    assert.deepEqual(store.get(base), before);
    await store.markRead({
      ...base,
      answerAt: "2026-08-02T09:59:59.000Z",
      answerTurnId: "server-verified-turn",
      answerRevision: 2,
    });
    assert.deepEqual(store.get(base), before);

    const newer = {
      ...base,
      answerAt: "2026-08-02T10:00:01.000Z",
      answerTurnId: "turn-2",
      answerRevision: 1,
    };
    await store.markRead(newer);
    const afterNewer = store.get(base);
    const revisionAfterNewer = store.revision;
    assert.equal(afterNewer.answerTurnId, "turn-2");
    assert.deepEqual(await store.markRead(base), afterNewer);
    assert.equal(store.revision, revisionAfterNewer);
    assert.equal(taskHasUnreadAnswer(base, afterNewer), false);

    const equalTimeA = {
      ...base,
      threadId: "thread-equal-a",
      answerTurnId: "turn-a",
    };
    const equalTimeB = { ...equalTimeA, answerTurnId: "turn-b" };
    await store.markRead(equalTimeB);
    await store.markRead(equalTimeA);
    assert.equal(store.get(equalTimeA).answerTurnId, "turn-b");

    const reverseA = { ...equalTimeA, threadId: "thread-equal-reverse" };
    const reverseB = { ...equalTimeB, threadId: "thread-equal-reverse" };
    await store.markRead(reverseA);
    await store.markRead(reverseB);
    assert.equal(store.get(reverseA).answerTurnId, "turn-b");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy revision migration does not resurrect the same read final", () => {
  const cursor = {
    answerAtMs: Date.parse("2026-08-24T20:37:30.206Z"),
    answerTurnId: "turn-legacy",
    answerRevision: 0,
  };
  assert.equal(taskHasUnreadAnswer({
    answerAt: "2026-08-24T20:37:30.206Z",
    answerTurnId: "turn-legacy",
    answerRevision: 1,
    migrationGuard: "legacy-terminal-revision",
  }, cursor), false);
  assert.equal(taskHasUnreadAnswer({
    answerAt: "2026-08-24T20:37:30.206Z",
    answerTurnId: "turn-legacy",
    answerRevision: 2,
    migrationGuard: "legacy-terminal-revision",
  }, cursor), true);
  assert.equal(taskHasUnreadAnswer({
    answerAt: "2026-08-24T20:37:30.206Z",
    answerTurnId: "turn-new",
    answerRevision: 1,
    migrationGuard: "legacy-terminal-revision",
  }, cursor), true);
});
