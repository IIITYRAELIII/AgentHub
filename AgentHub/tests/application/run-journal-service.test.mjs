import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { journalProjectFromWorkingDirectory } from "../../src/domain/journal-project-routing.mjs";
import { taskRepositoryKey } from "../../src/domain/task-git-reference.mjs";

import { RunJournalService } from "../../src/application/run-journal-service.mjs";
import { createInterstreamMessage } from "../../src/domain/interstream-message.mjs";
import { legacyTaskRunKeys, taskRunKey } from "../../src/domain/task-runs.mjs";

function fixture({
  statImpl = async () => ({}),
  recordWorkspaceEvents = false,
} = {}) {
  const calls = [];
  const workspaceCatalogStore = {
    ...(recordWorkspaceEvents ? {
      resolveThread: () => ({ workspaceId: "workspace-1", streamId: "stream-1" }),
      recordWorkspaceEvent: (value) => calls.push(["workspace-event", value]),
    } : {}),
  };
  const usageStore = {
    recordAutomaticAndProject: async (value) => { calls.push(["automatic", value]); return value; },
    recordAndProject: async (value) => { calls.push(["explicit", value]); return value; },
    mergeTurnTexts: async (value) => calls.push(["merge", value]),
    project: async (...args) => calls.push(["project", ...args]),
    retireLegacyStorage: async (value) => { calls.push(["retire", value]); return { removed: ["old"] }; },
  };
  const service = new RunJournalService({
    usageStore,
    workspaceCatalogStore,
    findProject: (root) => root === "C:/workspace" ? { path: root } : null,
    defaultProjectRoot: "C:/workspace",
    projectionProjectRoots: ["C:/workspace"],
    legacyLedgerFile: "legacy-ledger.json",
    legacyWorkLogFile: "WORK_LOG.md",
    messageLimit: 2,
    now: () => new Date("2026-08-04T12:00:00.000Z"),
    statImpl,
    logger: { log: (...args) => calls.push(["log", ...args]), error: (...args) => calls.push(["error", ...args]) },
  });
  return { service, calls };
}

test("direct final identity survives successive interstream completions and journal restore", () => {
  const { service } = fixture();
  const run = { provider: "codex", threadId: "test-thread", projectRoot: "C:/workspace" };
  const origin = { kind: "interstream", workspaceId: "w", workspaceName: "W", streamId: "other",
    streamName: "Other", provider: "codex", sourceThreadId: "origin", requestId: "priority-run" };
  const sub = { ...run, messageOrigin: origin, clientUserMessageId: "mcp:priority-run",
    prompt: createInterstreamMessage({ ...origin, text: "check" }) };
  const updatedAt = "2026-11-24T05:00:00.000Z";
  service.rememberLastMessage({ ...sub, turnId: "sub0" }, "zero", { updatedAt });
  service.rememberLastMessage({ ...run, turnId: "mine" }, "direct", { updatedAt, terminalRevision: 2 });
  for (const turnId of ["sub1", "sub2"]) service.rememberLastMessage({ ...sub, turnId }, "sub", { updatedAt });
  const restored = fixture().service;
  restored.restoreLastMessages(service.lastMessageSnapshot());
  assert.equal(restored.lastMessageRecord(run).interstreamOnly, true);
  assert.deepEqual(restored.lastMessageRecord(run).lastDirectFinal, { turnId: "mine", updatedAt, terminalRevision: 2 });
  restored.rememberLastMessage({ ...run, turnId: "mine2" }, "next", { updatedAt });
  assert.equal(restored.lastMessageRecord(run).lastDirectFinal, undefined);
});

