import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DASHBOT_STREAM_META_KEY, DASHBOT_THREAD_SOURCE } from "../../../src/domain/task-board-task.mjs";
import { WorkspaceCatalogStore } from "../../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import {
  CodexSparkTaskClassifier,
  ensureDashBotStream,
  parseTaskClassifierResult,
  parseTaskClassifierThreadId,
  taskClassifierPrompt,
} from "../../../src/providers/codex/codex-spark-task-classifier.mjs";

test("Spark Task classifier validates structured output", () => {
  assert.deepEqual(parseTaskClassifierResult(JSON.stringify({
    title: "Посмотреть «Дюну»",
    description: "",
    correctedText: "Посмотреть «Дюну»",
    category: "note",
    workspaceId: null,
    confidence: 0.91,
    reason: "Фильм",
  })), {
    title: "Посмотреть «Дюну»",
    description: "",
    correctedText: "Посмотреть «Дюну»",
    category: "note",
    workspaceId: null,
    confidence: 0.91,
    reason: "Фильм",
  });
  assert.throws(() => parseTaskClassifierResult('{"confidence":2}'));
});

test("Spark Task prompt contains only the supplied Workspace catalog", () => {
  const prompt = taskClassifierPrompt({
    text: "починить хаб",
    workspaces: [{ id: "hub", name: "Agent Hub" }],
  });
  assert.match(prompt, /"id":"hub"/u);
  assert.match(prompt, /починить хаб/u);
  assert.doesNotMatch(prompt, /Ниже пакет сообщений/u);
  const bundlePrompt = taskClassifierPrompt({
    text: "--- Сообщение 1 · Переслано · Клиент ---\nПочинить хаб",
    workspaces: [],
    inputKind: "telegram-forward-bundle",
  });
  assert.match(bundlePrompt, /Ниже пакет сообщений, собранный пользователем в Telegram/u);
});

test("Luna Task classifier migrates only DashBot and resumes its existing Thread", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-dashbot-"));
  const catalog = new WorkspaceCatalogStore({ databaseFile: path.join(directory, "journal.sqlite") });
  await catalog.load();
  t.after(async () => {
    catalog.close();
    await rm(directory, { recursive: true, force: true });
  });
  const other = catalog.ensureExperiments();
  const voice = catalog.createStream({ workspaceId: other.id, name: "DashBot-Terra",
    settings: { provider: "codex", model: "gpt-5.6-terra" } });
  const former = catalog.createStream({ workspaceId: other.id, name: "DashBot",
    settings: { provider: "codex", model: "gpt-5.3-codex-spark", project: "D:/Workspace" } });
  catalog.setMeta(DASHBOT_STREAM_META_KEY, former.id);
  await catalog.rebindThread({ provider: "codex", threadId: "thread-dashbot" }, {
    streamId: former.id, projectRoot: "D:/Workspace", source: "created",
  });
  const stream = ensureDashBotStream(catalog, {
    projectRoot: "D:/Workspace",
  });
  assert.equal(stream.id, former.id);
  assert.equal(stream.settings.model, "gpt-6-luna");
  assert.equal(stream.settings.project, "D:/Workspace");
  assert.deepEqual(catalog.stream(voice.id).settings, voice.settings);
  const calls = [];
  const traces = [];
  const pending = Promise.withResolvers();
  const transferred = Promise.withResolvers();
  const classifier = new CodexSparkTaskClassifier({
    model: stream.settings.model,
    projectRoot: "D:/Workspace",
    workspaceCatalog: catalog,
    streamId: stream.id,
    commandTrace: span => traces.push(span),
    resolveExecutable: async () => "codex",
    runProcess: async (_command, args) => {
      calls.push(args);
      if (calls.length === 3) {
        pending.resolve();
        await transferred.promise;
      }
      const outputFile = args[args.indexOf("--output-last-message") + 1];
      await writeFile(outputFile, JSON.stringify({
        title: "Посмотреть «Дюну»",
        description: "",
        correctedText: "Посмотреть «Дюну»",
        category: "note",
        workspaceId: null,
        confidence: 0.91,
        reason: "Фильм",
      }), "utf8");
      return {
        code: 0,
        stdout: `${JSON.stringify({ type: "thread.started", thread_id: "thread-dashbot" })}\n`,
        stderr: "",
      };
    },
  });

  await classifier.classify({ text: "дюна", workspaces: [], commandId: "original-bundle-id" });
  await classifier.classify({ text: "дюна 2", workspaces: [], commandId: "second-bundle-id" });

  assert.equal(calls[0].includes("--ephemeral"), false);
  assert.equal(calls[0].includes("--json"), true);
  for (const args of calls) {
    assert.deepEqual(args.slice(0, 3), ["exec", "resume", "--ignore-user-config"]);
    assert.equal(args[args.indexOf("--model") + 1], "gpt-6-luna");
    assert.deepEqual(args.slice(-2), ["thread-dashbot", "-"]);
    assert.equal(args.includes('sandbox_mode="read-only"'), true);
  }
  assert.deepEqual(traces.map(span => [span.commandId, span.outcome, span.metadata.resumed]), [
    ["original-bundle-id", "succeeded", true], ["second-bundle-id", "succeeded", true],
  ]);
  const resolved = catalog.resolveThread({ provider: "codex", threadId: "thread-dashbot" });
  assert.equal(resolved.workspaceName, "Other");
  assert.equal(resolved.streamName, "DashBot");
  const streams = catalog.hierarchy().find((workspace) => workspace.name === "Other").streams;
  assert.deepEqual(streams.map((item) => item.id).sort(), [voice.id, former.id].sort());
  assert.equal(streams.find(item => item.id === former.id).threads[0].threadId, "thread-dashbot");

  const receiver = catalog.createStream({ workspaceId: other.id, name: "Separate" });
  const running = classifier.classify({ text: "дюна 3", workspaces: [], commandId: "third-bundle-id" });
  await pending.promise;
  const identity = { provider: "codex", threadId: "thread-dashbot" };
  catalog.rebindThread(identity, { streamId: receiver.id });
  transferred.resolve();
  await assert.rejects(running, /Thread binding changed/u);
  assert.equal(catalog.resolveThread(identity).streamId, receiver.id);
  assert.equal(catalog.backgroundVisibility().thread(identity), true);
  assert.deepEqual(catalog.assignCatalogEntries([identity]), []);
  assert.equal(traces.at(-1).outcome, "failed");
});

