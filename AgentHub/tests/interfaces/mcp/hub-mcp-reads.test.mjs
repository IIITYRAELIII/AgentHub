import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CommandTraceService } from "../../../src/application/command-trace-service.mjs";
import { HubMcpService } from "../../../src/application/hub-mcp-service.mjs";
import { AsyncUserQuestionService } from "../../../src/application/async-user-question-service.mjs";
import { AsyncUserQuestionStore } from "../../../src/infrastructure/persistence/async-user-question-store.mjs";
import { TaskBoardService } from "../../../src/application/task-board-service.mjs";
import { WorkLogUsageStore } from "../../../src/application/work-log-usage-store.mjs";
import { DesktopSystemService } from "../../../src/interfaces/desktop/desktop-system-service.mjs";
import { HubMcpServer } from "../../../src/interfaces/mcp/hub-mcp-server.mjs";
import { JournalDatabase } from "../../../src/infrastructure/persistence/journal-database.mjs";
import { WorkspaceCatalogStore } from "../../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { TaskBoardStore } from "../../../src/infrastructure/persistence/task-board-store.mjs";
import { LocalTaskSyncStore } from "../../../src/infrastructure/persistence/task-sync-store.mjs";
import { WorkLogUsageRepository } from "../../../src/infrastructure/persistence/work-log-usage-repository.mjs";
import { CommandTraceWorkerStore } from "../../../src/infrastructure/persistence/command-trace-worker-store.mjs";