test("RunJournalService owns bounded last-message state by task identity", () => {
  const { service } = fixture();
  const task = (threadId) => ({ provider: "codex", projectRoot: "C:/workspace", threadId });
  service.rememberLastMessage(task("one"), "First");
  service.rememberLastMessage({ ...task("one"), turnId: "turn-2" }, "Updated");
  service.rememberLastMessage(task("two"), "Second");
  service.rememberLastMessage(task("three"), "Third");
  assert.equal(service.lastMessage(task("one")), "");
  assert.equal(service.lastMessage(task("two")), "Second");
  assert.equal(service.lastMessageRecord(task("three")).updatedAt, "2026-08-04T12:00:00.000Z");
  assert.equal(service.lastMessageRecord(task("three")).threadId, "three");
  assert.equal(service.lastMessageRecord(task("three")).provider, "codex");
  assert.equal(service.lastMessageSnapshot().length, 2);
});

test("RunJournalService preserves authoritative answer time during repeated observation", () => {
  const { service } = fixture();
  const task = { provider: "codex", projectRoot: "C:/workspace", threadId: "thread", turnId: "turn-1" };
  service.rememberLastMessage(task, "Answer", { updatedAt: "2026-08-04T03:52:00.000Z" });

  service.rememberLastMessage(task, "Answer");
  assert.equal(service.lastMessageRecord(task).updatedAt, "2026-08-04T03:52:00.000Z");

  service.rememberLastMessage(task, "Answer", { updatedAt: "2026-08-04T01:53:46.371Z" });
  assert.equal(service.lastMessageRecord(task).updatedAt, "2026-08-04T01:53:46.371Z");

  service.rememberLastMessage({ ...task, turnId: "older-turn" }, "Old answer", {
    updatedAt: "2026-08-04T01:00:00.000Z",
  });
  assert.equal(service.lastMessageRecord(task).text, "Answer");
});

test("verified legacy-turn cleanup removes only that exact saved completion", () => {
  const { service } = fixture();
  const target = { provider: "codex", projectRoot: "C:/workspace", threadId: "thread", turnId: "old-probe" };
  service.rememberLastMessage(target, "AGENT_HUB_CONTEXT_PROBE_OK_V1");
  assert.equal(service.rememberLastMessage({ ...target, turnId: "other-turn" }, "", { removeTurnId: true }), false);
  assert.equal(service.lastMessageRecord(target).turnId, "old-probe");
  assert.equal(service.rememberLastMessage(target, "", { removeTurnId: true }), true);
  assert.equal(service.lastMessageRecord(target), null);
  service.rememberLastMessage({ ...target, turnId: "new-turn" }, "Real answer");
  assert.equal(service.rememberLastMessage(target, "", { removeTurnId: true }), false);
  assert.equal(service.lastMessageRecord(target).text, "Real answer");
});

test("RunJournalService never replaces a newer exact terminal revision with an older projection", () => {
  const { service } = fixture();
  const task = { provider: "codex", projectRoot: "C:/workspace", threadId: "thread", turnId: "turn" };
  service.rememberLastMessage(task, "Richer final", { terminalRevision: 2 });
  const revision = service.revision;
  assert.equal(service.rememberLastMessage(task, "Older final", { terminalRevision: 1 }), false);
  assert.equal(service.lastMessage(task), "Richer final");
  assert.equal(service.lastMessageRecord(task).terminalRevision, 2);
  assert.equal(service.revision, revision);
});

test("RunJournalService preserves structural citations only on the exact terminal body and revision", () => {
  const { service } = fixture();
  const run = { provider: "codex", threadId: "thread", turnId: "turn",
    projectRoot: "C:/workspace", clientUserMessageId: "original" };
  const references = [{ index: 1, position: { start: 0, end: 8 } }];
  service.rememberLastMessage(run, "Цитата 1", { terminalRevision: 3, responseAnnotationReferences: references });
  service.rememberLastMessage({ ...run, clientUserMessageId: null }, "Цитата 1", { terminalRevision: 3 });
  assert.deepEqual(service.lastMessageRecord(run).responseAnnotationReferences, references);
  assert.equal(service.lastMessageRecord(run).clientUserMessageId, "original");
  service.rememberLastMessage(run, "Цитата 1", { terminalRevision: 4 });
  assert.equal(service.lastMessageRecord(run).responseAnnotationReferences, undefined);
});

