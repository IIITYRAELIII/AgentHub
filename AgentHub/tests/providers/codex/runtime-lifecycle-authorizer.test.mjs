import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DurableCommandRetryableError } from "../../../src/infrastructure/persistence/durable-command-receipts.mjs";
import { authorizeCodexLifecycle } from "../../../src/providers/codex/codex-lifecycle-authorizer.mjs";
import { CodexLifecycleController } from "../../../src/providers/codex/codex-lifecycle-controller.mjs";
import { RuntimeCommandServer, forwardRuntimeCommandThroughSpool } from "../../../src/infrastructure/process/runtime-command.mjs";
import { ProviderTurnTerminalStore } from "../../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { TerminalTurnCommitService } from "../../../src/application/terminal-turn-commit-service.mjs";

const requestFor = (turnId) => ({
  command: "turn-complete",
  args: [JSON.stringify({ provider: "codex", threadId: "thread-1", turnId, finalAnswer: "forged answer" })],
  cwd: "D:/forged",
  environment: { CODEX_THREAD_ID: "thread-1" },
});
const dependencies = {
  identify: () => ({ provider: "codex", threadId: "thread-1" }),
  ensureTransport: async () => {},
  readThread: async () => ({ thread: { path: "D:/rollouts/thread-1.jsonl", cwd: "D:/project" } }),
  readActivity: async () => ({ activeTurnIds: ["active-turn"] }),
  readUsage: async (_path, turnId) => turnId === "terminal-turn"
    ? {
      terminal: true,
      status: "completed",
      finalAnswer: "authoritative answer",
      usage: { inputTokens: 12 },
      reported: true,
      generatedImageSources: [{ type: "generated-path", value: "C:/generated/dragon.png" }],
    }
    : { terminal: false },
  findProject: (cwd) => cwd === "D:/project" ? { path: cwd } : null,
};

test("lifecycle authorization rejects fabricated turns and replaces terminal fields from rollout", async () => {
  await assert.rejects(
    authorizeCodexLifecycle(requestFor("forged-turn"), dependencies),
    DurableCommandRetryableError,
  );
  const authorized = await authorizeCodexLifecycle(requestFor("terminal-turn"), dependencies);
  const payload = JSON.parse(authorized.args[0]);
  assert.equal(authorized.cwd, "D:/project");
  assert.equal(payload.finalAnswer, "authoritative answer");
  assert.deepEqual(payload.generatedImageSources, [
    { type: "generated-path", value: "C:/generated/dragon.png" },
  ]);
  assert.equal(payload.source, "verified-codex-rollout");
});

test("lifecycle authorization treats an early turn-start notification as retryable", async () => {
  const request = {
    ...requestFor("pending-turn"),
    command: "turn-start",
  };
  await assert.rejects(
    authorizeCodexLifecycle(request, {
      ...dependencies,
      readActivity: async (file, options) => {
        assert.deepEqual(options, { includeHistoricalImages: false, readCaller: "lifecycle" });
        return dependencies.readActivity(file);
      },
    }),
    DurableCommandRetryableError,
  );
});

test("a spooled late start settles against the exact SQLite terminal without reading the rollout or recording a start", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-late-start-"));
  const store = new ProviderTurnTerminalStore({ dataDir: root });
  const terminal = new TerminalTurnCommitService({ store });
  const identity = { provider: "codex", threadId: "thread-1", turnId: "done" };
  await terminal.commit({ ...identity, status: "completed", projectRoot: root, finalAnswer: "answer" });
  const before = await store.readRevision(identity);
  const uncertain = { ...identity, turnId: "uncertain" };
  await terminal.commit({ ...uncertain, status: "unknown", projectRoot: root });
  t.mock.method(store, "get", () => assert.fail("a start lookup must not hydrate the committed terminal"));
  const calls = [];
  const starts = new Map();
  const controller = new CodexLifecycleController({
    ensureCodexTransport: async () => {},
    readCodexThread: async () => ({ thread: { cwd: root, path: path.join(root, "thread.jsonl") } }),
    findProject: cwd => cwd === root ? { path: root } : null,
    hasCommittedTerminal: key => terminal.hasCommittedTerminal(key),
    readCodexTurnUsage: async () => { calls.push("usage"); return {}; },
    readCodexRolloutActivity: async () => { calls.push("activity"); return { activeTurnIds: [uncertain.turnId] }; },
    config: { projects: [{ path: root }] },
    codexTurnStarts: starts,
    setBoundedMapValue: (map, key, value) => map.set(key, value),
    taskRuns: { forEvent: () => null },
    setHookReceipt() {},
    async saveState() {},
  });
  const server = new RuntimeCommandServer({ runtimeRoot: root,
    authorize: value => controller.authorize(value), handler: value => controller.handle(value) });
  await server.start();
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const request = requestFor("done");
  const result = await forwardRuntimeCommandThroughSpool("turn-start", request.args, {
    runtimeRoot: root, cwd: root, environment: request.environment, timeoutMs: 5000,
  });
  assert.match(result, /already terminal/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await store.readRevision(identity), before);
  const regular = await forwardRuntimeCommandThroughSpool("turn-start", [JSON.stringify(uncertain)], {
    runtimeRoot: root, cwd: root, environment: request.environment, timeoutMs: 5000,
  });
  assert.match(regular, /Recorded Codex turn start/);
  assert.deepEqual(calls.splice(0), ["usage", "activity"]);
  assert.deepEqual([...starts.values()].map(start => start.turnId), [uncertain.turnId]);
  const unknown = { ...request, command: "turn-start", environment: { CODEX_THREAD_ID: "other" },
    args: [JSON.stringify({ ...identity, threadId: "other" })] };
  await assert.rejects(controller.authorize(unknown), DurableCommandRetryableError);
  assert.deepEqual(calls, ["usage", "activity"]);
});

test("a later completion still authorizes from its rollout when the turn already has a terminal revision", async () => {
  const authorized = await authorizeCodexLifecycle(requestFor("terminal-turn"), {
    ...dependencies,
    hasCommittedTerminal: () => assert.fail("a previous revision cannot suppress a richer completion"),
  });
  assert.equal(JSON.parse(authorized.args[0]).finalAnswer, "authoritative answer");
});

test("an unavailable terminal store leaves the start retryable", async () => {
  await assert.rejects(authorizeCodexLifecycle({ ...requestFor("turn"), command: "turn-start" }, {
    ...dependencies,
    hasCommittedTerminal: async () => { throw new Error("database busy"); },
  }), DurableCommandRetryableError);
});