test("MCP reads use retained SQLite history and search across exact scopes without changing the legacy wire", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-mcp-read-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const catalog = new WorkspaceCatalogStore({ databaseFile });
  const boardStore = new TaskBoardStore({ databaseFile });
  const journal = new JournalDatabase(databaseFile);
  const repository = new WorkLogUsageRepository({ databaseFile, journalDatabase: journal,
    ledgerFile: path.join(root, "legacy-journal.json"), normalizePersisted: ledger => ({ ledger, invalidRecords: [] }) });
  const history = new LocalTaskSyncStore({ databaseFile, filePath: path.join(root, "history.json"), historyLimit: 160 });
  const traceDatabaseFile = path.join(root, "trace.sqlite");
  const traceStore = new CommandTraceWorkerStore({ databaseFile: traceDatabaseFile });
  const traceService = new CommandTraceService({ store: traceStore });
  let server;
  t.after(async () => {
    await server?.close();
    await history.close();
    await repository.close();
    await traceStore.close();
    boardStore.close();
    catalog.close();
    await rm(root, { recursive: true, force: true });
  });
  await catalog.load();
  await history.load();
  await traceStore.initialize();
  const primary = await catalog.createWorkspace({ name: "Primary" });
  const secondary = await catalog.createWorkspace({ name: "Other" });
  const stream = await catalog.createStream({ workspaceId: primary.id, name: "Rotated" });
  const sibling = await catalog.createStream({ workspaceId: primary.id, name: "Sibling" });
  const foreign = await catalog.createStream({ workspaceId: secondary.id, name: "Foreign" });
  for (const [owner, threadId] of [[stream, "old"], [stream, "new"], [sibling, "sibling"], [foreign, "outside"]]) {
    await catalog.bindThread({ streamId: owner.id, provider: "codex", threadId, projectRoot: root });
  }
  const clock = index => new Date(Date.UTC(2026, 11, 22, 6, index)).toISOString();
  const phrase = "Редкая строка на русском с owner.readExact";
  const turns = Array.from({ length: 75 }, (_, i) => ({
    id: `turn-${i}`, prompt: `Request ${i}`, completed: true, startedAt: clock(i), completedAt: clock(i + 1),
    messages: [{ itemId: `answer-${i}`, role: "agent", text: [2, 73].includes(i) ? phrase : `Recorded output ${i}` }],
  }));
  const binding = threadId => ({ provider: "codex", threadId, projectRoot: root });
  await history.recordHistory(binding("old"), turns.slice(0, 60));
  await history.recordHistory(binding("new"), turns.slice(60));
  for (const name of ["sibling", "outside"]) {
    await history.recordHistory(binding(name), [{
      ...turns[2], id: `turn-${name}`, messages: [{ itemId: `answer-${name}`, role: "user", text: phrase }],
    }]);
  }
  await history.markMessageSearchThread(binding("old"));
  await journal.upsertRecords(turns.map(({ id, ...turn }, i) => ({
    ...turn, provider: "codex", threadId: i < 60 ? "old" : "new", turnId: id, projectRoot: root, body: `Journal ${i}`,
  })));
  const board = new TaskBoardService({ store: boardStore, workspaceCatalog: catalog });
  const local = await board.create({ text: "Поиск команды\n\nДетали owner.readExact", workspaceId: primary.id, bucket: "workspace" });
  const createdArchive = await board.create({ text: "Кириллица в архиве\n\nДетали owner.readExact", workspaceId: secondary.id, bucket: "workspace" });
  const archive = await board.update({ id: createdArchive.id, title: createdArchive.title,
    description: createdArchive.description, taskNumber: "FIX-197" });
  await boardStore.complete(archive.id);
  const backlog = await board.create({ text: "Проверка Backlog\n\nДетали owner.readExact", bucket: "backlog" });
  const traces = [];
  let observeReadTrace;
  const failedReadIds = [];
  const finishIndexing = Promise.withResolvers();
  t.after(() => finishIndexing.resolve());
  const indexedThreads = [];
  const scheduler = new DesktopSystemService({
    refreshHistory: async reference => {
      await finishIndexing.promise;
      indexedThreads.push(reference.threadId);
    },
    markMessageSearchThread: (...args) => history.markMessageSearchThread(...args),
  });
  const hub = new HubMcpService({ workspaceCatalog: catalog, taskBoard: board,
    workLog: new WorkLogUsageStore({ repository }),
    secret: "mcp-read-fixture", attachmentDirectory: root, taskLifecycle: {}, reconcilePendingOnStartup: false,
    recordCommandTrace: value => {
      traces.push(value);
      observeReadTrace?.(value);
      return traceService.recordBestEffort(value);
    },
  });
  hub.setHistoryReader(history, scheduler.scheduleWorkspaceMessageIndex.bind(scheduler));
  hub.setActiveRuns(() => [
    { id: "live-run", provider: "codex", threadId: "new", turnId: "live", streamId: stream.id, startedAt: clock(80), status: "running" },
    { id: "projected-run", provider: "codex", threadId: "new", turnId: "turn-74", streamId: stream.id, startedAt: clock(74), status: "running" },
  ]);
  const context_token = hub.contextToken({ provider: "codex", threadId: "new" });
  server = new HubMcpServer({ service: hub, secret: "mcp-read-fixture", logger: {}, requestTimeoutMs: 3_000 });
  const url = await server.start();
  let rpcId = 0;
  async function call(name, args = {}, error = null) {
    const response = await fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call",
      params: { name, arguments: { context_token, ...args } },
    }) });
    const { result } = await response.json();
    assert.equal(result.isError, Boolean(error), result.content?.[0].text);
    const traceId = response.headers.get("x-agent-hub-trace-id");
    assert.ok(traces.some(span => span.commandId === traceId
      && span.stage === "mcp-read-response" && span.metadata.bytes > 0 && span.outcome === (error ? "failed" : "succeeded")));
    if (error) {
      assert.match(result.content[0].text, error);
      failedReadIds.push(traceId);
      return null;
    }
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  }
  await t.test("hub_dialog uses the caller Stream, replays once and delivers through the question owner", async () => {
    const store = new AsyncUserQuestionStore({ dataDir: root });
    await store.load();
    const service = new AsyncUserQuestionService({ store });
    hub.setDialogOpener(params => service.openDialog(params));
    const rpc = async (method, params) => {
      const response = await fetch(url, { method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
      return (await response.json()).result;
    };
    const tool = (await rpc("tools/list", {})).tools.find(item => item.name === "hub_dialog");
    assert.deepEqual(tool.inputSchema.required, ["context_token", "request_id", "title", "questions"]);
    const args = { context_token, request_id: "dialog-1", title: "Музыка",
      text: "Собираю плейлист.\nВыбери жанр.", questions: [
        { title: "Что слушаем?", options: ["Джаз", "Рок"] }, { title: "Какую группу добавить?" },
      ] };
    const open = patch => rpc("tools/call", { name: "hub_dialog", arguments: { ...args, ...patch } });
    const receipt = await open({});
    assert.equal(receipt.isError, false, receipt.content[0].text);
    const { id } = receipt.structuredContent;
    assert.equal(receipt.structuredContent.streamId, stream.id);
    assert.equal((await open({})).structuredContent.id, id);
    assert.equal((await open({ title: "Другая тема" })).isError, true);
    assert.equal((await open({ context_token: "bad-token" })).isError, true);
    assert.equal((await open({ request_id: "empty", questions: [] })).isError, true);
    assert.equal((await open({ request_id: "undeliverable", text: "а".repeat(100_000) })).isError, true);
    assert.equal(service.snapshot().length, 1);
    const reopened = new AsyncUserQuestionStore({ dataDir: root });
    await reopened.load();
    const sent = [];
    const next = new AsyncUserQuestionService({ store: reopened,
      resolveTarget: async streamId => ({ provider: "codex", threadId: "rotated", streamId }),
      sendAnswer: async params => { sent.push(params); return { accepted: true }; } });
    const [question] = next.snapshot();
    assert.equal(question.kind, "async-user-input");
    assert.equal(question.key, id);
    assert.equal(question.dialog.title, args.title);
    assert.equal(question.text, args.text);
    assert.equal(question.streamId, stream.id);
    const answers = { "0": ["Рок"], "1": ["ДДТ"] };
    await next.resolve(id, "submit", { answers });
    await next.resolve(id, "submit", { answers });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].threadId, "rotated");
    assert.equal(sent[0].followUpMode, "steer");
    assert.match(sent[0].displayText, /Музыка[\s\S]+Что слушаем\?\nОтвет: Рок[\s\S]+Ответ: ДДТ/u);
    assert.ok(sent[0].text.includes("dialog-1"));
    assert.equal(next.snapshot().length, 0);
    const free = await open({ request_id: "dialog-2", text: "", questions: [{ title: "Любимая песня?" }] });
    await next.resolve(free.structuredContent.id, "decline");
    assert.equal(next.snapshot().length, 0);
    assert.equal(sent.length, 1);

    hub.setDialogOpener(params => next.openDialog(params));
    const option = "Подробный вариант. ".repeat(100).trimEnd();
    const questions = [{ title: "Первый?", options: ["Да", option] },
      { title: "Второй?", options: [option, "Нет"] }, { title: "Комментарий?" }];
    const proposal = (request_id, size) => open({ request_id, text: "а".repeat(size), questions });
    // Either long option alone fits. Both can be selected in the same reply.
    const oversized = await proposal("dialog-options", 97_000);
    assert.equal(oversized.isError, true);
    assert.match(oversized.content[0].text, /общий лимит сообщения/u);
    assert.equal(next.snapshot().length, 0);
    const accepted = await proposal("dialog-options-shorter", 96_000);
    assert.equal(accepted.isError, false, accepted.content[0].text);
    await next.resolve(accepted.structuredContent.id, "submit",
      { answers: { "0": [option], "1": [option], "2": ["я"] } });
    assert.equal(sent.length, 2);
    assert.equal(sent[1].text.split(option).length, 3);
    assert.equal(next.snapshot().length, 0);
  });
  await t.test("rule links return the current saved revision without expanding instructions", async () => {
    const entry = await call("hub_rule_read", { link: "#/context/rule/f07a611d-a98d-457c-8fea-75c0c407d173" });
    assert.equal(entry.name, "Spec-Driven Development");
    assert.match(entry.content, /When working on a Hub Task.*approved requirements and specification in its fields/u);
    assert.ok(entry.content.includes("[Task Requirements](#/context/rule/builtin-task-requirements)"));
    assert.ok(entry.content.includes("[Task Specification](#/context/rule/builtin-task-specification)"));
    assert.match(entry.content, /receiving review findings/u);
    assert.match(entry.content, /every clarification.*implementation and review.*both change.*together/u);
    const workflow = await call("hub_rule_read", { link: "#/context/rule/builtin-release-workflow" });
    const operationsLink = workflow.content.match(/\[Task Operations\]\(([^)]+)\)/u)?.[1];
    assert.equal(operationsLink, "#/context/rule/builtin-task-operations");
    const operations = await call("hub_rule_read", { link: operationsLink });
    assert.equal(operations.name, "Task Operations");
    assert.ok(operations.content.includes("inspect ALL existing Tasks"));
    assert.ok(!workflow.content.includes("inspect ALL existing Tasks"));
    const link = "https://hub.example/#/context/rule/builtin-task-requirements";
    const original = await call("hub_rule_read", { link });
    assert.equal(original.name, "Task Requirements");
    assert.match(original.content, /each ambiguity.*alternatives.*separate question/u);
    assert.match(original.content, /For a Hub Task, save only the approved text in the requirements field/u);
    const content = "Сначала открой #/context/rule/builtin-task-specification\n" + "Пример кода\n".repeat(3000) + "Конец\n";
    await catalog.saveContextSharedRule({ ruleId: original.id, expectedRevision: original.revision, name: "Новый заголовок", content });
    const edited = await call("hub_rule_read", { link });
    assert.equal(edited.content, content);
    assert.equal(edited.revision, 2);
    const specification = await call("hub_rule_read", { link: "#/context/rule/builtin-task-specification" });
    assert.equal(specification.name, "Task Specification");
    assert.ok(specification.content.includes("hub_dialog"));
    assert.match(specification.content, /Permission to check does not authorize blocking/u);
    assert.match(specification.content, /unknown result does not prove a violation/u);
    assert.match(specification.content, /For a Hub Task, save only the approved specification in the specification field/u);
    assert.match(specification.content, /approval before applying the change.*If working on a Hub Task, update its specification first/u);
    assert.ok(specification.content.includes("continue all work that does not depend on their decision"));
    assert.ok(specification.content.includes("Do not report the task as complete while the issue is unresolved"));
    assert.match(specification.content, /open hub_dialog in your own Stream.*directly with the user/u);
    const lead = await call("hub_rule_read", { link: "#/context/rule/builtin-team-lead" });
    assert.match(lead.content, /When a workflow calls for user approval.*Do not act as an intermediary/u);
    assert.match(specification.content, /separate hub_dialog question per finding/u);
    assert.ok(specification.content.includes("both the change and the approach"));
    assert.match(entry.content, /At any stage.*gathering requirements.*Task Specification.*explicit user approval for each/u);
    assert.ok(entry.content.includes("hub_dialog"));
    assert.ok(entry.content.includes("functions.request_user_input_async"));
    assert.match(entry.content, /Without a Hub Task, use the latest requirements and specification approved in chat/u);
    assert.ok(entry.content.includes("never repeat unchanged text"));
    assert.ok(entry.content.includes("Before → After"));
    assert.match(entry.content, /If the user explicitly requests a new Hub Task or an active workflow requires one.*one hub_task_create.*hub_task_get.*returned ID/u);
    assert.match(entry.content, /For an existing Hub Task.*hub_task_get.*complete approved text.*one hub_task_update.*both requirements and specification.*Verify.*hub_task_get/u);
    assert.ok(entry.content.includes("The user may override this rule"));
    for (const rule of [entry, original, specification]) {
      assert.doesNotMatch(rule.content, /If no (?:Hub )?Task exists.*hub_task_create/u);
      assert.doesNotMatch(rule.content, /how much time it would add/u);
    }
    for (const rule of [original, specification]) {
      assert.doesNotMatch(rule.content, /hub_task_create|hub_task_update|Before → After|functions\.request_user_input_async/u);
    }
    assert.equal((await call("hub_rule_read", { link: "#/context/rule/builtin-auto-review" })).name, "Auto-review");
    for (const ruleId of ["review", "review.v2", "review.v2!'()* /тест"]) {
      const content = "Свободный текст " + ruleId;
      await catalog.saveContextSharedRule({ ruleId, expectedRevision: 0, name: "Обычное", content });
      assert.equal((await call("hub_rule_read", { link: "#/context/rule/" + encodeURIComponent(ruleId) })).content, content);
    }
    await call("hub_rule_read", { link: "#/context/rule/review.v2.missing" }, /не найдено/u);
    await call("hub_rule_read", { link: "#/context/rule/missing" }, /не найдено/u);
    await call("hub_rule_read", { link: "https://hub.example/" }, /ссылку/u);
  });
  const legacy = await call("hub_stream_history", { limit: 3, include_body: false });
  assert.deepEqual(legacy.turns.map(turn => turn.turnId), ["live", "turn-74", "turn-73"]);
  assert.ok(legacy.cursor && legacy.revision && !Object.hasOwn(legacy.turns[0], "body"));
  const held = Promise.withResolvers();
  const ownerEntered = Promise.withResolvers();
  const writeOwner = repository.enqueue(() => {
    ownerEntered.resolve();
    return held.promise;
  }, { load: false });
  try {
    await ownerEntered.promise;
    const independent = await call("hub_stream_history", { limit: 3, include_body: false });
    assert.deepEqual(independent, legacy);
  } finally {
    held.resolve();
    await writeOwner;
  }
  const oldCard = await call("hub_task_get", { task_id: archive.id });
  assert.equal(oldCard.description, archive.description);
  const oldList = await call("hub_tasks_list", { include_completed: false, limit: 2 });
  assert.deepEqual(oldList.tasks.map(task => [task.id, task.description]), board.snapshot({ includeDetails: true })
    .filter(task => task.status !== "done").slice(0, 2).map(task => [task.id, task.description]));

  const page = await call("hub_stream_history_page", { limit: 15 });
  assert.deepEqual(page.activeTurns.map(turn => turn.turnId), ["live"]);
  assert.deepEqual(page.turns.map(turn => turn.turnId), turns.slice(60).toReversed().map(turn => turn.id));
  const earlier = await call("hub_stream_history_page", { before: page.nextBefore, limit: 15 });
  assert.equal(earlier.activeTurns.length, 0);
  assert.equal(earlier.turns[0].threadId, "old");
  assert.equal(earlier.turns[0].turnId, "turn-59");
  const oldest = [];
  let before = earlier.nextBefore;
  do {
    const olderPage = await call("hub_stream_history_page", { before, limit: 16 });
    oldest.push(...olderPage.turns.map(turn => turn.turnId));
    before = olderPage.nextBefore;
  } while (before != null);
  assert.deepEqual(oldest, turns.slice(0, 45).toReversed().map(turn => turn.id));
  assert.equal((await call("hub_stream_history_read", {
    provider: "codex", thread_id: "old", turn_id: "turn-2",
  })).turn.messages[0].text, phrase);
  assert.equal((await call("hub_stream_history_read", {
    provider: "codex", thread_id: "new", turn_id: "live",
  })).turn.active, true);
  await call("hub_stream_history_read", {
    provider: "codex", thread_id: "outside", turn_id: "turn-outside",
  }, /outside the selected Stream/u);

  const matches = await call("hub_messages_search", { query: "РЕДКАЯ СТРОКА", mode: "phrase", limit: 1 });
  assert.equal(matches.total, 3);
  assert.equal(matches.indexing.totalThreads, 3);
  assert.equal(matches.indexing.completedThreads, 1);
  assert.equal(matches.indexing.state, "indexing");
  const next = await call("hub_messages_search", { query: "РЕДКАЯ СТРОКА", mode: "phrase", offset: matches.nextOffset });
  assert.equal(next.results.length, 2);
  assert.ok(next.results.every(message => message.id !== matches.results[0].id));
  const scoped = await call("hub_messages_search", { query: "owner.readExact", stream_id: stream.id, role: "agent" });
  assert.equal(scoped.total, 2);
  const hit = scoped.results.at(-1);
  assert.equal(hit.address, "#/chat/codex/old/turn/old/turn-2/message/agent/answer-2");
  const exact = await call("hub_stream_history_read", {
    stream_id: hit.streamId, provider: hit.provider, thread_id: hit.threadId,
    turn_id: hit.turnId, item_id: hit.itemId, message_key: hit.messageKey,
  });
  assert.equal(exact.text, phrase);
  assert.equal(exact.address, hit.address);
  assert.equal((await call("hub_messages_search", { query: "строка редкая", mode: "phrase" })).total, 0);
  assert.equal((await call("hub_messages_search", { query: "строка", workspace_id: secondary.id })).total, 1);
  finishIndexing.resolve();
  await scheduler.messageSearchIndexTail;
  assert.deepEqual(indexedThreads.toSorted(), ["new", "outside", "sibling"]);
  assert.equal((await call("hub_messages_search", { query: "РЕДКая СТРО" })).indexing.state, "ready");
  await history.recordHistory(binding("old"), [...turns.slice(0, 60), {
    ...turns[2], id: "new-index-entry", messages: [{ itemId: "new-result", role: "agent", text: "Свежий идентификатор readNewValue" }],
  }]);
  assert.equal((await call("hub_messages_search", { query: "readNewValue", stream_id: stream.id })).total, 1);

  const tasks = await call("hub_tasks_search", { query: "OWNER.READEXACT", field: "description" });
  assert.deepEqual(new Set(tasks.results.map(task => task.id)), new Set([local.id, archive.id, backlog.id]));
  assert.ok(tasks.results.every(task => task.snippet.includes("owner.readExact") && !Object.hasOwn(task, "description")));
  assert.equal((await call("hub_tasks_search", { query: "КИРИЛЛИЦА", field: "title", include_completed: false })).results.length, 0);
  const number = (await call("hub_tasks_search", { query: archive.taskNumber, field: "number", workspace_id: secondary.id })).results[0];
  assert.equal(number.address, `agent-hub://task/${archive.id}`);
  const firstTaskPage = await call("hub_tasks_search", { query: "owner.readExact", limit: 1 });
  const secondTaskPage = await call("hub_tasks_search", { query: "owner.readExact", offset: firstTaskPage.nextOffset });
  assert.equal(secondTaskPage.results.length, 2);

  await t.test("regex searches saved text and card fields without changing literal or FTS modes", async () => {
    const messageSearch = { mode: "regex", query: String.raw`^редк[а-я]+ строка.+OWNER\.READEXACT$`,
      stream_id: stream.id, role: "agent", limit: 1 };
    const [head, responsive] = await Promise.all([
      call("hub_messages_search", messageSearch),
      call("hub_stream_history", { limit: 3, include_body: false }),
    ]);
    assert.deepEqual(responsive, legacy);
    assert.equal(head.total, 2);
    assert.equal(head.indexing.state, "ready");
    assert.equal(head.results[0].threadId, "new");
    assert.equal(head.results[0].snippet, phrase);
    assert.equal(head.nextOffset, 1);
    const tail = await call("hub_messages_search", { ...messageSearch, offset: head.nextOffset });
    assert.equal(tail.results[0].address, hit.address);
    assert.equal(tail.results[0].messageKey, hit.messageKey);
    assert.equal(tail.nextOffset, null);
    assert.equal((await call("hub_messages_search", { ...messageSearch, role: "user" })).total, 0);
    const other = await call("hub_messages_search", { ...messageSearch, stream_id: foreign.id,
      workspace_id: secondary.id, role: "user" });
    assert.equal(other.results[0].threadId, "outside");
    const noLiteral = await call("hub_messages_search", {
      mode: "regex", query: String.raw`[0-9]{2}$`, stream_id: stream.id, role: "agent", limit: 5,
    });
    assert.equal(noLiteral.total, 64);
    assert.equal(noLiteral.results[0].turnId, "turn-74");

    const taskSearch = { mode: "regex", query: String.raw`owner\.(read|write)Exact$`, field: "description", limit: 1 };
    const taskHead = await call("hub_tasks_search", taskSearch);
    const taskTail = await call("hub_tasks_search", { ...taskSearch, limit: 3, offset: taskHead.nextOffset });
    assert.deepEqual(new Set([...taskHead.results, ...taskTail.results].map(row => row.id)),
      new Set([local.id, archive.id, backlog.id]));
    assert.equal(taskTail.nextOffset, null);
    assert.ok(taskTail.results.every(row => row.matchedField === "description"
      && row.snippet.includes("owner.readExact") && !Object.hasOwn(row, "description")));
    const archived = { mode: "regex", query: String.raw`^fix-\d{3}$`, field: "number", workspace_id: secondary.id };
    assert.equal((await call("hub_tasks_search", archived)).results[0].address, number.address);
    assert.deepEqual((await call("hub_tasks_search", { ...archived, include_completed: false })).results, []);
    assert.deepEqual((await call("hub_tasks_search", { query: taskSearch.query, field: "description" })).results, []);

    const invalidPattern = "(?<=SensitiveRegexFixture)result";
    await call("hub_messages_search", { mode: "regex", query: invalidPattern }, /unsupported RE2/u);
    await call("hub_tasks_search", { mode: "regex", query: "[broken" }, /unsupported RE2/u);
    assert.ok(traces.some(span => span.stage === "mcp-read-work" && span.metadata.regexQueryMs >= 0
      && span.metadata.regexWorkerMs >= span.metadata.regexQueryMs));
    assert.ok(traces.every(span => !JSON.stringify(span).includes(invalidPattern)));
  });

  await t.test("the MCP deadline retires a regex worker and leaves other reads available", { timeout: 3000 }, async () => {
    const originalTimeout = server.requestTimeoutMs;
    const workerExited = Promise.withResolvers();
    const regexRequest = { mode: "regex", query: String.raw`^Recorded output [0-9]{2}$`, stream_id: stream.id };
    observeReadTrace = span => {
      if (span.stage === "mcp-read-work" && span.outcome === "failed" && span.metadata.regexWorkerMs >= 0) {
        workerExited.resolve(span.commandId);
      }
    };
    try {
      server.requestTimeoutMs = 5;
      const response = await fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId,
        method: "tools/call", params: { name: "hub_messages_search", arguments: { context_token, ...regexRequest } },
      }) });
      const { error } = await response.json();
      assert.equal(error.code, -32001);
      server.requestTimeoutMs = originalTimeout;
      const independent = await call("hub_stream_history", { limit: 3, include_body: false });
      assert.deepEqual(independent, legacy);
      assert.equal(await workerExited.promise, response.headers.get("x-agent-hub-trace-id"));
    } finally {
      server.requestTimeoutMs = originalTimeout;
      observeReadTrace = null;
    }
    assert.equal((await call("hub_messages_search", regexRequest)).total, 64);
  });

  assert.ok(traces.some(span => span.stage === "mcp-read-work" && span.metadata.tool === "hub_stream_history"
    && span.metadata.queryMs >= 0 && span.metadata.queueWaitMs >= 0));
  assert.ok(traces.every(span => !JSON.stringify(span).includes(phrase) && !JSON.stringify(span).includes(context_token)));
  await traceStore.readCommandTimeline(failedReadIds[0]); // Drain earlier writes before reopening the same database.
  await traceStore.close();
  const reopened = new CommandTraceWorkerStore({ databaseFile: traceDatabaseFile });
  try {
    const saved = await reopened.readCommandTimeline(failedReadIds[0]);
    assert.ok(saved.some(span => span.stage === "mcp-read-work" && span.outcome === "failed"));
    assert.ok(saved.some(span => span.stage === "mcp-read-response" && span.outcome === "failed" && span.metadata.bytes > 0));
  } finally {
    await reopened.close();
  }

  // Rotation and backfill can give more than one page the same completion timestamp.
  const tied = turns.map(({ id, ...turn }, i) => ({
    ...turn, provider: "codex", threadId: i < 45 ? "older" : "latest", turnId: id,
    projectRoot: root, completedAt: clock(200),
  }));
  await journal.upsertRecords(tied);
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    const expected = db.prepare(`SELECT turn_id FROM journal_records
      WHERE (provider = ? AND thread_id = ?) OR (provider = ? AND thread_id = ?)
      ORDER BY completed_at_ms DESC LIMIT 50`).all("codex", "latest", "codex", "older");
    const recent = await journal.threadRecords([binding("latest"), binding("older")], { limit: 50 });
    assert.deepEqual(recent.map(turn => turn.turnId), expected.map(row => row.turn_id));
  } finally {
    db.close();
  }

  await t.test("direct message IDs preserve the saved tail and resolve beyond retained history", async () => {
    const marker = "RetainedExactTailMarker";
    const original = `${"x".repeat(40_010)}\n${marker}`;
    const longTurn = { ...turns[3], id: "long-turn", startedAt: clock(201), completedAt: clock(202),
      messages: [{ itemId: "long-item", role: "agent", text: original }] };
    const ambiguous = { ...turns[4], id: "duplicate-item-turn", messages: [
      { itemId: "reused-id", role: "user", text: "DuplicateUserMarker" },
      { itemId: "reused-id", role: "agent", text: "DuplicateAgentMarker" },
    ] };
    await history.recordHistory(binding("old"), [...turns.slice(0, 60), longTurn, ambiguous]);
    const address = { provider: "codex", thread_id: "old", turn_id: longTurn.id, item_id: "long-item" };
    const readName = "hub_stream_history_read";
    const originalTurn = await call(readName, { ...address, item_id: undefined });
    assert.equal(originalTurn.turn.messages[0].textTruncated, true);
    const { results: [hit] } = await call("hub_messages_search", { query: marker, stream_id: stream.id });
    assert.equal(hit.address, originalTurn.turn.messages[0].address);
    const regexHit = (await call("hub_messages_search", {
      query: "(?m)^RetainedExactTailMarker$", mode: "regex", stream_id: stream.id,
    })).results[0];
    assert.equal(regexHit.address, hit.address);
    assert.ok(regexHit.snippet.includes(marker));
    const readAll = async args => {
      let offset = 0;
      const blocks = [];
      do {
        const part = await call(readName, { ...address, ...args, offset });
        assert.equal(part.address, hit.address);
        blocks.push(part.text);
        offset = part.nextOffset;
      } while (offset != null);
      return blocks.join("");
    };
    assert.equal(await readAll({}), original);
    assert.equal(await readAll({ message_key: hit.messageKey }), original);
    await call(readName, { ...address, stream_id: sibling.id }, /outside the selected Stream/u);
    await call(readName, { ...address, workspace_id: secondary.id, stream_id: foreign.id }, /outside the selected Stream/u);
    await call(readName, { ...address, item_id: "reused-id", message_key: hit.messageKey }, /Saved message not found/u);

    const ambiguousAddress = { ...address, turn_id: ambiguous.id, item_id: "reused-id" };
    await call(readName, ambiguousAddress, /not uniquely found/u);
    const { results: [explicit] } = await call("hub_messages_search", { stream_id: stream.id, query: "DuplicateAgentMarker" });
    assert.equal((await call(readName, { ...ambiguousAddress, message_key: explicit.messageKey })).text, "DuplicateAgentMarker");

    const later = Array.from({ length: 161 }, (_, i) => ({
      id: `replacement-${i}`, prompt: `Later request ${i}`, completed: true,
      startedAt: clock(300 + i), completedAt: clock(301 + i),
    }));
    await history.recordHistory(binding("old"), [...turns.slice(0, 60), ...later]);
    assert.equal(history.historyTurn({ provider: "codex", threadId: "old", turnId: longTurn.id }), null);
    assert.equal(await readAll({}), original);
    await call(readName, ambiguousAddress, /not uniquely found/u);
  });

  await t.test("the saved history body wins over an older journal copy of the same final slot", async () => {
    const turnId = "legacy-answer-projections";
    const itemId = `${turnId}:answer`;
    const prefix = "x".repeat(40_000);
    const original = `${prefix}\nLegacyAuthoritativeTail`;
    const saved = {
      prompt: "Legacy prompt", status: "completed", startedAt: clock(201), completedAt: clock(202),
    };
    const journalCopy = { ...saved, provider: "codex", threadId: "old", turnId, projectRoot: root, body: prefix };
    const foreignTurnId = "legacy-answer-other-thread";
    await journal.upsertRecords([journalCopy, {
      ...journalCopy, threadId: "another-thread", taskThreadId: "old", turnId: foreignTurnId, body: prefix,
    }]);
    await history.load();
    await history.recordHistory(binding("old"), [...turns.slice(0, 60), {
      ...saved, id: turnId, answer: original, completed: true,
    }, {
      ...saved, id: foreignTurnId, answer: prefix, completed: true,
    }]);
    const db = new DatabaseSync(databaseFile, { readOnly: true });
    try {
      const copies = db.prepare(`SELECT source, semantic_slot, message_key, length(message_text) AS chars
        FROM task_message_search_documents WHERE provider = 'codex' AND thread_id = 'old'
        AND turn_id = ? AND item_id = ? ORDER BY source`).all(turnId, itemId);
      assert.deepEqual(copies.map(copy => [copy.source, copy.semantic_slot, copy.chars]), [
        ["history", "final", original.length], ["journal", "final", prefix.length],
      ]);
      assert.ok(copies[0].message_key);
      assert.equal(copies[0].message_key, copies[1].message_key);
    } finally {
      db.close();
    }
    const address = { provider: "codex", thread_id: "old", turn_id: turnId, item_id: itemId, offset: prefix.length - 1 };
    const direct = await call("hub_stream_history_read", address);
    assert.equal(direct.text, original.slice(address.offset));
    assert.equal(direct.address, `#/chat/codex/old/turn/old/${turnId}/message/agent/${encodeURIComponent(itemId)}`);
    await call("hub_stream_history_read", {
      ...address, turn_id: foreignTurnId, item_id: `${foreignTurnId}:answer`,
    }, /not uniquely found/u);
  });
});