test("RunJournalService rejects an older turn that finishes projection after a newer turn", () => {
  const { service } = fixture();
  const task = { provider: "codex", projectRoot: "C:/workspace", threadId: "thread" };

  service.rememberLastMessage({
    ...task,
    turnId: "turn-2",
    startedAt: "2026-08-04T12:00:02.000Z",
  }, "New answer");
  service.rememberLastMessage({
    ...task,
    turnId: "turn-1",
    startedAt: "2026-08-04T12:00:01.000Z",
  }, "Old answer", { updatedAt: "2026-08-04T12:00:04.000Z" });

  assert.equal(service.lastMessageRecord(task).text, "New answer");
  assert.equal(service.lastMessageRecord(task).turnId, "turn-2");
  assert.equal(service.lastMessageRecord(task).startedAt, "2026-08-04T12:00:02.000Z");
});

test("RunJournalService revision changes only when the last-message projection changes", () => {
  const { service } = fixture();
  const task = { provider: "codex", projectRoot: "C:/workspace", threadId: "thread", turnId: "turn-1" };

  assert.equal(service.revision, 0);
  assert.equal(service.rememberLastMessage(task, "Answer", { updatedAt: "2026-08-04T03:52:00.000Z" }), true);
  assert.equal(service.revision, 1);
  assert.equal(service.rememberLastMessage(task, "Answer"), false);
  assert.equal(service.revision, 1);
  assert.equal(service.rememberLastMessage(task, "Updated"), true);
  assert.equal(service.revision, 2);
});

test("RunJournalService preserves marker-shaped ordinary answers on live and restored paths", () => {
  const { service } = fixture();
  const task = { provider: "codex", projectRoot: "C:/workspace", threadId: "thread", turnId: "probe" };

  assert.equal(service.rememberLastMessage(task, "AGENT_HUB_CONTEXT_PROBE"), true);
  assert.equal(service.lastMessage(task), "AGENT_HUB_CONTEXT_PROBE");
  assert.equal(service.restoreLastMessages([
    ["probe", { provider: "codex", text: "AGENT_HUB_CONTEXT_PROBE_OK_V1" }],
    ["answer", { provider: "codex", text: "Рабочий ответ" }],
  ]), 2);
  assert.deepEqual(service.lastMessageSnapshot().map(([, value]) => value.text), ["AGENT_HUB_CONTEXT_PROBE_OK_V1", "Рабочий ответ"]);
});

test("RunJournalService keeps reserved probe output for an explicit user operation", () => {
  const { service } = fixture();
  const task = {
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread",
    turnId: "manual-probe-text",
    operationKind: "user-turn",
    clientUserMessageId: "client-manual-probe",
  };

  assert.equal(service.rememberLastMessage(task, "AGENT_HUB_CONTEXT_PROBE_OK_V1"), true);
  assert.equal(service.lastMessage(task), "AGENT_HUB_CONTEXT_PROBE_OK_V1");

  const restored = fixture().service;
  assert.equal(restored.restoreLastMessages(service.lastMessageSnapshot()), 1);
  assert.equal(restored.lastMessage(task), "AGENT_HUB_CONTEXT_PROBE_OK_V1");
});

test("RunJournalService restores only valid bounded message records", () => {
  const { service } = fixture();
  const restored = service.restoreLastMessages([
    ["old", { text: "Old" }],
    ["bad", {}],
    ["new-1", { text: "One" }],
    ["new-2", { text: "Two" }],
  ]);
  assert.equal(restored, 2);
  assert.deepEqual(service.lastMessageSnapshot().map(([key]) => key), ["new-1", "new-2"]);
});