test("a fresh DashBot appears in Other only through its durable Stream and stays quiet after SQLite reopen", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-dashbot-role-"));
  const databaseFile = path.join(directory, "journal.sqlite");
  let catalog = new WorkspaceCatalogStore({ databaseFile });
  await catalog.load();
  t.after(async () => {
    catalog.close();
    await rm(directory, { recursive: true, force: true });
  });
  const other = catalog.ensureExperiments();
  const userStream = catalog.createStream({ workspaceId: other.id, name: "DashBot" });
  const service = ensureDashBotStream(catalog, { projectRoot: directory });
  assert.notEqual(service.id, userStream.id);
  const identity = { provider: "codex", threadId: "new-dashbot" };
  const classifier = new CodexSparkTaskClassifier({
    model: service.settings.model, projectRoot: directory, workspaceCatalog: catalog, streamId: service.id,
    resolveExecutable: async () => "codex",
    runProcess: async (_executable, args) => {
      assert.equal(args[args.indexOf("--model") + 1], "gpt-6-luna");
      assert.equal(args[args.indexOf("--thread-source") + 1], DASHBOT_THREAD_SOURCE);
      assert.equal(catalog.resolveThread(identity), null);
      assert.deepEqual(catalog.assignCatalogEntries([{ ...identity, threadSource: DASHBOT_THREAD_SOURCE }]), []);
      await writeFile(args[args.indexOf("--output-last-message") + 1], JSON.stringify({
        title: "Synthetic", description: "", correctedText: "Synthetic", category: "note",
        workspaceId: null, confidence: 1, reason: "Synthetic",
      }), "utf8");
      return { code: 0, stdout: JSON.stringify({ type: "thread.started", thread_id: identity.threadId }) };
    },
  });
  assert.equal((await classifier.classify({ text: "Synthetic", workspaces: [] })).title, "Synthetic");
  catalog.close();
  catalog = new WorkspaceCatalogStore({ databaseFile });
  await catalog.load();
  assert.equal(ensureDashBotStream(catalog, { projectRoot: directory }).id, service.id);
  assert.equal(catalog.resolveThread(identity).streamId, service.id);
  const [entry] = catalog.assignCatalogEntries([{ ...identity, running: true, updatedAtMs: Date.now() }]);
  assert.equal(entry.streamId, service.id);
  assert.equal(entry.running, false);
  assert.equal(entry.updatedAtMs, 0);
  const streams = catalog.hierarchy().find(workspace => workspace.id === other.id).streams;
  assert.deepEqual(streams.map(item => item.id).sort(), [userStream.id, service.id].sort());
  assert.equal(streams.find(item => item.id === service.id).threads[0].threadId, identity.threadId);
});

test("Spark Task classifier extracts the persisted Thread from Codex JSONL", () => {
  assert.equal(parseTaskClassifierThreadId([
    "diagnostic",
    JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
    JSON.stringify({ type: "turn.completed" }),
  ].join("\n")), "thread-1");
});