test("RunJournalService lazily migrates legacy last-message task keys", () => {
  const { service } = fixture();
  const task = {
    streamId: "stream-1",
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-2",
  };
  const [streamKey, providerThreadKey] = legacyTaskRunKeys(task);
  service.restoreLastMessages([
    [providerThreadKey, {
      provider: "codex",
      threadId: "thread-2",
      text: "Older answer",
      updatedAt: "2026-08-20T22:50:23.628Z",
    }],
    [streamKey, {
      provider: "codex",
      threadId: "thread-2",
      text: "Latest answer",
      updatedAt: "2026-08-20T22:50:40.466Z",
    }],
  ]);

  assert.equal(service.lastMessageRecord(task).text, "Latest answer");
  assert.deepEqual(service.lastMessageSnapshot().map(([key]) => key), [taskRunKey(task)]);
});

test("RunJournalService does not migrate a previous Thread message into a reborn Thread", () => {
  const { service } = fixture();
  const task = {
    streamId: "stream-1",
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread-2",
  };
  const [streamKey] = legacyTaskRunKeys(task);
  service.restoreLastMessages([[streamKey, {
    provider: "codex",
    threadId: "thread-1",
    text: "Previous Thread answer",
    updatedAt: "2026-08-20T22:40:00.000Z",
  }]]);

  assert.equal(service.lastMessageRecord(task), null);
  assert.deepEqual(service.lastMessageSnapshot().map(([key]) => key), [streamKey]);
});

test("journal routing uses the source project key without a Task and retains a saved directory", async () => {
  const { service, calls } = fixture();
  const original = path.resolve("original-workspace");
  const managed = path.resolve("removed-checkouts");
  const removed = path.join(managed, "retired-slot", taskRepositoryKey(original));
  let registered = [original];
  service.resolveJournalProject = directory => journalProjectFromWorkingDirectory(directory, {
    managedCheckoutRoot: managed, configuredProject: () => null, registeredDirectories: () => registered,
  });
  const source = await service.projectForWorkingDirectory(removed);
  assert.equal(source.path, original);
  registered = [path.resolve("moved-workspace")];
  const turn = { provider: "codex", threadId: "exact-thread", turnId: "exact-turn", terminalRevision: 7,
    projectRoot: removed, completedAt: "2026-08-04T12:00:00.000Z" };
  await assert.rejects(service.projectTurn(turn), /Cannot find journal project/u);
  await service.projectTurn({ ...turn, journalProjectRoot: original });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].projectRoot, original);
  assert.equal(calls[0][1].terminalRevision, 7);
});

test("RunJournalService selects automatic and explicit journal projection paths", async () => {
  const { service, calls } = fixture();
  const completion = {
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread",
    turnId: "turn",
    runId: "run-1",
    taskTitle: "Task",
    status: "completed",
  };
  await service.projectTurn(completion, { body: "Useful final answer" });
  await service.projectTurn({ ...completion, message: { workLogId: "row-1" } }, { title: "Title" });
  assert.equal(calls[0][0], "automatic");
  assert.equal(calls[0][1].title, "Useful final answer");
  assert.equal(calls[0][1].runId, "run-1");
  assert.equal(calls[1][0], "explicit");
  assert.equal(calls[1][1].workLogId, "row-1");
});

test("RunJournalService records a deterministic Workspace completion event", async () => {
  const { service, calls } = fixture({ recordWorkspaceEvents: true });
  await service.projectTurn({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread",
    turnId: "turn",
    status: "completed",
  }, { body: "Useful final answer" });

  const event = calls.find(([name]) => name === "workspace-event")?.[1];
  assert.equal(event.workspaceId, "workspace-1");
  assert.equal(event.streamId, "stream-1");
  assert.equal(event.type, "run.completed");
  assert.equal(event.subjectId, "turn");
  assert.match(event.dedupeKey, /^run\.completed:[a-f0-9]{64}$/u);
  assert.equal(calls.some(([name]) => name === "error"), false);
});

test("RunJournalService projects the initial and every steered message", async () => {
  const { service, calls } = fixture();
  await service.projectTurn({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread",
    turnId: "turn",
    prompts: ["Изначальный запрос", "Первое уточнение", "Второе уточнение"],
    status: "completed",
  }, { body: "Готово" });

  assert.equal(
    calls[0][1].prompt,
    "Изначальный запрос\n\nПервое уточнение\n\nВторое уточнение",
  );
});

test("RunJournalService preserves focused-turn interstream identity", async () => {
  const { service, calls } = fixture();
  const messageOrigin = {
    kind: "interstream",
    workspaceId: "workspace-1",
    workspaceName: "Agent HUB",
    streamId: "stream-release-manager",
    streamName: "Release Manager",
    provider: "codex",
    sourceThreadId: "thread-release-manager",
    requestId: "journal-origin-1",
  };
  const rawPrompt = createInterstreamMessage({ ...messageOrigin, text: "Начни работу" });
  await service.projectTurn({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread",
    turnId: "turn",
    prompt: rawPrompt,
    clientUserMessageId: "mcp:journal-origin-1",
    messageOrigin,
    status: "completed",
  }, { body: "Готово" });

  assert.equal(calls[0][1].clientUserMessageId, "mcp:journal-origin-1");
  assert.deepEqual(calls[0][1].messageOrigin, { kind: "interstream", ...messageOrigin });
  assert.equal(calls[0][1].prompt, rawPrompt);
});

test("RunJournalService preserves an envelope-shaped literal after trusted normalization", async () => {
  const { service, calls } = fixture();
  const literal = [
    "<agent-hub-stream-message>",
    JSON.stringify({
      workspaceId: "workspace-1",
      workspaceName: "Agent HUB",
      streamId: "stream-release-manager",
      streamName: "Release Manager",
    }),
    "</agent-hub-stream-message>",
    "Keep this literal.",
  ].join("\n");
  await service.projectTurn({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread",
    turnId: "turn",
    prompts: [literal],
    status: "completed",
  }, { body: "Готово" });

  assert.equal(calls[0][1].prompt, literal);
});

test("RunJournalService never derives Task release evidence from provider completions", async () => {
  const { service, calls } = fixture();
  await service.projectTurn({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread",
    turnId: "turn",
    changedFiles: ["AgentHub/app.js"],
    status: "completed",
  }, { title: "Regular work" });

  assert.equal(calls.some(([name]) => name === "automatic"), true);
  assert.equal(calls.some(([name]) => name === "task-turn" || name === "task-freeze"), false);
});

test("RunJournalService forwards deferred projection for historical accounting", async () => {
  const { service, calls } = fixture();
  await service.projectTurn({
    provider: "codex",
    projectRoot: "C:/workspace",
    threadId: "thread",
    turnId: "historical-turn",
    status: "completed",
  }, { deferProjection: true });

  assert.equal(calls[0][0], "automatic");
  assert.equal(calls[0][1].deferProjection, true);
});

test("RunJournalService initializes projection before retiring verified legacy storage", async () => {
  const { service, calls } = fixture();
  const retirement = await service.initialize({
    pending: [{ workLogId: "pending" }],
    completions: [{ message: { workLogId: "completed" } }],
  });
  assert.deepEqual(calls.slice(0, 3).map(([name]) => name), ["merge", "project", "retire"]);
  assert.deepEqual(retirement.removed, ["old"]);
});

test("RunJournalService keeps legacy files when no ledger exists", async () => {
  const missing = new Error("missing");
  missing.code = "ENOENT";
  const { service, calls } = fixture({ statImpl: async () => { throw missing; } });
  assert.equal(await service.initialize({
    pending: [],
    completions: Array.from({ length: 1000 }, () => ({ message: null })),
  }), null);
  assert.deepEqual(calls.map(([name]) => name), ["project"]);
});
