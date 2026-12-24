import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { createServer as createTcpServer } from "node:net";
import { createServer } from "node:http";
import { copyFile, mkdir, mkdtemp, readFile, rename, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { callDesktopControl } from "../../desktop-control.mjs";
import { CHAT_ID, cleanupE2eTemporaryRoot, E2eChildProcessOwner, FakeTelegramApi, USER_ID, waitFor } from "../../e2e/telegram-harness.mjs";
import { attachmentDescriptor, createAttachmentStorageName, messageInputWithAttachments } from "../../src/domain/attachment-files.mjs";
import { taskRepositoryKey } from "../../src/domain/task-git-reference.mjs";
import { createManagedTaskRun } from "../../src/domain/task-runs.mjs";
import { providerConnectionView } from "../../src/domain/provider-turn-connection.mjs";
import { prependStreamHandoff } from "../../src/domain/stream-handoff.mjs";
import { responseAnnotationSourceMessageKey } from "../../src/domain/response-annotation-source.mjs";
import { AgentProviderRegistry } from "../../src/providers/agent-provider-registry.mjs";
import { ContextCompactionTracker } from "../../src/providers/codex/context-compaction-tracker.mjs";
import { OpenCodeServer, OPEN_CODE_MODEL } from "../../src/providers/opencode/opencode-server.mjs";
import { readOpenCodeHostIntegrations } from "../../src/providers/opencode/opencode-host-integrations.mjs";
import { HubMcpService } from "../../src/application/hub-mcp-service.mjs";
import { HubMcpServer } from "../../src/interfaces/mcp/hub-mcp-server.mjs";
import { createOpenCodeProvider } from "../../src/providers/opencode/opencode-provider.mjs";
import { localWebAccessUrl } from "../../src/infrastructure/network/loopback-web-access.mjs";
import { writeTextAtomic } from "../../src/infrastructure/persistence/state-store.mjs";
import { launchBrowser } from "../public/composer-production.fixture.mjs";
import { docxFixture, pdfFixture, zipFixture } from "../fixtures/document-fixtures.mjs";

const executable = process.env.AGENT_HUB_TEST_OPENCODE_EXECUTABLE;

function startResponse(res, id) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const response = { id: `resp_${id}`, object: "response", created_at: 1700000000, status: "in_progress",
    model: OPEN_CODE_MODEL, output: [], parallel_tool_calls: false };
  event("response.created", { response });
  const done = (item, earlier = []) => {
    event("response.output_item.done", { output_index: earlier.length, item });
    event("response.completed", { response: { ...response, status: "completed", output: [...earlier, item],
      usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } } });
    res.end();
  };
  return { event, done };
}

function completedTextPart(event, item, output_index, content_index, text) {
  const part = { type: "output_text", text, annotations: [] };
  const address = { item_id: item.id, output_index, content_index };
  event("response.content_part.added", { ...address, part: { ...part, text: "" } });
  event("response.output_text.delta", { ...address, delta: text });
  event("response.output_text.done", { ...address, text });
  event("response.content_part.done", { ...address, part });
  return part;
}

async function multipartTextResponse(res, id, texts, { phases = [], afterFirstPart } = {}) {
  const { event, done } = startResponse(res, id);
  const completed = [];
  for (const [output_index, text] of texts.entries()) {
    const item = { id: `msg_${id}_${output_index}`, type: "message", role: "assistant", status: "in_progress", content: [] };
    event("response.output_item.added", { output_index, item });
    const phase = phases[output_index];
    const result = { ...item, ...(phase ? { phase } : {}), status: "completed",
      content: [completedTextPart(event, item, output_index, 0, text)] };
    if (output_index < texts.length - 1) event("response.output_item.done", { output_index, item: result });
    completed.push(result);
    if (output_index === 0 && afterFirstPart) await afterFirstPart;
  }
  done(completed.at(-1), completed.slice(0, -1));
}

function toolResponse(res, id, name, args, preamble) {
  const { event, done } = startResponse(res, id);
  const earlier = [];
  if (preamble) {
    const message = { id: `msg_${id}`, type: "message", role: "assistant", status: "in_progress", content: [] };
    event("response.output_item.added", { output_index: 0, item: message });
    const item = { ...message, status: "completed", content: [completedTextPart(event, message, 0, 0, preamble)] };
    event("response.output_item.done", { output_index: 0, item });
    earlier.push(item);
  }
  const output_index = earlier.length;
  const item = { id: `fc_${id}`, type: "function_call", name, call_id: `call_${id}`, status: "in_progress", arguments: "" };
  event("response.output_item.added", { output_index, item });
  const serialized = JSON.stringify(args);
  event("response.function_call_arguments.delta", { item_id: item.id, output_index, delta: serialized });
  event("response.function_call_arguments.done", { item_id: item.id, output_index, arguments: serialized, name });
  done({ ...item, status: "completed", arguments: serialized }, earlier);
}

async function textResponse(res, id, text, afterFirstDelta) {
  const { event, done } = startResponse(res, id);
  const item = { id: `msg_${id}`, type: "message", role: "assistant", status: "in_progress", content: [] };
  event("response.output_item.added", { output_index: 0, item });
  event("response.content_part.added", { item_id: item.id, output_index: 0, content_index: 0,
    part: { type: "output_text", text: "", annotations: [] } });
  const words = text.split(" ");
  for (const [i, word] of words.entries()) {
    const delta = word + (i === words.length - 1 ? "" : " ");
    event("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta });
    if (i === 0 && afterFirstDelta) await afterFirstDelta;
    else await delay(100);
  }
  const part = { type: "output_text", text, annotations: [] };
  event("response.output_text.done", { item_id: item.id, output_index: 0, content_index: 0, text });
  event("response.content_part.done", { item_id: item.id, output_index: 0, content_index: 0, part });
  done({ ...item, status: "completed", content: [part] });
}

test("official OpenCode serves one Hub session, tools, streaming, cancellation and next turn", {
  skip: !executable || process.platform !== "win32", timeout: 90_000,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-opencode-"));
  const workingDirectory = path.join(root, "repo");
  await mkdir(workingDirectory);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: workingDirectory, windowsHide: true }).status, 0);
  const requests = [];
  const textAttachment = path.join(root, createAttachmentStorageName("заметка.md"));
  const attachmentText = "Проверка точного UTF-8 вложения в OpenCode.";
  const handoff = "Сохранённые решения предыдущего потока.";
  await writeFile(textAttachment, attachmentText, "utf8");
  const completions = new Map();
  const live = [];
  const held = Promise.withResolvers();
  const upstream = createServer((req, res) => {
    void (async () => {
      if (req.url === "/api.json" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          openai: { id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], npm: "@ai-sdk/openai", models: {
            [OPEN_CODE_MODEL]: {
              id: OPEN_CODE_MODEL, name: "Fixture model", release_date: "2026-01-01",
              reasoning: true, attachment: true, tool_call: true, temperature: true,
              cost: { input: 2, output: 10 }, limit: { context: 128_000, output: 8_192 },
            },
          } },
        }));
        return;
      }
      const input = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      assert.equal(req.url, "/v1/responses");
      assert.equal(input.model, OPEN_CODE_MODEL);
      assert.equal(input.stream, true);
      assert.equal(req.headers.authorization, "Bearer isolated-fixture");
      requests.push(input);
      const id = requests.length;
      if (id === 1) {
        const wireInput = JSON.stringify(input.input.findLast(item => item.role === "user") ?? input.input);
        assert.ok(wireInput.includes(handoff), "the separate handoff has been retained");
        assert.ok(wireInput.includes("first fixture prompt"));
        assert.equal(wireInput.split(attachmentText).length, 2);
        assert.equal(wireInput.includes(path.basename(textAttachment)), false);
        return toolResponse(res, id, "apply_patch", {
          patchText: "*** Begin Patch\n*** Add File: pilot.txt\n+verified\n*** End Patch",
        });
      }
      if (id === 2) return toolResponse(res, id, "bash", {
        command: "git status --short", description: "Verify the fixture edit", workdir: workingDirectory,
      });
      if (id === 3) {
        assert.match(JSON.stringify(input.input), /pilot\.txt/u);
        return textResponse(res, id, "fixture edit verified");
      }
      if (id === 4) {
        assert.ok(/first fixture prompt/u.test(JSON.stringify(input.input)) || input.previous_response_id,
          "repeat request contains preceding session context or its Responses reference");
        const wireInput = JSON.stringify(input.input.findLast(item => item.role === "user") ?? input.input);
        assert.equal(wireInput.split(attachmentText).length, 2, "the native model received the attached text once");
        assert.ok(wireInput.includes("read the previous turn"), "the request is present alongside the attachment");
        assert.equal(wireInput.includes(path.basename(textAttachment)), false, "no storage ID is sent to the model");
        assert.ok(wireInput.includes("заметка.md"), "the native part uses the public attachment name");
        return textResponse(res, id, "same session verified");
      }
      if (id === 5) {
        startResponse(res, id);
        held.resolve(res);
        return;
      }
      return textResponse(res, id, "next turn verified");
    })().catch(error => {
      t.diagnostic(error.message);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const server = new OpenCodeServer({
    config: { executable, workingDirectory, allowTools: true },
    profileDirectory: path.join(root, "profile"),
    credential: () => "isolated-fixture",
    baseURL: `http://127.0.0.1:${upstream.address().port}/v1`,
    modelsURL: `http://127.0.0.1:${upstream.address().port}`,
  });
  try {
    await server.vault.update("openai", "isolated-fixture");
    const adapter = createOpenCodeProvider({
      server, creationTarget: () => ({ projectRoot: workingDirectory, title: "OpenCode fixture" }),
      saveState: async () => {}, reindexRun() {},
      progress: run => live.push([run.turnId, run.responseText, run.activities?.length ?? 0]),
      complete: async (run, outcome) => completions.set(run.turnId, outcome),
      warn: message => t.diagnostic(message),
    });
    const providers = new AgentProviderRegistry([adapter]);
    const account = async (params = {}) => (await adapter.credentials(params)).providers.find(row => row.id === "openai");
    const initial = await account();
    assert.equal(initial.monthlyBudget, null);
    assert.equal(initial.monthlySpend.usd, null);
    assert.deepEqual((await account({ operation: "set-budget", provider: "openai", amount: "200" })).monthlyBudget,
      { source: "manual", cents: 20_000 });
    const previousTask = await providers.call("opencode", "createTask");
    const task = await providers.call("opencode", "createTask");
    await assert.rejects(providers.call("opencode", "launchTurn",
      createManagedTaskRun({ ...task, projectRoot: root }), "wrong directory"),
    /папка сессии OpenCode не совпадает/u);
    const start = async (input) => {
      const run = createManagedTaskRun(task);
      await providers.call("opencode", "launchTurn", run, input);
      assert.ok(run.providerStart.acceptedAt);
      return run;
    };
    const completion = run => waitFor(() => completions.get(run.turnId), "exact OpenCode terminal", 12_000);
    const firstInput = messageInputWithAttachments(
      "first fixture prompt", [textAttachment], [attachmentDescriptor(textAttachment)],
    );
    const first = await start(prependStreamHandoff(firstInput, handoff));
    assert.notEqual(first.threadId, previousTask.threadId);
    assert.equal((await completion(first)).answer, "fixture edit verified");
    const priced = await waitFor(async () => {
      const { monthlySpend } = await account();
      return monthlySpend?.priced === 3 ? monthlySpend : null;
    }, "three observed OpenCode model calls", 5_000);
    assert.equal(priced.observed, 3);
    assert.ok(Math.abs(priced.usd - 0.000174) < 1e-10);
    assert.match(await readFile(path.join(workingDirectory, "pilot.txt"), "utf8"), /^verified\r?\n$/u);
    assert.ok(live.some(([turnId, text]) => turnId === first.turnId && text === "fixture "));
    assert.ok(live.some(([, , count]) => count >= 2));
    const invalidText = path.join(root, "bad.txt");
    const archive = path.join(root, "archive.zip");
    await writeFile(invalidText, Buffer.from([0xff, 0x00]));
    await writeFile(archive, Buffer.from("synthetic archive"));
    for (const [file, code] of [[invalidText, "ERR_OPENCODE_TEXT_READ"], [archive, "ERR_OPENCODE_DOCUMENT_READ"]]) {
      await assert.rejects(start(messageInputWithAttachments(
        "read the file", [file], [attachmentDescriptor(file)],
      )), { code, deliveryOutcome: "not-sent" });
    }
    assert.equal(requests.length, 3);
    const second = await start(messageInputWithAttachments(
      "read the previous turn", [textAttachment], [attachmentDescriptor(textAttachment)],
    ));
    assert.equal(second.threadId, first.threadId);
    assert.notEqual(second.turnId, first.turnId);
    assert.equal((await completion(second)).answer, "same session verified");
    const third = await start("hold this turn");
    const heldResponse = await held.promise;
    assert.deepEqual((await account({ operation: "set-budget", provider: "openai", amount: "205,25" })).monthlyBudget,
      { source: "manual", cents: 20_525 });
    assert.equal((await providers.call("opencode", "cancelRun", third)).stopRequested, true);
    assert.equal((await completion(third)).status, "aborted");
    // The cancellation assertion precedes releasing the synthetic upstream.
    // It must not hold an open model socket for the independent following turn.
    heldResponse.end();
    const fourth = await start("run after stop");
    assert.equal((await completion(fourth)).answer, "next turn verified");
    assert.equal(requests.length, 6);
    await server.close();
    server.resume();
    assert.equal((await account()).monthlySpend.priced, 5);
    assert.equal((await account()).monthlyBudget.cents, 20_525);
    const replacement = await account({ operation: "save", provider: "openai", key: "replacement-fixture" });
    assert.equal(replacement.monthlyBudget.cents, 20_525);
    assert.equal(replacement.monthlySpend.usd, null);
    t.diagnostic(JSON.stringify({ observedFirstTurn: priced.observed, pricedFirstTurn: priced.priced,
      firstTurnEstimatedUsd: priced.usd, monthlyBudgetCents: replacement.monthlyBudget.cents,
      requestCount: requests.length, replacementSpendUnknown: replacement.monthlySpend.usd === null }));
  } finally {
    await server.close();
    upstream.closeAllConnections();
    upstream.close();
    await cleanupE2eTemporaryRoot(root);
  }
});

test("native OpenCode applies a model variant and keeps Plan read-only before Work", {
  skip: !executable || process.platform !== "win32", timeout: 60_000,
}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-opencode-settings-"));
  const directory = path.join(root, "repo");
  await mkdir(directory);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: directory, windowsHide: true }).status, 0);
  const wires = [];
  const upstream = createServer((req, res) => void (async () => {
    if (req.method === "GET" && req.url === "/api.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        openai: { id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], npm: "@ai-sdk/openai", models: {
          [OPEN_CODE_MODEL]: { id: OPEN_CODE_MODEL, name: "Synthetic reasoning", release_date: "2026-01-01",
            reasoning: true, attachment: true, tool_call: true, temperature: true,
            cost: { input: 2, output: 10 }, limit: { context: 128_000, output: 8_192 } },
        } },
      }));
      return;
    }
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString("utf8"));
    wires.push({ effort: body.reasoning?.effort, tools: (body.tools ?? []).map(tool => tool.name) });
    const text = wires.length === 3 ? "## Objective\n- Retain the fixture context." : "managed settings verified";
    await textResponse(res, wires.length, text);
  })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const server = new OpenCodeServer({
    config: { executable, allowTools: true }, profileDirectory: path.join(root, "profile"),
    baseURL: origin + "/v1", modelsURL: origin,
  });
  try {
    await server.vault.update("openai", "synthetic-only");
    const terminal = new Map();
    const compactions = new ContextCompactionTracker();
    const settings = { model: `openai/${OPEN_CODE_MODEL}`, reasoning: "high", mode: "plan" };
    const provider = createOpenCodeProvider({
      server, compactions, creationTarget: () => ({ projectRoot: directory, title: "Synthetic agent settings" }),
      resolveModel: connection => server.modelFor(connection, settings.model, settings),
      saveState: async () => {}, reindexRun() {}, complete: async (run, result) => terminal.set(run.turnId, result),
    });
    const task = await provider.createTask();
    const connection = await server.connect();
    const model = (await server.providers(connection)).find(row => row.id === "openai").models
      .find(row => row.id === OPEN_CODE_MODEL);
    assert.ok(model.reasoningVariants.includes("high"));
    assert.equal(model.releasedAt, Date.UTC(2026, 0, 1));
    for (const [mode, variant, expectedAgent] of [["plan", "high", "plan"], ["default", "low", "build"]]) {
      Object.assign(settings, { mode, reasoning: variant });
      const run = createManagedTaskRun(task);
      await provider.launchTurn(run, `Synthetic ${mode} request`);
      assert.equal((await waitFor(() => terminal.get(run.turnId), "native settings terminal")).status, "completed");
      const { info } = await connection.request(`/session/${task.threadId}/message/${run.turnId}`, { directory });
      assert.equal(info.agent, expectedAgent);
      assert.equal(info.model.variant, variant);
      const wire = wires.at(-1);
      assert.equal(wire.effort, variant);
      assert.equal(wire.tools.includes("bash"), mode === "default");
      assert.equal(wire.tools.includes("apply_patch"), mode === "default");
    }
    assert.equal(wires.length, 2);
    const compact = await provider.contextMaintenance.startManual({ ...task, streamId: "fixture-stream" });
    assert.equal(compact.accepted, true);
    const settled = await compactions.waitForSettlement(task.threadId, compact.compactionId);
    assert.equal(settled.status, "completed");
    assert.equal(settled.id, compact.compactionId);
    assert.equal(wires.length, 3);
    await waitFor(async () => {
      const { providers } = await provider.credentials();
      return providers.find(row => row.id === "openai").monthlySpend.priced === 3;
    }, "V1 compaction usage recorded");
  } finally {
    await server.close();
    upstream.closeAllConnections();
    upstream.close();
    await cleanupE2eTemporaryRoot(root);
  }
});


const v2Executable = process.env.AGENT_HUB_TEST_OPENCODE_V2_EXECUTABLE;

test("managed OpenCode uses 1C MCP across modes and applies Work auto-approval to shell", {
  skip: !v2Executable || process.platform !== "win32", timeout: 90_000,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-opencode-host-tools-"));
  const directory = path.join(root, "repo");
  const home = path.join(root, "home");
  const skill = path.join(home, ".agents", "skills", "fixture-skill");
  const brokerDirectory = path.join(root, "Tyrael", "McpLazyShared");
  const modelWires = [];
  const mcpCalls = [];
  const mcpAttempts = new Set();
  const mcpTool = "1c-mcp_fixture_write";
  const settings = { mode: "default", autoApprove: true };
  const token = "synthetic-broker-token";
  const upstream = createServer((request, response) => void (async () => {
    if (request.url === "/api.json") {
      const model = { id: OPEN_CODE_MODEL, name: "Synthetic tools", release_date: "2026-01-01",
        reasoning: false, attachment: false, tool_call: true, cost: { input: 1, output: 1 },
        limit: { context: 128_000, output: 8_192 } };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        openai: { id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], npm: "@ai-sdk/openai",
          models: { [OPEN_CODE_MODEL]: model } },
      }));
      return;
    }
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString("utf8"));
    if (request.url === "/mcp/1c-mcp") {
      assert.equal(request.headers.authorization, "Bearer " + token);
      if (body.id == null) { response.writeHead(202).end(); return; }
      const results = {
        initialize: { protocolVersion: "2025-06-18", capabilities: { tools: {} },
          serverInfo: { name: "fixture-1c-mcp", version: "1.0.0" } },
        "tools/list": { tools: [{ name: "fixture_write", description: "Increment a synthetic 1C counter",
          annotations: { readOnlyHint: false, destructiveHint: true },
          inputSchema: { type: "object", properties: {}, additionalProperties: false } }] },
        "tools/call": { content: [{ type: "text", text: "BROKER-TOOL-OK" }] },
      };
      if (body.method === "tools/call") mcpCalls.push(body.params.name);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0", id: body.id, result: results[body.method] ?? {},
      }));
      return;
    }
    const tools = (body.tools ?? []).map(tool => tool.name);
    const outputs = (body.input ?? []).filter(item => item.type === "function_call_output");
    const id = modelWires.push({ tools, outputs });
    if (id === 1 && tools.includes("shell")) {
      const program = "console.log(Object.keys(process.env).some(k => /^(?:AGENT_HUB_KEY_|OPENCODE_CONFIG_CONTENT$|OPENCODE_SERVER_PASSWORD$)/i.test(k)) ? 0 : 712645)";
      const executable = process.execPath.replaceAll("\\", "/").replaceAll("'", "''");
      const command = `& '${executable}' -e "${program}"; node -p 836279`;
      toolResponse(response, id, "shell", { command, workdir: directory });
    } else if (id === 2 && tools.includes("skill")) {
      toolResponse(response, id, "skill", { id: "fixture-skill" });
    } else if (tools.includes(mcpTool)) {
      const mode = settings.mode === "plan" ? "plan" : settings.autoApprove ? "work-auto" : "work";
      if (mcpAttempts.has(mode)) return textResponse(response, id, "Native capability checks finished");
      mcpAttempts.add(mode);
      toolResponse(response, id, mcpTool, {});
    } else await textResponse(response, id, "Native capability checks finished");
  })().catch(error => {
    t.diagnostic(error.stack);
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const { port } = upstream.address();
  const origin = "http://127.0.0.1:" + port;
  const server = new OpenCodeServer({
    config: { executable: v2Executable, allowTools: false }, profileDirectory: path.join(root, "profile"),
    baseURL: origin + "/v1", modelsURL: origin,
    hostIntegrations: () => readOpenCodeHostIntegrations({ home, localAppData: root }),
  });
  try {
    await Promise.all([mkdir(directory), mkdir(skill, { recursive: true }), mkdir(brokerDirectory, { recursive: true })]);
    await writeFile(path.join(skill, "SKILL.md"),
      "---\nname: fixture-skill\ndescription: Check skill discovery\n---\n\nSKILL-INSTRUCTIONS-OK\n");
    await writeFile(path.join(brokerDirectory, "config.json"), JSON.stringify({
      host: "127.0.0.1", port, token, facades: [{ id: "1c-mcp" }],
    }));
    await server.vault.update("openai", "synthetic-only");
    const inheritedPathExt = process.env.PATHEXT;
    try {
      delete process.env.PATHEXT;
      await server.connect();
    } finally {
      if (inheritedPathExt !== undefined) process.env.PATHEXT = inheritedPathExt;
    }
    const terminals = new Map();
    const provider = createOpenCodeProvider({
      server, creationTarget: () => ({ projectRoot: directory, title: "Native host tools" }),
      resolveModel: connection => server.modelFor(connection, "openai/" + OPEN_CODE_MODEL, settings),
      saveState: async () => {}, reindexRun() {}, complete: async (run, result) => terminals.set(run.turnId, result),
    });
    const task = await provider.createTask();
    const runTurn = async message => {
      const run = createManagedTaskRun(task);
      await provider.launchTurn(run, message);
      assert.equal((await waitFor(() => terminals.get(run.turnId), message)).status, "completed");
    };
    await runTurn("Verify Work tools");
    assert.ok(modelWires[0].tools.includes("shell"), JSON.stringify(modelWires[0].tools));
    assert.ok(modelWires[0].tools.includes("skill"), JSON.stringify(modelWires[0].tools));
    assert.ok(modelWires[0].tools.includes(mcpTool), JSON.stringify(modelWires[0].tools));
    assert.deepEqual(mcpCalls, ["fixture_write"]);
    const shellOutput = modelWires[1].outputs[0]?.output;
    assert.equal(typeof shellOutput, "string", JSON.stringify(shellOutput));
    assert.deepEqual(shellOutput.trim().split(/\r?\n/u), ["712645", "836279"],
      "shell captures an absolute executable and resolves a command by name");
    for (const [index, marker] of [[2, "SKILL-INSTRUCTIONS-OK"], [3, "BROKER-TOOL-OK"]]) {
      assert.ok(JSON.stringify(modelWires[index].outputs).includes(marker), marker);
    }
    settings.mode = "plan";
    await runTurn("Verify Plan tools");
    assert.equal(modelWires.at(-1).tools.includes("shell"), false);
    assert.equal(modelWires.at(-1).tools.includes("patch"), false);
    assert.ok(modelWires.at(-1).tools.includes(mcpTool), "Plan advertises 1C MCP");
    assert.ok(JSON.stringify(modelWires.at(-1).outputs).includes("BROKER-TOOL-OK"), "Plan receives the MCP result");
    Object.assign(settings, { mode: "default", autoApprove: false });
    await runTurn("Verify Work without auto-approval");
    assert.equal(modelWires.at(-1).tools.includes("shell"), false);
    assert.equal(modelWires.at(-1).tools.includes("patch"), false);
    assert.ok(modelWires.at(-1).tools.includes(mcpTool), "Work without auto-approval advertises 1C MCP");
    assert.ok(JSON.stringify(modelWires.at(-1).outputs).includes("BROKER-TOOL-OK"), "Work receives the MCP result");
    assert.deepEqual(mcpCalls, ["fixture_write", "fixture_write", "fixture_write"]);
    assert.deepEqual([...mcpAttempts], ["work-auto", "plan", "work"]);
  } finally {
    await server.close();
    upstream.closeAllConnections();
    upstream.close();
    await cleanupE2eTemporaryRoot(root);
  }
});

test("OpenCode 2.4.5 keeps Hub rules, native tools and steer in the exact session", {
  skip: !v2Executable || process.platform !== "win32", timeout: 90_000,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-opencode-v2-"));
  const directory = path.join(root, "repo");
  await mkdir(directory);
  const routes = new Map(), calls = [], terminals = new Map(), toolReads = [];
  const taskID = "7f647184-0bf6-46ce-86cb-ffa53b960376";
  const firstModel = Promise.withResolvers();
  const firstStep = Promise.withResolvers();
  const finishAnswer = Promise.withResolvers();
  const lastStepComment = "Comment after the tool, before the final";
  const cancelledModel = Promise.withResolvers();
  const cancelledBody = Promise.withResolvers();
  const raceModel = Promise.withResolvers();
  const raceStep = Promise.withResolvers();
  const compactStarted = Promise.withResolvers();
  const finishCompact = Promise.withResolvers();
  const compactions = new ContextCompactionTracker();
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGP4z8DwnwGM/zMwAAAf7gP9NRsAMwAAAABJRU5ErkJggg==";
  const connectionKey = "v2-isolated-fixture";
  let origin;
  let cancellationStarted = false, finishRaceStarted = false, workShellStarted = false;
  const pdfModel = OPEN_CODE_MODEL + "-native-pdf";
  const upstream = createServer((request, response) => void (async () => {
    if (request.method === "GET" && (request.url === "/api.json" || request.url.startsWith("/experimental/v2.0/api.json"))) {
      const model = {
        name: "Synthetic V2 model", release_date: "2026-01-01",
        reasoning: true, attachment: true, tool_call: true, temperature: true,
        cost: { input: 2, output: 10 }, limit: { context: 128_000, output: 8_192 },
        reasoning_options: [{ type: "effort", values: ["low", "high"] }],
        provider: { npm: "@ai-sdk/openai", api: origin + "/v1" },
      };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        openai: {
          id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], npm: "@ai-sdk/openai", api: origin + "/v1",
          models: {
            [OPEN_CODE_MODEL]: { ...model, id: OPEN_CODE_MODEL, modalities: { input: ["text", "image"], output: ["text"] } },
            [pdfModel]: { ...model, id: pdfModel, modalities: { input: ["text", "application/pdf"], output: ["text"] } },
          },
        },
      }));
      return;
    }
    if (request.method !== "POST") { response.writeHead(404).end(); return; }
    assert.equal(request.url, "/v1/responses");
    assert.equal(request.headers.authorization, "Bearer " + connectionKey);
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString("utf8"));
    const input = JSON.stringify(body.input);
    if (body.input.some(item => item.role === "developer" && item.content?.startsWith?.("You name conversations"))) {
      return textResponse(response, "title", "Synthetic title");
    }
    if (input.includes("## Objective") && input.includes("## Requirements")) {
      compactStarted.resolve();
      return textResponse(response, "compact-summary", "## Objective\n- Retain the fixture context.", finishCompact.promise);
    }
    calls.push({ input, body, tools: (body.tools ?? []).map(tool => tool.name) });
    const id = calls.length;
    if (id === 1) {
      firstModel.resolve();
      return textResponse(response, id, "Original step", firstStep.promise);
    }
    if (/v2 clarify/u.test(input) && !/task-probe-success/u.test(input)
      && !input.includes("v2 current rules") && !input.includes("v2 cancel") && !input.includes("v2 race")) {
      return toolResponse(response, id, "hub_task_get", { task_id: taskID }, ':agent-annotation{index="1"} Before the tool');
    }
    if (id === 3) return multipartTextResponse(response, id, [
      lastStepComment, ':agent-annotation{index="1" batch="original-1"} V2 exact answer',
      "Another tagged comment", "Second final part",
    ], { phases: ["commentary", "final_answer", "commentary", "final_answer"], afterFirstPart: finishAnswer.promise });
    if (input.includes("v2 other stream")) {
      if (!workShellStarted) {
        workShellStarted = true;
        const program = "console.log(Object.keys(process.env).some(k => /^(?:AGENT_HUB_KEY_|OPENCODE_CONFIG_CONTENT$|OPENCODE_SERVER_PASSWORD$)/i.test(k)) ? 0 : 712645)";
        return toolResponse(response, id, "shell", { command: `node -e "${program}"`, workdir: directory });
      }
      const result = body.input.find(item => item.type === "function_call_output");
      assert.ok(JSON.stringify(result).includes("712645"), "the real Work shell omitted private Hub environment");
    }
    if (input.includes("v2 cancel") && !cancellationStarted) {
      cancellationStarted = true;
      cancelledModel.resolve();
      return textResponse(response, id, "Unfinished continuation", cancelledBody.promise);
    }
    if (input.includes("v2 race") && !finishRaceStarted) {
      finishRaceStarted = true;
      raceModel.resolve();
      return textResponse(response, id, "Finished before steer", raceStep.promise);
    }
    return textResponse(response, id, "V2 exact answer");
  })().catch(error => {
    t.diagnostic(error.stack);
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  origin = "http://127.0.0.1:" + upstream.address().port;
  const server = new OpenCodeServer({
    config: { executable: v2Executable, allowTools: true }, profileDirectory: path.join(root, "profile"),
    baseURL: origin + "/v1", modelsURL: origin,
  });
  const createProvider = () => createOpenCodeProvider({
    server, compactions, creationTarget: () => ({ projectRoot: directory, title: "Native V2 test" }),
    resolveSystemInstructions: run => routes.get(run.streamId).instructions,
    resolveModel: (connection, run) => {
      const settings = routes.get(run.streamId);
      return server.modelFor(connection, "openai/" + (settings.model ?? OPEN_CODE_MODEL), settings);
    },
    resolveSpendScope: run => ({ workspaceId: "fixture-workspace", streamId: run.streamId }),
    listHubTools: () => HubMcpService.prototype.tools.call({}),
    callHubTool: async (run, name, args) => {
      toolReads.push({ stream: run.streamId, name, args });
      return { content: [{ type: "text", text: "task-probe-success" }], isError: false };
    },
    saveState: async () => {}, reindexRun() {}, complete: async (run, result) => terminals.set(run.turnId, result),
  });
  try {
    await server.vault.update("openai", connectionKey);
    const provider = createProvider();
    const settings = { instructions: "v2 initial rules", reasoning: "high", mode: "plan" };
    routes.set("stream-one", settings);
    routes.set("stream-two", { instructions: "v2 independent rules", reasoning: "low", mode: "default" });
    const main = await provider.createTask();
    const neighbor = await provider.createTask();
    const connection = await server.connect();
    assert.equal(connection.v2, true);
    const resolveModel = () => server.modelFor(connection, "openai/" + OPEN_CODE_MODEL, settings).catch(() => null);
    await waitFor(async () => {
      await server.providers(connection, { refresh: true });
      return resolveModel();
    }, "V2 synthetic catalog");
    const catalogModel = (await server.providers(connection)).find(row => row.id === "openai").models
      .find(row => row.id === OPEN_CODE_MODEL);
    assert.equal(catalogModel.releasedAt, Date.UTC(2026, 0, 1));
    const start = async (target, id, text) => {
      const run = createManagedTaskRun({ ...target, streamId: target === main ? "stream-one" : "stream-two", clientUserMessageId: id });
      await provider.launchTurn(run, text);
      return run;
    };
    const exactTerminal = run => waitFor(() => terminals.get(run.turnId), "V2 terminal");
    const first = await start(main, "original-1", "v2 original prompt");
    first.userMessages = [{ role: "user", clientUserMessageId: "original-1", responseAnnotations: [
      { text: "Quoted source", annotation: "Respond to this quote" },
    ] }];
    await firstModel.promise;
    assert.ok(calls[0].body.input.some(item => item.role === "developer" && item.content.includes("v2 initial rules")));
    assert.equal(calls[0].body.reasoning?.effort, "high");
    assert.ok(calls[0].tools.includes("hub_context_get"));
    assert.ok(calls[0].tools.includes("hub_task_get"));
    assert.equal(calls[0].tools.includes("shell"), false);
    assert.equal(calls[0].tools.includes("patch"), false);
    const route = "/api/session/" + main.threadId;
    const clarification = provider.steerTurn({ run: first, target: main, input: "v2 clarify", clientUserMessageId: "steer-1" });
    await waitFor(async () => (await connection.request(route + "/inbox", { directory })).data.length, "native inbox");
    assert.equal(calls.length, 1);
    firstStep.resolve();
    assert.deepEqual(await clarification, { turnId: first.turnId });
    try {
      await waitFor(() => first.responseText?.includes(lastStepComment)
        || first.activityGroups?.some(group => group.reasoning === lastStepComment), "live tagged final-step commentary");
      assert.equal(first.responseText?.includes(lastStepComment), false);
      assert.equal(first.activityGroups.find(group => group.reasoning === lastStepComment)?.phase, "commentary");
      assert.equal(terminals.has(first.turnId), false);
    } finally { finishAnswer.resolve(); }
    const firstTerminal = await exactTerminal(first);
    assert.equal(firstTerminal.status, "completed");
    assert.equal(firstTerminal.answer, "Цитата 1\nV2 exact answer\nSecond final part");
    assert.equal(firstTerminal.responseAnnotationReferences[0]?.target?.clientUserMessageId, "original-1");
    assert.ok(firstTerminal.activityGroups.some(group => group.phase === "commentary" && group.reasoning === "Original step"));
    assert.deepEqual(firstTerminal.activityGroups.map(group => group.reasoning || group.activities[0].label),
      ["Original step", ':agent-annotation{index="1"} Before the tool', "hub_task_get",
        lastStepComment, "Another tagged comment"]);
    assert.equal(firstTerminal.activityGroups[1]?.responseAnnotationTarget?.clientUserMessageId, "original-1");
    assert.deepEqual(await createProvider().readRunSnapshot({ ...first }), {
      ...firstTerminal, turnId: first.turnId, completed: true,
    });
    assert.deepEqual(await provider.findTurnByClientMessage({ ...main, steerTargetTurnId: first.turnId }, "steer-1"), { id: first.turnId });
    assert.equal(calls.length, 3);
    assert.ok(calls[1].input.includes("v2 clarify"));
    assert.deepEqual(toolReads, [{ stream: "stream-one", name: "hub_task_get", args: { task_id: taskID } }]);
    assert.ok(calls[2].input.includes("task-probe-success"));
    const spend = await waitFor(async () => {
      const account = (await provider.credentials()).providers.find(row => row.id === "openai");
      return account.monthlySpend?.priced === 3 && account.monthlySpend;
    }, "three priced V2 steps");
    assert.equal(spend.observed, 3);
    const budget = (await provider.credentials({ operation: "set-budget", provider: "openai", amount: "200", resetDay: 15 }))
      .providers.find(row => row.id === "openai").monthlyBudget;
    assert.deepEqual(budget, { source: "manual", cents: 20_000, resetDay: 15 });

    settings.instructions = "v2 current rules";
    const documents = [
      ["test.txt", Buffer.from("V2 UTF-8 контроль")],
      ["test.pdf", pdfFixture()],
      ["test.docx", docxFixture()],
      ["test.zip", zipFixture([["inside.txt", "V2 ZIP контроль"]])],
      ["test.png", Buffer.from(png, "base64")],
    ];
    const paths = await Promise.all(documents.map(async ([name, bytes]) => {
      const file = path.join(root, createAttachmentStorageName(name));
      await writeFile(file, bytes);
      return file;
    }));
    const second = await start(main, "original-2", messageInputWithAttachments("v2 documents", paths, paths.map(attachmentDescriptor)));
    assert.equal((await exactTerminal(second)).status, "completed");
    const documentWire = calls.at(-1);
    assert.ok(documentWire.body.input.some(item => item.role === "developer" && item.content.includes("v2 current rules")));
    for (const marker of ["V2 UTF-8 контроль", "PDF document in Hub", "Документ Word", "V2 ZIP контроль", png]) {
      assert.ok(documentWire.input.includes(marker), "model received " + marker.slice(0, 22));
    }
    assert.ok(!paths.some(file => documentWire.input.includes(path.basename(file))));

    settings.model = pdfModel;
    const scan = path.join(root, createAttachmentStorageName("scan.pdf"));
    const scanBytes = pdfFixture({ scanned: true });
    await writeFile(scan, scanBytes);
    const nativePdf = await start(main, "original-native-pdf", messageInputWithAttachments("v2 scan", [scan], [attachmentDescriptor(scan)]));
    assert.equal((await exactTerminal(nativePdf)).status, "completed");
    const pdf = calls.at(-1).body.input.filter(item => item.role === "user").at(-1).content
      .find(part => part.type === "input_file");
    assert.equal(pdf.filename, "scan.pdf");
    assert.equal(pdf.file_data, "data:application/pdf;base64," + scanBytes.toString("base64"));
    delete settings.model;

    const independent = await start(neighbor, "neighbor-1", "v2 other stream");
    assert.equal((await exactTerminal(independent)).status, "completed");
    const otherWire = calls.at(-1);
    assert.ok(otherWire.input.includes("v2 independent rules"));
    assert.ok(!otherWire.input.includes("v2 initial rules") && !otherWire.input.includes("v2 current rules"));
    assert.equal(otherWire.body.reasoning?.effort, "low");
    assert.ok(otherWire.tools.includes("shell"), otherWire.tools.join(","));

    const stopped = await start(main, "original-3", "v2 cancel");
    await cancelledModel.promise;
    await waitFor(() => stopped.responseText.trim() === "Unfinished", "live partial before cancel");
    assert.equal((await provider.cancelRun(stopped)).accepted, true);
    const aborted = await exactTerminal(stopped);
    assert.equal(aborted.status, "aborted");
    assert.equal(aborted.answer, "");
    assert.ok(aborted.activityGroups.some(group => group.phase === "partial_answer" && group.reasoning.trim() === "Unfinished"));
    assert.deepEqual(await createProvider().readRunSnapshot({ ...stopped }), {
      ...aborted, turnId: stopped.turnId, completed: true,
    });
    const racing = await start(main, "original-4", "v2 race");
    await raceModel.promise;
    const pending = Promise.withResolvers();
    const send = Promise.withResolvers();
    const request = connection.request;
    connection.request = async (endpoint, options) => {
      if (endpoint === route + "/prompt" && options.body?.resume === false) {
        pending.resolve();
        await send.promise;
      }
      return request(endpoint, options);
    };
    try {
      const late = provider.steerTurn({ run: racing, target: main, input: "v2 too late", clientUserMessageId: "steer-2" });
      await pending.promise;
      raceStep.resolve();
      await waitFor(async () => !(await request("/api/session/active", { directory })).data[main.threadId], "native idle");
      const before = calls.length;
      send.resolve();
      await assert.rejects(late, { deliveryOutcome: "not-sent" });
      assert.equal((await exactTerminal(racing)).status, "completed");
      assert.equal(calls.length, before);
      assert.deepEqual((await request(route + "/inbox", { directory })).data, []);
    } finally {
      send.resolve();
      connection.request = request;
    }

    let compactRequests = 0;
    connection.request = async (endpoint, options) => {
      if (endpoint !== route + "/compact") return request(endpoint, options);
      compactRequests += 1;
      await request(endpoint, options);
      throw new Error("Discard the native admission response");
    };
    try {
      const target = { ...main, streamId: "stream-one" };
      const started = await provider.contextMaintenance.startManual(target);
      assert.equal(started.accepted, true);
      await compactStarted.promise;
      assert.equal(compactions.get(main.threadId).status, "running");
      assert.equal((await provider.contextMaintenance.startManual(target)).accepted, false);
      assert.equal(compactRequests, 1);
      assert.equal(compactions.get(neighbor.threadId), null);
      finishCompact.resolve();
      const settled = await compactions.waitForSettlement(main.threadId, started.compactionId);
      assert.equal(settled.status, "completed");
      assert.equal(settled.id, started.compactionId);
    } finally {
      finishCompact.resolve();
      connection.request = request;
    }

    await server.close();
    server.resume();
    const restored = (await provider.credentials()).providers.find(row => row.id === "openai");
    assert.deepEqual(restored.monthlyBudget, budget);
    assert.ok(restored.monthlySpend.priced > 3);
    const replacement = (await provider.credentials({ operation: "save", provider: "openai", key: "replacement-v2-fixture" }))
      .providers.find(row => row.id === "openai");
    assert.deepEqual(replacement.monthlyBudget, budget);
    assert.equal(replacement.monthlySpend.usd, null);
  } finally {
    firstStep.resolve();
    cancelledBody.resolve();
    raceStep.resolve();
    finishCompact.resolve();
    await server.close();
    upstream.closeAllConnections();
    upstream.close();
    await cleanupE2eTemporaryRoot(root);
  }
});


test("OpenCode 2.4.5 imports the existing session from a SQLite snapshot", {
  skip: !executable || !v2Executable || process.platform !== "win32", timeout: 90_000,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-opencode-v2-migration-"));
  const directory = path.join(root, "repo");
  const profileDirectory = path.join(root, "profile");
  await mkdir(directory);
  const prompts = [];
  let origin;
  const upstream = createServer((request, response) => void (async () => {
    if (request.method === "GET" && (request.url === "/api.json" || request.url.startsWith("/experimental/v2.0/api.json"))) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        openai: {
          id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], npm: "@ai-sdk/openai", api: origin + "/v1",
          models: {
            [OPEN_CODE_MODEL]: {
              id: OPEN_CODE_MODEL, name: "Migration model", release_date: "2026-01-01",
              reasoning: false, attachment: false, tool_call: false, temperature: true,
              cost: { input: 2, output: 10 }, limit: { context: 128_000, output: 8_192 },
              provider: { npm: "@ai-sdk/openai", api: origin + "/v1" },
            },
          },
        },
      }));
      return;
    }
    if (request.method !== "POST") { response.writeHead(404).end(); return; }
    assert.equal(request.url, "/v1/responses");
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString("utf8"));
    if (body.input?.some(item => item.role === "developer" && item.content?.startsWith?.("You name conversations"))) {
      return textResponse(response, "title", "Synthetic title");
    }
    prompts.push(JSON.stringify(body.input));
    return textResponse(response, prompts.length, "migration control answer " + prompts.length);
  })().catch(error => {
    t.diagnostic(error.stack);
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  origin = "http://127.0.0.1:" + upstream.address().port;
  const configure = binary => new OpenCodeServer({ config: { executable: binary }, profileDirectory,
    baseURL: origin + "/v1", modelsURL: origin });
  let server = configure(executable);
  const completions = new Map();
  const attachProvider = () => createOpenCodeProvider({
    server, creationTarget: () => ({ projectRoot: directory, title: "Migrated session" }),
    resolveModel: connection => server.modelFor(connection, "openai/" + OPEN_CODE_MODEL),
    saveState: async () => {}, reindexRun() {}, complete: async (run, result) => completions.set(run.turnId, result),
  });
  const start = async (provider, target, original, text) => {
    const run = createManagedTaskRun({ ...target, clientUserMessageId: original });
    await provider.launchTurn(run, text);
    return waitFor(() => completions.get(run.turnId), "migration fixture terminal");
  };
  const discoverModel = async () => {
    const connection = await server.connect();
    await waitFor(async () => (await server.providers(connection, { refresh: true }))
      .find(row => row.id === "openai")?.models.some(model => model.id === OPEN_CODE_MODEL), "migration fixture model");
    return connection;
  };
  try {
    await server.vault.update("openai", "migration-isolated-key");
    const legacyProvider = attachProvider();
    await discoverModel();
    const task = await legacyProvider.createTask();
    const first = await start(legacyProvider, task, "v1-original", "v1 migration control prompt");
    assert.equal(first.answer, "migration control answer 1");
    await server.close();
    const oldFile = path.join(profileDirectory, "data", "opencode", "opencode.db");
    const previous = await readFile(oldFile);
    server = configure(v2Executable);
    const v2Provider = attachProvider();
    const connection = await discoverModel();
    const history = await connection.request("/api/session/" + task.threadId + "/message", { directory });
    assert.ok(history.data.some(item => item.type === "user" && item.text === "v1 migration control prompt"));
    assert.ok(history.data.some(item => item.type === "assistant" && item.content.some(part => part.text === first.answer)));
    const second = await start(v2Provider, task, "v2-original", "v2 continuation control prompt");
    assert.equal(second.answer, "migration control answer 2");
    assert.match(prompts.at(-1), /v1 migration control prompt.+v2 continuation control prompt/u);
    assert.deepEqual(await readFile(oldFile), previous);
    await server.close();
    server = configure(v2Executable);
    const reopened = await discoverModel();
    const continued = await reopened.request("/api/session/" + task.threadId + "/message", { directory });
    assert.ok(continued.data.some(item => item.type === "user" && item.text === "v2 continuation control prompt"));
    assert.deepEqual(await readFile(oldFile), previous);
  } finally {
    await server.close();
    upstream.closeAllConnections();
    upstream.close();
    await cleanupE2eTemporaryRoot(root);
  }
});

for (const [generation, binary] of [["V1", executable], ["V2", v2Executable]]) {
  test(`OpenCode ${generation} continues the admitted input after a real upstream retry`, {
    skip: !binary || process.platform !== "win32", timeout: 45_000,
  }, async t => {
    const root = await mkdtemp(path.join(tmpdir(), "hub-opencode-model-retry-"));
    const projectRoot = path.join(root, "repo");
    await mkdir(projectRoot);
    const original = "Synthetic upstream retry on the original input";
    const releaseResponse = Promise.withResolvers();
    const releaseTerminal = Promise.withResolvers();
    const progressViews = [];
    const nativePrompts = [];
    const final = Promise.withResolvers();
    let origin;
    const upstream = createServer((request, response) => void (async () => {
      if (request.method === "GET") {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          openai: { id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], npm: "@ai-sdk/openai", api: origin + "/v1",
            models: { [OPEN_CODE_MODEL]: {
              id: OPEN_CODE_MODEL, name: "Synthetic retry model", release_date: "2026-01-01",
              reasoning: true, attachment: true, tool_call: true, temperature: true,
              cost: { input: 2, output: 10 }, limit: { context: 128_000, output: 8_192 },
              modalities: { input: ["text"], output: ["text"] },
            } } },
        }));
        return;
      }
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString("utf8"));
      if (!JSON.stringify(body.input).includes(original)) return textResponse(response, "title", "Fixture");
      nativePrompts.push(body.input);
      if (nativePrompts.length === 1) {
        response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({
          error: { type: "server_error", message: "Synthetic model overloaded" },
        }));
        return;
      }
      await releaseResponse.promise;
      return textResponse(response, "retried", "Ответ после переподключения", releaseTerminal.promise);
    })().catch(() => response.destroy()));
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    origin = "http://127.0.0.1:" + upstream.address().port;
    const server = new OpenCodeServer({ config: { executable: binary }, profileDirectory: path.join(root, "profile"),
      baseURL: origin + "/v1", modelsURL: origin });
    t.after(async () => {
      releaseResponse.resolve();
      releaseTerminal.resolve();
      await server.close();
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
      await cleanupE2eTemporaryRoot(root);
    });
    await server.vault.update("openai", "isolated-retry-fixture");
    const provider = createOpenCodeProvider({
      server, creationTarget: () => ({ projectRoot, title: "Native retry" }),
      resolveModel: connection => server.modelFor(connection, "openai/" + OPEN_CODE_MODEL),
      saveState: async () => {}, reindexRun() {},
      progress: run => progressViews.push({ turnId: run.turnId, connection: providerConnectionView(run), text: run.responseText }),
      complete: async (run, result) => final.resolve({ turnId: run.turnId, ...result }),
    });
    const target = await provider.createTask();
    const connection = await server.connect();
    await server.providers(connection, { refresh: true });
    const run = createManagedTaskRun({ ...target, clientUserMessageId: "native-retry-original" });
    await provider.launchTurn(run, original);
    const turnId = run.turnId;
    const retry = await waitFor(() => progressViews.find(view => view.connection?.state === "retrying"), "native retry status", 10_000);
    assert.equal(retry.turnId, turnId);
    assert.ok(retry.connection.attempt > 0);
    assert.equal(retry.connection.limit, null);
    assert.match(retry.connection.label, /OpenAI.*Переподключение/u);
    releaseResponse.resolve();
    await waitFor(() => progressViews.find(view => view.turnId === turnId && !view.connection
      && view.text?.includes("Ответ")), "same answer continued", 12_000);
    releaseTerminal.resolve();
    const result = await final.promise;
    assert.equal(result.turnId, turnId);
    assert.equal(result.status, "completed");
    assert.equal(result.answer, "Ответ после переподключения");
    assert.equal(nativePrompts.length, 2);
    const nativeHistory = await connection.request(generation === "V2"
      ? `/api/session/${run.threadId}/message` : `/session/${run.threadId}/message`, { directory: projectRoot });
    const rows = generation === "V2" ? nativeHistory.data : nativeHistory;
    assert.deepEqual(rows.filter(row => (row.type ?? row.info?.role) === "user")
      .map(row => row.info?.id ?? row.id), [turnId]);
  });

  test(`a started Hub manages OpenCode ${generation} credentials and sends native turns`, {
    skip: !binary || process.platform !== "win32", timeout: 180_000,
  }, openCodeBrowserFixture.bind(null, binary, generation === "V2"));
}

test("configured OpenCode warms after Ready and shares the cold catalog with Stream settings", {
  skip: !v2Executable || process.platform !== "win32", timeout: 180_000,
}, t => openCodeBrowserFixture(v2Executable, true, t, { catalogOnly: true }));

test("legacy OpenCode catalog survives failed metadata reconnects and is fenced by key changes", {
  skip: !v2Executable || process.platform !== "win32", timeout: 40_000,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-opencode-catalog-reconnect-"));
  const upstream = createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const startReplacement = Promise.withResolvers();
  const changingKey = Promise.withResolvers();
  const finishKeyChange = Promise.withResolvers();
  let starts = 0;
  const server = new OpenCodeServer({
    config: { executable: v2Executable }, profileDirectory: root, modelsURL: origin, baseURL: origin + "/v1",
    hostIntegrations: async () => {
      starts += 1;
      if (starts === 2) await startReplacement.promise;
      if (starts === 2 || starts === 3) throw new Error("OpenCode replacement startup refused");
      return {};
    },
  });
  const provider = createOpenCodeProvider({ server });
  const preferCached = { view: "catalog", preferCached: true };
  let refresh, concurrent, removal;
  try {
    await server.vault.update("openai", "sk-catalog-reconnect-fixture");
    const original = await server.connect();
    // Keep actual process ownership and exercise the legacy adapter's metadata branch.
    original.v2 = false;
    original.catalogVersion = "preceding-cache-revision";
    original.request = async endpoint => endpoint === "/provider"
      ? { all: [{ id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], models: { fixture: { name: "Fixture" } } }],
        connected: ["openai"] }
      : {};
    await server.providers(original);
    const cached = await provider.credentials(preferCached);
    assert.equal(cached.cached, true);
    assert.equal(cached.providers[0].models[0].id, "fixture");
    await mkdir(path.dirname(server.catalogFile), { recursive: true });
    await writeFile(server.catalogFile, "{}");
    refresh = provider.credentials({ view: "catalog" });
    void refresh.catch(() => {});
    await waitFor(() => starts === 2, "replacement OpenCode startup is held");
    concurrent = provider.credentials(preferCached);
    assert.deepEqual(await Promise.race([concurrent, nextTurn()]), cached,
      "a second caller receives the catalog with the replacement process still held");
    startReplacement.resolve();
    await assert.rejects(refresh, /replacement startup refused/u);
    assert.deepEqual(await provider.credentials(preferCached), cached);
    assert.equal(starts, 2);
    await assert.rejects(provider.credentials({ view: "catalog" }), /replacement startup refused/u);
    assert.deepEqual(await provider.credentials(preferCached), cached);
    assert.equal(starts, 3);
    await server.connect();
    assert.equal(starts, 4);
    assert.deepEqual(await provider.credentials(preferCached), cached);

    const update = server.vault.update.bind(server.vault);
    t.mock.method(server.vault, "update", async (...args) => {
      changingKey.resolve();
      await finishKeyChange.promise;
      return update(...args);
    });
    removal = provider.credentials({ operation: "remove", provider: "openai", view: "saved" });
    void removal.catch(() => {});
    await Promise.race([changingKey.promise, removal]);
    await assert.rejects(provider.credentials(preferCached), /Обновляется подключение/u);
    finishKeyChange.resolve();
    assert.deepEqual((await removal).providers, []);
    await server.connect();
    assert.equal(server.cachedProviders(), undefined);
  } finally {
    startReplacement.resolve();
    finishKeyChange.resolve();
    await Promise.allSettled([refresh, concurrent, removal]);
    await server.close();
    upstream.closeAllConnections();
    upstream.close();
    await cleanupE2eTemporaryRoot(root);
  }
});

test("OpenCode retains queued input and history after ordinary Close and restart", {
  skip: !v2Executable || process.platform !== "win32", timeout: 180_000,
}, (t) => openCodeBrowserFixture(v2Executable, true, t, { closeWorktree: true }));

const spendLimitExecutable = process.env.AGENT_HUB_TEST_OPENCODE_263_EXECUTABLE;
test("OpenCode 2.6.3 shows the exact turn's spend limit failure before and after restart", {
  skip: !spendLimitExecutable || process.platform !== "win32", timeout: 90_000,
}, t => openCodeBrowserFixture(spendLimitExecutable, true, t, { terminalFailure: true }));

async function openCodeBrowserFixture(executable, v2, t, {
  catalogOnly = false, closeWorktree = false, terminalFailure = false,
} = {}) {
  const app = path.resolve(import.meta.dirname, "../..");
  const cancelManualSteer = t.name === cancelManualSteerTest;
  const manualSteer = t.name === manualSteerTest || cancelManualSteer;
  const root = await mkdtemp(path.join(tmpdir(), "hub-opencode-desktop-"));
  const projectRoot = path.join(root, "repo");
  const externalDirectory = path.join(root, "Внешняя папка без Git");
  const owner = new E2eChildProcessOwner({ label: "OpenCode Desktop Hub" });
  const telegram = new FakeTelegramApi();
  const initialOpenAIKey = "sk-openai-isolated-fixture";
  const updatedOpenAIKey = "sk-openai-updated-fixture";
  const anthropicKey = "sk-ant-isolated-fixture";
  const anthropicModel = "claude-sonnet-4-6";
  const addedModel = "claude-sonnet-catalog-fixture";
  const imageBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGP4z8DwnwGM/zMwAAAf7gP9NRsAMwAAAABJRU5ErkJggg==";
  const zipControl = "Контроль ZIP из вложенного файла";
  const textControl = "Контроль UTF-8 рядом с документами";
  const pdfControl = "PDF document in Hub";
  const documentAnswer = "PDF document in Hub / Документ Word / Контроль ZIP из вложенного файла";
  let attachedPaths;
  const similarModelNames = ["Alpha", "Beta"].map(suffix =>
    `GPT-6.2 Sol reasoning and deployment configuration ${suffix}`);
  let catalogRevision = 1;
  let catalogRequests = 0;
  let catalogUnavailable = false;
  let expectedOpenAIKey = initialOpenAIKey;
  let browser;
  let page;
  let requests = 0;
  const closePrompts = [];
  const managedDirectories = new Map();
  let anthropicRequests = 0;
  let summaryRequests = 0;
  const globalRule = "fixture-global-rule";
  const workspaceRule = "fixture-workspace-rule";
  const originalRule = "fixture-stream-original";
  const updatedRule = "fixture-stream-updated";
  const independentRule = "fixture-stream-independent";
  const openAIWire = new Map();
  const anthropicWire = new Map();
  const observeWire = (body, system, messages) => ({
    system: JSON.stringify(system),
    user: JSON.stringify(messages.filter(message => message.role === "user")),
    includesCredential: [initialOpenAIKey, updatedOpenAIKey, anthropicKey].some(
      key => JSON.stringify(body).includes(key)),
  });
  const assertRules = (wire, expected, prompt) => {
    const layers = ["<agent_hub_guide>", globalRule, workspaceRule, expected];
    const positions = layers.map(layer => wire.system.indexOf(layer));
    assert.ok(positions.every((position, index) => position >= 0
      && (index === 0 || position > positions[index - 1])), "ordered Hub rules on the model system channel");
    for (const other of [originalRule, updatedRule, independentRule].filter(rule => rule !== expected)) {
      assert.equal(wire.system.includes(other), false, "no stale or foreign Stream rule");
    }
    assert.equal(wire.user.includes(prompt), true);
    assert.equal(wire.system.includes(prompt), false, "prompt stays separate");
    assert.equal(layers.some(layer => wire.user.includes(layer)), false);
    assert.equal(wire.system.includes("<agent_hub_context>"), false);
    assert.equal(wire.system.includes("context_token"), false);
    assert.equal(wire.includesCredential, false);
  };
  const firstDelta = Promise.withResolvers();
  const held = Promise.withResolvers();
  const queuePredecessor = "opencode-v2-queue-predecessor";
  const queueCommand = "opencode-v2-queue-successor";
  const releaseModel = Promise.withResolvers();
  const releaseNextModel = Promise.withResolvers();
  const releaseTerminalModel = Promise.withResolvers();
  const terminalPrompt = "OpenCode isolated terminal delivery check";
  const terminalAnswer = "Canonical final from OpenCode.\nSecond complete paragraph.";
  const spendLimitCode = "api_key_spend_limit_exceeded";
  const otherFailureCode = "fixture_unknown_failure";
  const projectId = "a3e17b86-b510-4d97-8c6b-d3f484c6d2e0";
  const organizationId = "8FBFE9C7-4765-4DD5-8A8D-2C22C650D131";
  const errorUrl = "https://example.invalid/fixture-billing";
  const errorKey = "sk-fixture-unpublished-key";
  const rawErrorMarkers = [projectId, organizationId, errorUrl, errorKey];
  const modelRequestedAt = new Map();
  const managedToolOutputs = new Map();
  const manualRoot = "manual-steer-original-shell";
  const manualClient = "manual-steer-original-client";
  const manualText = "Apply the queued clarification";
  const secondManualClient = "manual-steer-second-client";
  const secondManualText = "Also apply the second queued clarification";
  const manualAnswer = "OpenCode applied the clarification";
  const independentPrompt = "independent-open-code-message";
  const independentAnswer = "Independent OpenCode response";
  const shellStarted = path.join(projectRoot, "shell-started");
  const shellReleased = path.join(projectRoot, "shell-release");
  const manualSteerSend = path.join(root, "manual-steer-send");
  const manualEligibilityTarget = path.join(root, "manual-eligibility-target");
  const manualEligibilityStarted = path.join(root, "manual-eligibility-started");
  const manualEligibilityRelease = path.join(root, "manual-eligibility-release");
  const manualRetireRelease = path.join(root, "manual-retire-release");
  const shellFinished = path.join(projectRoot, "shell-finished");
  const releaseManualAnswer = Promise.withResolvers();
  let manualModelAt;
  const upstream = createServer((req, res) => {
    void (async () => {
      if (req.method === "GET" && (req.url === "/api.json"
        || (v2 && req.url.startsWith("/experimental/v2.0/api.json")))) {
        catalogRequests += 1;
        if (catalogUnavailable) { res.writeHead(503).end(); return; }
        const model = (id, name) => ({ id, name, release_date: "2026-01-01", reasoning: false,
          attachment: false, temperature: true, tool_call: true,
          limit: { context: 200_000, output: 8_192 } });
        const models = { [anthropicModel]: model(anthropicModel, "Claude Sonnet 4.6") };
        if (catalogRevision === 2) models[addedModel] = model(addedModel, "Catalog refresh fixture");
        const extraProviders = Object.fromEntries(Array.from({ length: 96 }, (_, index) => {
          const id = `fixture-vendor-${index}`;
          return [id, { id, name: `Synthetic Catalog Provider ${index}`, env: ["FIXTURE_API_KEY"],
            models: { "fixture-model": model("fixture-model", "Unconnected fixture") } }];
        }));
        const openAIModels = Object.fromEntries([...similarModelNames,
          ...Array.from({ length: 18 }, (_, index) => `Synthetic OpenAI variant ${index}`)].map((name, index) => {
          const id = `fixture-model-${index}`;
          return [id, model(id, name)];
        }));
        openAIModels[OPEN_CODE_MODEL] = { ...model(OPEN_CODE_MODEL, "GPT-6.2 Sol"),
          ...(catalogOnly ? { reasoning: true, reasoning_options: [{ type: "effort", values: ["low", "high"] }] } : {}),
          attachment: true, modalities: { input: ["text", "image", "pdf"], output: ["text"] } };
        const catalog = {
          ...extraProviders,
          openai: { id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], npm: "@ai-sdk/openai", models: openAIModels,
            ...(v2 ? { api: `http://127.0.0.1:${upstream.address().port}/v1` } : {}) },
          ...(catalogRevision !== 3 ? {
            anthropic: { id: "anthropic", name: "Anthropic", env: ["ANTHROPIC_API_KEY"], npm: "@ai-sdk/anthropic", models },
          } : {}),
        };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(catalog));
        return;
      }
      if (v2 && req.method !== "POST") { res.writeHead(404).end(); return; }
      const input = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      if (req.url === "/anthropic/v1/messages") {
        assert.equal(req.headers["x-api-key"], anthropicKey);
        assert.equal(input.model, anthropicModel);
        anthropicRequests += 1;
        anthropicWire.set(anthropicRequests, observeWire(input, input.system ?? [], input.messages));
        const text = `anthropic exact answer ${anthropicRequests}`;
        if (anthropicRequests === 2) {
          assert.ok(JSON.stringify(input.messages).includes(pdfControl), "PDF text fallback reaches the model without native PDF support");
          assert.ok(!input.messages.flatMap(message => message.content).some(part => part?.type === "document"));
        }
        const events = [
          { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant",
            content: [], model: anthropicModel, stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
          { type: "message_stop" },
        ];
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
        return;
      }
      if (v2 && input.input?.some(item => item.role === "developer" && item.content?.startsWith?.("You name conversations"))) {
        return textResponse(res, "title", "Synthetic title");
      }
      assert.equal(req.url, "/v1/responses");
      assert.equal(input.model, OPEN_CODE_MODEL);
      assert.equal(req.headers.authorization, `Bearer ${expectedOpenAIKey}`);
      assert.ok(!(input.tools ?? []).some(tool => ["apply_patch", "bash"].includes(tool.name)));
      if (terminalFailure) {
        const current = JSON.stringify(input.input.findLast(item => item.role === "user"));
        const code = current.includes("fixture-spend-limit") ? spendLimitCode : otherFailureCode;
        const { event } = startResponse(res, ++requests);
        event("error", { error: { code, type: "invalid_request_error",
          message: `Synthetic upstream request refused: Project "${projectId}" cannot use organization ${organizationId}. ${errorUrl} ${errorKey}`,
          param: null },
        response_id: `resp_${requests}`, sequence_number: 2 });
        res.end();
        return;
      }
      const summaryInput = JSON.stringify(input.input);
      if (v2 && summaryInput.includes("## Objective") && summaryInput.includes("## Requirements")) {
        summaryRequests += 1;
        return textResponse(res, "compact-summary", "## Objective\n- Retain the fixture context.");
      }
      if (manualSteer) {
        const id = ++requests;
        const user = JSON.stringify(input.input.filter(item => item.role === "user"));
        if (user.includes(independentPrompt)) {
          if (cancelManualSteer) assert.ok(!user.includes(manualText), "the cancelled inbox input stayed out of the next turn");
          return textResponse(res, id, independentAnswer);
        }
        assert.ok(user.includes(manualRoot));
        const shellOutput = input.input.findLast(item => item.type === "function_call_output");
        if (!shellOutput) {
          const shell = input.tools.find(tool => ["shell", "bash"].includes(tool.name));
          assert.ok(shell, `OpenCode native shell tool is absent: ${input.tools.map(tool => tool.name).join(", ")}`);
          const code = "const fs=require('node:fs');fs.writeFileSync('shell-started',String(Date.now()));"
            + "const tick=setInterval(()=>{if(fs.existsSync('shell-release')){clearInterval(tick);"
            + "fs.writeFileSync('shell-finished',String(Date.now()));console.log('shell finished');}},25);";
          return toolResponse(res, id, shell.name, {
            command: `node -e "${code}"`, workdir: projectRoot,
            description: "Hold the fixture shell until its release file appears",
          }, "Holding native shell");
        }
        const output = JSON.stringify(shellOutput);
        if (!output.includes("shell finished")) t.diagnostic(output.slice(0, 800));
        assert.match(output, /shell finished/u, "native shell must execute the fixture command");
        manualModelAt = Date.now();
        assert.equal(user.split(manualText).length - 1, 1, "the first clarification reaches the next model call once");
        assert.equal(user.split(secondManualText).length - 1, 1, "the second clarification reaches that same call once");
        assert.ok(user.indexOf(manualText) < user.indexOf(secondManualText), "OpenCode preserves inbox order");
        assert.ok(user.includes("fixture attachment body"));
        assert.ok(user.includes("fixture quoted excerpt"));
        await releaseManualAnswer.promise;
        return textResponse(res, id, manualAnswer);
      }
      const id = ++requests;
      const taskHint = () => {
        const instructions = [input.instructions, ...input.input.filter(item =>
          ["developer", "system", "user"].includes(item.role)).map(item => item.content)].flatMap(content =>
          Array.isArray(content) ? content.map(part => part.text) : [content]).join("\n");
        const matches = [...instructions.matchAll(/For this Task turn, use the Task checkout ("(?:[^"\\]|\\.)*")/gu)];
        assert.ok(matches.length, "the native model receives the checkout separately from session Location");
        return JSON.parse(matches.at(-1)[1]);
      };
      const lastUser = input.input.findLastIndex(item => item.role === "user");
      const currentOutput = input.input.slice(lastUser + 1).findLast(item => item.type === "function_call_output");
      if (closeWorktree) {
        const current = JSON.stringify(input.input.findLast(item => item.role === "user"));
        closePrompts.push({ current, context: JSON.stringify(input.input) });
        if (current.includes("stable-start")) {
          if (!currentOutput) {
            const workdir = taskHint();
            managedDirectories.set("stable", workdir);
            const command = `node -e "require('node:fs').appendFileSync('app.txt','stable-start'+String.fromCharCode(10));console.log('edited')"`;
            return toolResponse(res, id, "shell", { command, workdir });
          }
          assert.match(JSON.stringify(currentOutput), /edited/u);
        }
        if (current.includes("ordinary-before-close")) {
          if (!currentOutput) return toolResponse(res, id, "read", {
            path: path.join(managedDirectories.get("stable"), "app.txt"),
          });
          assert.match(JSON.stringify(currentOutput), /external_directory/u);
        }
        const annotation = current.includes("close-fixture-cold-queued")
          ? ':agent-annotation{index="1" batch="close-fixture-cold-queued"} ' : "";
        return textResponse(res, id, `${annotation}Close fixture answer ${id}`);
      }
      if (v2) modelRequestedAt.set(id, Date.now());
      if (v2 && JSON.stringify(input.input.findLast(item => item.role === "user")).includes(terminalPrompt)) {
        await releaseTerminalModel.promise;
        return multipartTextResponse(res, id, ["Commentary before canonical final", terminalAnswer],
          { phases: ["commentary", "final_answer"] });
      }
      openAIWire.set(id, observeWire(input, [input.instructions,
        ...input.input.filter(message => message.role === "system" || message.role === "developer")], input.input));
      const managedProbe = v2 && /native-managed-(existing|new|transfer)/u.exec(
        JSON.stringify(input.input.findLast(item => item.role === "user")));
      if (managedProbe) {
        const label = managedProbe[1];
        const result = currentOutput;
        if (!result) {
          assert.ok(input.tools.some(tool => tool.name === "shell"));
          const program = "const f=require('node:fs');const g=require('node:child_process');"
            + "console.log(g.execSync('git branch --show-current').toString().trim());"
            + `const txt=f.readFileSync('app.txt','utf8');f.writeFileSync('app.txt',txt+'native-${label}\\n');console.log(txt+'native-${label}');`;
          const workdir = taskHint();
          managedDirectories.set(label, workdir);
          return toolResponse(res, id, "shell", { command: `node -e "${program}"`, workdir }, "Managed worktree commentary");
        }
        managedToolOutputs.set(label, JSON.stringify(result));
        return multipartTextResponse(res, id, [
          "Managed worktree commentary before final", `Native worktree answer ${label}`, "Second part of answer",
        ], { phases: ["commentary", "final_answer"] });
      }
      if (id === 6) {
        const parts = input.input.filter(message => message.role === "user").at(-1).content;
        assert.ok(parts.some(part => part.type === "input_image" && part.image_url?.startsWith("data:image/png;base64,")));
        const pdf = parts.find(part => part.type === "input_file" && part.filename === "отчёт.pdf");
        assert.ok(pdf, "the native PDF-capable model receives an actual PDF file");
        const bytes = Buffer.from(pdf.file_data.replace(/^data:application\/pdf;base64,/u, ""), "base64");
        assert.deepEqual(bytes, pdfFixture());
        const scan = parts.find(part => part.type === "input_file" && part.filename === "скан.pdf");
        assert.ok(scan, "the native PDF-capable model receives an image-only PDF");
        assert.deepEqual(Buffer.from(scan.file_data.replace(/^data:application\/pdf;base64,/u, ""), "base64"),
          pdfFixture({ scanned: true }));
        const { extractText } = await import("unpdf");
        const { text } = await extractText(new Uint8Array(bytes), { mergePages: true });
        assert.equal(text, pdfControl);
        const inline = parts.filter(part => part.type === "input_text").map(part => part.text).join("\n");
        assert.match(inline, /Документ Word\s+Жирный текст/u);
        assert.ok(inline.includes("папка.txt") && inline.includes(zipControl));
        assert.ok(inline.includes(textControl));
        assert.equal(attachedPaths.some(file => inline.includes(path.basename(file)) || inline.includes(file)), false);
        return textResponse(res, id, `${text} / Документ Word / ${zipControl}`);
      }
      if (id === 2) assert.match(JSON.stringify(input.input), /desktop first prompt/u);
      if (id === 1) return textResponse(res, id, "desktop first answer", firstDelta.promise);
      if (id === 2) return textResponse(res, id, "desktop second answer");
      if (v2 && id === 3) return textResponse(res, id, "queue predecessor answer", releaseModel.promise);
      if (v2 && id === 4) return textResponse(res, id, "queue successor answer", releaseNextModel.promise);
      if (id === 3) {
        startResponse(res, id);
        held.resolve();
        return;
      }
      await textResponse(res, id, id === 4 ? "desktop after stop answer" : `openai answer ${id}`);
    })().catch(error => {
      t.diagnostic(error.message);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  try {
    await telegram.start();
    await mkdir(projectRoot);
    await mkdir(externalDirectory);
    if (v2) {
      const { initializeTaskGitRepository } = await import("../helpers/task-git-unproven-process.mjs");
      await initializeTaskGitRepository(projectRoot);
    } else {
      assert.equal(spawnSync("git", ["init", "-q"], { cwd: projectRoot, windowsHide: true }).status, 0);
    }
    if (manualSteer) executable = await installHeldShellOpenCode(root, executable);
    const dataDir = path.join(root, "data");
    const failureProfile = "v2-update-fixture";
    const failureBinary = "toolchains/opencode/2.6.3/opencode.exe";
    if (terminalFailure) {
      const binary = path.join(root, failureBinary);
      const profileDirectory = path.join(dataDir, "opencode");
      await mkdir(path.dirname(binary), { recursive: true });
      await mkdir(path.join(profileDirectory, failureProfile), { recursive: true });
      await copyFile(executable, binary);
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(binary)) digest.update(chunk);
      await writeFile(path.join(profileDirectory, "managed-release.json"), JSON.stringify({
        profile: failureProfile, version: "2.6.3", executableSha256: digest.digest("hex"),
      }));
    }
    const configFile = path.join(root, "config.json");
    const portProbe = createTcpServer();
    portProbe.listen(0, "127.0.0.1");
    await once(portProbe, "listening");
    const webPort = portProbe.address().port;
    await new Promise((resolve, reject) => portProbe.close(error => error ? reject(error) : resolve()));
    const webOrigin = `http://127.0.0.1:${webPort}`;
    await writeFile(configFile, JSON.stringify({
      components: { telegram: true, miniApp: true, androidApp: false, codexContextCleanup: false },
      telegramBotToken: "123:test-token", telegramApiBaseUrl: telegram.baseUrl,
      allowedUserIds: [USER_ID], allowedChatIds: [CHAT_ID],
      miniApp: { host: "127.0.0.1", port: webPort, quickTunnel: { enabled: false }, worker: { enabled: false } },
      provider: "codex", projectRoot, dataDir,
      openCode: { enabled: true, executable: terminalFailure ? failureBinary : executable,
        workingDirectory: path.join(root, "legacy-pilot") },
      codexExecutable: process.execPath,
      codexExecutableArgs: [path.join(app, "e2e/fake-codex-app-server.mjs"), "--state", path.join(root, "fake-codex.json")],
      codexExecutableAutoUpdate: false, createInitialThreadOnStartup: false,
      codexRolloutContext: { enabled: false }, codexRateLimitPolling: false, claudeRateLimitPolling: false,
      diagnostics: { sentry: { enabled: false, dsn: "" } },
    }));
    if (manualSteer) {
      const config = JSON.parse(await readFile(configFile, "utf8"));
      config.openCode.allowTools = true;
      await writeFile(configFile, JSON.stringify(config));
    }
    const steerProof = path.join(root, "steer-inbox-proof");
    const manualSteerProof = path.join(root, "manual-steer-proof.jsonl");
    const idleProof = path.join(root, "queue-idle-proof.json");
    const releaseProjection = path.join(root, "release-queue-projection");
    const queueAdmissionProof = path.join(root, "queue-admission-proof.json");
    const closeQueueGate = path.join(root, "close-queue-gate");
    const closeMoveProof = path.join(root, "close-move-proof.jsonl");
    const closePromptProof = path.join(root, "close-prompt-proof.jsonl");
    const closeMoveBehavior = path.join(root, "close-move-behavior");
    const preload = path.join(root, "endpoint-fixture.mjs");
    const catalogGate = path.join(root, "catalog-gate");
    const catalogAttempts = path.join(root, "catalog-attempts");
    const vendor = pathToFileURL(path.join(app, "src/providers/opencode/opencode-server.mjs")).href;
    const bootstrap = pathToFileURL(path.join(app, "src/composition/agent-hub-bootstrap-composition.mjs")).href;
    const delivery = pathToFileURL(path.join(app, "src/application/turn-end-delivery-service.mjs")).href;
    const entry = pathToFileURL(path.join(app, "agent-hub-server.mjs")).href;
    const historyStore = pathToFileURL(path.join(app, "src/infrastructure/persistence/task-sync-store.mjs")).href;
    const runCoordinator = pathToFileURL(path.join(app, "src/application/run-coordinator.mjs")).href;
    const deferredController = pathToFileURL(path.join(app, "src/application/deferred-input-controller.mjs")).href;
    const mutationQueue = pathToFileURL(path.join(app, "src/infrastructure/persistence/async-sqlite-mutation-queue.mjs")).href;
    const journalService = pathToFileURL(path.join(app, "src/application/run-journal-service.mjs")).href;
    const modelsURL = `http://127.0.0.1:${upstream.address().port}`;
    const baseURL = `${modelsURL}/v1`;
    const historyHeld = path.join(root, "terminal-history-held");
    const historyReleased = path.join(root, "terminal-history-released");
    const journalRecovered = path.join(root, "terminal-journal-recovered");
    await writeFile(preload, `
      import { mock } from "node:test";
      import { appendFile, readFile, stat, writeFile } from "node:fs/promises";
      import { setTimeout as delay } from "node:timers/promises";
      const module = await import(${JSON.stringify(vendor)});
      const { TurnEndDeliveryService } = await import(${JSON.stringify(delivery)});
      if (process.env.OPENCODE_FIXTURE_LAZY_CATALOG) {
        const bootstrap = await import(${JSON.stringify(bootstrap)});
        mock.module(${JSON.stringify(bootstrap)}, { exports: {
          ...bootstrap,
          createAgentHubBootstrapComposition: options =>
            bootstrap.createAgentHubBootstrapComposition({ ...options, warmOpenCodeCatalog: undefined }),
        } });
      }
      let nativeConnections = 0;
      let nativeConnection;
      let directory;
      const deliverOutbox = TurnEndDeliveryService.prototype.deliverOutbox;
      mock.method(TurnEndDeliveryService.prototype, "deliverOutbox", async function (item, options) {
        if (item?.payload?.history?.clientUserMessageId === ${JSON.stringify(queuePredecessor)}) {
          const native = await nativeConnection.request("/api/session/active", { directory });
          await writeFile(${JSON.stringify(idleProof)}, JSON.stringify({
            observedAtMs: Date.now(), state: native.data?.[item.threadId]?.type ?? "idle",
          }));
          const deadline = Date.now() + 7000;
          while (Date.now() < deadline && !await stat(${JSON.stringify(releaseProjection)}).catch(() => null)) {
            await delay(25);
          }
        }
        return deliverOutbox.call(this, item, options);
      });
      mock.module(${JSON.stringify(vendor)}, { exports: {
        ...module,
        OpenCodeServer: class extends module.OpenCodeServer {
          constructor(options) {
            super({ ...options, baseURL: ${JSON.stringify(baseURL)}, modelsURL: ${JSON.stringify(modelsURL)},
              providerEndpoints: { anthropic: ${JSON.stringify(`http://127.0.0.1:${upstream.address().port}/anthropic/v1`)} } });
          }
          async connect() {
            const connection = await super.connect();
            if (!connection.v2 || connection.recordsFixtureSteer) return connection;
            nativeConnection = connection;
            connection.recordsFixtureSteer = true;
            const connectionNumber = ++nativeConnections;
            const request = connection.request;
            let lostMoveRoute;
            let lateMove;
            connection.request = async (endpoint, options) => {
              if (${catalogOnly} && endpoint === "/api/model") {
                await appendFile(${JSON.stringify(catalogAttempts)}, connectionNumber + "\\n");
                const readGate = () => readFile(${JSON.stringify(catalogGate)}, "utf8").catch(() => "");
                let mode;
                while ((mode = await readGate()) === "hold") {
                  await delay(20, undefined, { signal: connection.lifetime });
                }
                if (mode === "fail") throw Object.assign(new Error("OpenCode HTTP 503"), { status: 503 });
              }
               if (${closeWorktree} && endpoint === "/api/session/active") {
                 const blocked = await readFile(${JSON.stringify(closeQueueGate)}, "utf8").catch(() => "");
                 if (blocked && blocked.toLowerCase() === options.directory?.toLowerCase()) {
                   throw new Error("Fixture: hold the exact owned queue before provider dispatch");
                 }
               }
               if (${closeWorktree} && endpoint === lostMoveRoute && !options.method) {
                 throw Object.assign(new Error("Fixture: hold move readback until Hub restarts"), { code: "ECONNRESET" });
               }
               if (lateMove && endpoint === lateMove.route + "/inbox") {
                 // First reconcile while the old location is still known and its move is pending.
                 if (!lateMove.seenInbox) {
                   lateMove.seenInbox = true;
                   return { data: [{ type: "move" }] };
                 }
                 // The original takes effect after reading the old location but
                 // before the inbox is observed empty.
                 const retained = lateMove;
                 lateMove = null;
                 await request(retained.route + "/move", retained.options);
               }
               const behavior = ${closeWorktree} ? await readFile(${JSON.stringify(closeMoveBehavior)}, "utf8").catch(() => "") : "";
               if (behavior === "replace:" + endpoint && options.directory === ${JSON.stringify(projectRoot)}) {
                 throw Object.assign(new Error("Fixture: hold recovery until the closed repository is replaced"), { code: "ECONNRESET" });
               }
               const moving = ${closeWorktree} && endpoint.endsWith("/move");
               if (moving) {
                 await appendFile(${JSON.stringify(closeMoveProof)}, JSON.stringify({ endpoint, directory: options.directory }) + "\\n");
                 if (behavior === "late" && !lateMove) {
                   lateMove = { route: endpoint.slice(0, -5), options: { ...options, signal: undefined } };
                   throw Object.assign(new Error("Fixture: move reply lost before applying the accepted operation"), { code: "ECONNRESET" });
                 }
               }
               const ordinaryPrompt = endpoint.endsWith("/prompt") && options.body?.resume !== false;
               if (${closeWorktree} && ordinaryPrompt) {
                 await appendFile(${JSON.stringify(closePromptProof)}, JSON.stringify({
                   endpoint, id: options.body.id, directory: options.directory,
                 }) + "\\n");
               }
              const queuePrompt = ordinaryPrompt && options.body?.text === ${JSON.stringify(queueCommand)};
              const recordQueuePrompt = (phase, id) => appendFile(${JSON.stringify(queueAdmissionProof)},
                JSON.stringify({ phase, id, at: Date.now() }) + ${JSON.stringify("\n")});
              if (queuePrompt) await recordQueuePrompt("request", options.body.id);
                if (${manualSteer} && endpoint.endsWith("/prompt") && options.body?.resume === false) {
                  while (!await stat(${JSON.stringify(manualSteerSend)}).catch(() => null)) {
                    await delay(20, undefined, { signal: connection.lifetime });
                  }
                }
                const value = await request(endpoint, options);
               if (moving && behavior === "cold") {
                 lostMoveRoute = endpoint.slice(0, -5);
                 await writeFile(${JSON.stringify(closeMoveBehavior)}, "cold-applied");
                 throw Object.assign(new Error("Fixture: OpenCode moved the session but the reply was lost"), { code: "ECONNRESET" });
               }
              if (ordinaryPrompt) directory = options.directory;
              if (queuePrompt) await recordQueuePrompt("accepted", value?.data?.id);
              if (endpoint.endsWith("/prompt") && options.body?.resume === false) {
                await writeFile(${JSON.stringify(steerProof)}, String(value?.data?.id ?? ""));
                if (${manualSteer}) {
                  const id = value?.data?.id;
                  const receiptAt = Date.now();
                  const route = endpoint.slice(0, -"/prompt".length);
                  const { data } = await request(route + "/inbox", { directory: options.directory });
                  const native = await request(route + "/message/" + id, { directory: options.directory })
                    .then(result => result.data?.id === id, error => { if (error.status === 404) return false; throw error; });
                  await appendFile(${JSON.stringify(manualSteerProof)}, JSON.stringify({
                    id, receiptAt, inInbox: data.some(entry => entry.id === id), inHistory: native,
                  }) + "\\n");
                }
              }
              return value;
            };
            return connection;
          }
        },
      }});
      process.on("message", async request => {
        if (request !== "shutdown") return;
        const { shutdownAgentHub } = await import(${JSON.stringify(entry)});
        await shutdownAgentHub("opencode-test");
        process.disconnect();
      });
      if (${manualSteer && !cancelManualSteer}) {
        const { RunCoordinator } = await import(${JSON.stringify(runCoordinator)});
        const readOccupancy = RunCoordinator.prototype.deferredOccupancy;
        let held = false;
        mock.method(RunCoordinator.prototype, "deferredOccupancy", async function (target, ...args) {
          const result = await readOccupancy.call(this, target, ...args);
          const expected = await readFile(${JSON.stringify(manualEligibilityTarget)}, "utf8").catch(() => "");
          if (!held && target.threadId === expected && result.waitReason === "task-running") {
            held = true;
            await writeFile(${JSON.stringify(manualEligibilityStarted)}, String(Date.now()));
            while (!await stat(${JSON.stringify(manualEligibilityRelease)}).catch(() => null)) await delay(20);
          }
          return result;
        });
        const { DeferredInputController } = await import(${JSON.stringify(deferredController)});
        const finishSteer = DeferredInputController.prototype.finishSteer;
        mock.method(DeferredInputController.prototype, "finishSteer", async function (item, steered) {
          if ([${JSON.stringify(manualClient)}, ${JSON.stringify(secondManualClient)}].includes(item.clientUserMessageId)) {
            while (!await stat(${JSON.stringify(manualRetireRelease)}).catch(() => null)) await delay(20);
          }
          return finishSteer.call(this, item, steered);
        });
      }
      if (${cancelManualSteer}) {
        const { DeferredInputController } = await import(${JSON.stringify(deferredController)});
        const traceStep = DeferredInputController.prototype.traceAdmissionStep;
        mock.method(DeferredInputController.prototype, "traceAdmissionStep", function (item, stage, operation, metadata) {
          if (stage !== "deferred-wait-reason-persist" || item.clientUserMessageId !== ${JSON.stringify(manualClient)}) {
            return traceStep.call(this, item, stage, operation, metadata);
          }
          return traceStep.call(this, item, stage, async () => {
            await writeFile(${JSON.stringify(manualEligibilityStarted)}, String(Date.now()));
            while (!await stat(${JSON.stringify(manualEligibilityRelease)}).catch(() => null)) await delay(20);
            return operation();
          }, metadata);
        });
      }
      const { LocalTaskSyncStore } = await import(${JSON.stringify(historyStore)});
      const { AsyncSqliteMutationQueue } = await import(${JSON.stringify(mutationQueue)});
      const { RunJournalService } = await import(${JSON.stringify(journalService)});
      const terminalPrompt = ${JSON.stringify(terminalPrompt)};
      const historyHeld = ${JSON.stringify(historyHeld)};
      const historyReleased = ${JSON.stringify(historyReleased)};
      const journalRecovered = ${JSON.stringify(journalRecovered)};
      let enqueuingFixtureHistory = false;
      let heldHistoryOnce = false;
      const recordHistory = LocalTaskSyncStore.prototype.recordHistory;
      mock.method(LocalTaskSyncStore.prototype, "recordHistory", function (run, history, snapshot, ...rest) {
        enqueuingFixtureHistory = snapshot?.active === false && snapshot.terminalRevision > 0
          && run.promptPreview === terminalPrompt && !heldHistoryOnce;
        try { return recordHistory.call(this, run, history, snapshot, ...rest); }
        finally { enqueuingFixtureHistory = false; }
      });
      const enqueue = AsyncSqliteMutationQueue.prototype.run;
      mock.method(AsyncSqliteMutationQueue.prototype, "run", function (operation, options) {
        if (enqueuingFixtureHistory) {
          heldHistoryOnce = true;
          void enqueue.call(this, async () => {
            await writeFile(historyHeld, "");
            const deadline = Date.now() + 12_000;
            while (Date.now() < deadline && !await stat(historyReleased).catch(() => null)) await delay(25);
          }, { requestId: "fixture-preceding-history-write" });
        }
        return enqueue.call(this, operation, options);
      });
      const projectTurn = RunJournalService.prototype.projectTurn;
      mock.method(RunJournalService.prototype, "projectTurn", async function (completion, options) {
        if (completion.prompt === terminalPrompt && !await stat(journalRecovered).catch(() => null)) {
          throw new Error("fixture journal unavailable until restart");
        }
        return projectTurn.call(this, completion, options);
      });
    `);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(PATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|PATHEXT|COMSPEC|OS|TEMP|TMP|USERDOMAIN|USERNAME|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES)$/iu.test(name)));
    Object.assign(env, {
      AGENT_HUB_CONFIG: configFile, AGENT_HUB_RUNTIME_ROOT: root, AGENT_HUB_ISOLATED_ACCEPTANCE: "1",
      AGENT_HUB_RELEASE_ID: "opencode-desktop-fixture",
      ...(terminalFailure ? { AGENT_HUB_OPENCODE_API_KEY: initialOpenAIKey } : {}),
      USERPROFILE: path.join(root, "profile"),
      APPDATA: path.join(root, "profile", "roaming"), LOCALAPPDATA: path.join(root, "profile", "local"),
    });
    if (manualSteer) env.AGENT_HUB_OPENCODE_API_KEY = initialOpenAIKey;
    const cache = path.join(dataDir, "opencode", "cache");
    const catalogFile = path.join(cache, "opencode", `models-${createHash("sha1").update(modelsURL).digest("hex")}.json`);
    const refreshVendorCache = async () => {
      const before = catalogRequests;
      const profile = path.join(root, "catalog-fixture");
      const child = spawn(executable, ["models", "--refresh"], {
        cwd: projectRoot, windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
        env: { ...env, USERPROFILE: profile, XDG_CACHE_HOME: cache,
          XDG_DATA_HOME: path.join(profile, "data"), XDG_CONFIG_HOME: path.join(profile, "config"),
          XDG_STATE_HOME: path.join(profile, "state"), OPENCODE_MODELS_URL: modelsURL,
          OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
          OPENCODE_DISABLE_EXTERNAL_SKILLS: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1" },
      });
      const stderr = Array.fromAsync(child.stderr);
      const [exit] = await once(child, "close");
      assert.equal(exit, 0, Buffer.concat(await stderr).toString("utf8"));
      assert.ok(catalogRequests > before, "the official refresh fetched the isolated catalog");
    };
    const startHub = () => owner.start(() => spawn(process.execPath, [
      "--experimental-test-module-mocks", "--import", pathToFileURL(preload).href, path.join(app, "agent-hub-main.mjs"),
    ], { cwd: app, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"] }));
    const control = (action, params = {}) => callDesktopControl(action, params, { runtimeRoot: root, timeoutMs: 12_000 });
    const waitReady = () => waitFor(async () => owner.child?.exitCode !== null || (await control("runtime-health")).ready,
      "isolated Hub Ready", 22_000).then(() => assert.equal(owner.child?.exitCode, null));
    const stopHub = async () => {
      owner.child.send("shutdown");
      await waitFor(() => !owner.child?.connected, "OpenCode Hub shutdown", 8_000);
      await owner.stop();
    };
    if (!v2) await refreshVendorCache();
    startHub();
    await waitReady();
    browser = await launchBrowser();
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(12_000);
    if (v2) await page.addInitScript((origin) => {
      if (location.origin === origin && window === window.top) {
        localStorage.setItem("agent-hub.ready-read-mode", "manual");
      }
    }, webOrigin);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const account = page.locator("[data-opencode-account]");
    const accountSummary = account.locator("[data-opencode-saved-summary]");
    const providerDialog = page.getByRole("dialog", { name: "API-провайдеры OpenCode", exact: true });
    const savedProviders = providerDialog.locator("[data-opencode-saved-list]");
    const providerSearch = providerDialog.getByRole("searchbox", { name: "Поиск по названию или ID" });
    const providerResults = providerDialog.locator("[data-opencode-provider-results]");
    const keyInput = providerDialog.locator("[data-opencode-key]");
    const openHubPage = async () => {
      const secret = (await readFile(path.join(root, "local-web.secret"), "utf8")).trim();
      await page.goto("about:blank");
      await page.goto(localWebAccessUrl(webOrigin, secret));
      await page.evaluate(() => window.AgentHubLocalSessionReady);
    };
    const openAccounts = async () => {
      await page.locator('[data-view-button="server"]').click();
      await account.waitFor();
      assert.equal(await account.evaluate(node => node.nextElementSibling.hasAttribute("data-github-account")), true);
    };
    const openProviderDialog = async () => {
      if (!(await account.evaluate(node => node.open))) await account.locator("summary").click();
      await account.getByRole("button", { name: "API-провайдеры" }).click();
      await providerDialog.waitFor();
      await providerSearch.waitFor();
    };
    const closeProviderDialog = async () => {
      await providerDialog.getByRole("button", { name: "Закрыть", exact: true }).click();
      await providerDialog.waitFor({ state: "hidden" });
    };
    const saveKey = async (provider, key, replace = false) => {
      if (!replace) await providerSearch.fill(provider);
      await (replace ? savedProviders : providerResults).getByRole("button", { name: provider, exact: true }).click();
      await providerDialog.getByLabel(`API-ключ ${provider}`, { exact: true }).fill(key);
      await providerDialog.getByRole("button", { name: `${replace ? "Заменить" : "Сохранить"} ключ ${provider}`, exact: true }).click();
      await providerDialog.getByRole("status").filter({ hasText: "Ключ сохранён" }).waitFor();
      await accountSummary.getByText(provider, { exact: true }).waitFor({ state: "attached" });
      await savedProviders.getByRole("button", { name: provider, exact: true }).waitFor();
      assert.equal(await keyInput.inputValue(), "");
    };
    const sendAndProve = async (target, id, answer, attachments = []) => {
      await control("send-message", { ...target, clientUserMessageId: id, text: id, attachments });
      await waitFor(async () => (await control("task-history", { ...target, limit: 10 })).items
        .some(item => item.completed && item.messages.some(message => message.role === "agent" && message.text === answer)),
      answer, 20_000);
    };
    await openHubPage();
    if (manualSteer) {
      const { createdWorkspace } = await control("create-workspace", {
        name: "OpenCode manual steer", settings: { workingDirectory: projectRoot },
      });
      const workspaceId = createdWorkspace.workspace.id;
      const { createdTask } = await control("new-task", { provider: "opencode", workspaceId });
      return await verifyManualSteer(createdTask, workspaceId);
    }
    assert.match(await page.title(), /Agent Hub/u);
    if (!terminalFailure) {
      const accountRead = page.waitForRequest(request => new URL(request.url()).pathname === "/api/control"
        && request.method() === "POST" && request.postDataJSON()?.action === "opencode-credentials"
        && request.postDataJSON()?.params?.view === "saved");
      await openAccounts();
      await accountSummary.getByText("Ключи пока не добавлены").waitFor();
      assert.equal(await account.locator("input").count(), 0);
      const catalogRead = page.waitForRequest(request => new URL(request.url()).pathname === "/api/control"
        && request.method() === "POST" && request.postDataJSON()?.action === "opencode-credentials"
        && request.postDataJSON()?.params?.view === "catalog");
      await openProviderDialog();
      const [savedTraceId, catalogTraceId] = (await Promise.all([accountRead, catalogRead]))
        .map(request => request.postDataJSON().params.clientTraceId);
      const accountTrace = new DatabaseSync(path.join(dataDir, "command-traces.sqlite"), { readOnly: true });
      try {
        const readSpans = accountTrace.prepare("SELECT stage, outcome, monotonic_duration_ms AS ms, metadata_json AS metadata"
          + " FROM command_trace_spans WHERE command_id = ? ORDER BY sequence");
        const measured = await waitFor(() => {
          const saved = readSpans.all(savedTraceId).filter(span => span.outcome === "succeeded");
          const catalog = readSpans.all(catalogTraceId).filter(span => span.outcome === "succeeded");
          const joined = catalog.find(span => span.stage === "opencode-account-catalog-join");
          const native = joined
            ? readSpans.all(JSON.parse(joined.metadata).requestTraceId).filter(span => span.outcome === "succeeded")
            : catalog;
          const savedStages = new Set(saved.map(span => span.stage));
          const catalogStages = new Set(catalog.map(span => span.stage));
          return ["opencode-account-vault", "opencode-account-budget", "response-send"]
            .every(stage => savedStages.has(stage))
            && ["opencode-account-connect", "opencode-catalog-attempt"].every(stage => native.some(span => span.stage === stage))
            && catalogStages.has("response-send")
            && catalog.some(span => span.stage === "ui-render"
              && JSON.parse(span.metadata).action === "opencode-account-catalog-paint")
            && { saved, catalog };
        }, "saved account and native catalog traces through first paint", 12_000);
        t.diagnostic(JSON.stringify({ savedTraceId, catalogTraceId, stages: Object.fromEntries(
          Object.entries(measured).map(([key, spans]) => [key, spans.map(({ stage, ms, metadata }) =>
            [stage, ms, JSON.parse(metadata).action])]),
        ) }));
      } finally { accountTrace.close(); }
      if (!v2) {
        assert.equal(await keyInput.isVisible(), false);
        await providerSearch.fill("FIXTURE-VENDOR-80");
        await providerResults.getByRole("button", { name: "Synthetic Catalog Provider 80", exact: true }).waitFor();
        assert.equal(await providerResults.getByRole("button").count(), 1);
        await providerSearch.fill("synthetic catalog provider 81");
        await providerResults.getByRole("button", { name: "Synthetic Catalog Provider 81", exact: true }).waitFor();
        await providerSearch.fill("no-such-provider-fixture");
        await providerResults.getByText("Провайдеры не найдены").waitFor();
      }
      await saveKey("OpenAI", initialOpenAIKey);
      await closeProviderDialog();
    }
    const { createdWorkspace } = await control("create-workspace", {
      name: "OpenCode folder inheritance", settings: { workingDirectory: projectRoot },
    });
    const workspaceId = createdWorkspace.workspace.id;
    await control("update-global-pre-turn-instructions", { content: globalRule });
    await control("update-workspace-rules", { workspaceId, content: workspaceRule });
    const tasks = await control("new-task", { provider: "opencode", workspaceId });
    assert.equal(tasks.createdTask.projectRoot, projectRoot);
    assert.equal(tasks.settings.openCodeEnabled, true);
    const { provider, streamId, threadId } = tasks.createdTask;
    assert.equal(provider, "opencode");
    assert.ok(streamId && threadId);
    async function verifyManualSteer({ provider, streamId, threadId }, workspaceId) {
      const ref = { provider, streamId, threadId };
      const other = (await control("new-task", { provider, workspaceId })).createdTask;
      const otherRef = { provider, streamId: other.streamId, threadId: other.threadId };
      await control("send-message", { ...ref, clientUserMessageId: "manual-steer-original", text: manualRoot });
      const heldAt = Number(await waitFor(() => readFile(shellStarted, "utf8").catch(() => ""), "native shell started"));
      const active = await waitFor(async () => {
        const board = await control("snapshot");
        return board.tasks.find(task => task.threadId === threadId)?.run;
      }, "original Hub run");
      const attachmentRoot = path.join(root, "attachments");
      await mkdir(attachmentRoot, { recursive: true });
      const file = path.join(attachmentRoot, createAttachmentStorageName("steer-fixture.txt"));
      await writeFile(file, "fixture attachment body");
      if (!cancelManualSteer) await writeFile(manualEligibilityTarget, threadId);
      const responseAnnotations = [{ text: "fixture quoted excerpt", annotation: "check this quote" }];
      const text = `# Response annotations:\n<response-annotations>\n${JSON.stringify(responseAnnotations)}`
        + `\n</response-annotations>\n\n## My request:\n${manualText}`;
      const queued = await control("send-message", { ...ref, clientUserMessageId: manualClient, text,
        displayText: manualText, responseAnnotations, responseAnnotationRequest: manualText,
        attachments: [file], followUpMode: "queue" });
      assert.equal(queued.queued, true);
      const tab = id => page.locator(`[data-stream-tab-id="${id}"]:visible`);
      await page.locator('[data-view-button="chat"]').click();
      await page.locator(`[data-workspace-select="${workspaceId}"]:visible`).click();
      await tab(streamId).click();
      const row = page.locator(`.queue-item[data-queue-id="${queued.id}"]`);
      const action = row.getByRole("button", { name: "В текущий ход" });
      await action.waitFor();
      const eligibilityHeldAt = Number(await waitFor(
        () => readFile(manualEligibilityStarted, "utf8").catch(() => ""),
        cancelManualSteer ? "saving the background wait reason" : "background eligibility still reading"));
      await page.evaluate(id => {
        const applyQueue = window.AgentHub.setQueue;
        window.AgentHub.setQueue = function (taskId, entries) {
          const result = applyQueue.call(this, taskId, entries);
          for (const entry of entries ?? []) {
            if (entry.id === id) document.documentElement.dataset.fixtureSteerWait = entry.waitReason ?? "";
          }
          return result;
        };
      }, queued.id);
      const expectQuietQueue = async reason => {
        await page.waitForFunction(value => document.documentElement.dataset.fixtureSteerWait === value, reason);
        await row.getByText(manualText, { exact: true }).waitFor();
        assert.equal(await row.locator(".queue-status").count(), 0);
        assert.equal(await page.getByText("Hub сохранил уточнение для текущего хода.", { exact: true }).count(), 0);
        assert.equal(await page.getByText("OpenCode принял уточнение в очередь текущего хода.", { exact: true }).count(), 0);
      };
      const attempts = [];
      const observeControl = request => {
        if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/control") return;
        const payload = request.postDataJSON();
        const { action, id, clientUserMessageId } = payload?.params ?? {};
        if (payload?.action === "deferred-input" || action === "steer") {
          attempts.push({ action, id, clientUserMessageId });
        }
      };
      page.on("request", observeControl);
      const clickedAt = Date.now();
      const [wire] = await Promise.all([
        page.waitForRequest(value => value.method() === "POST" && new URL(value.url()).pathname === "/api/control"
          && value.postDataJSON()?.params?.id === queued.id && value.postDataJSON()?.params?.action === "steer"),
        action.click({ timeout: 8_000 }),
      ]).catch(async error => {
        const { tasks, deferredInputs } = await control("snapshot");
        const run = tasks.find(task => task.threadId === threadId)?.run;
        const input = deferredInputs.find(item => item.id === queued.id);
        t.diagnostic(JSON.stringify({ attempts, clickedAt, turnId: run?.turnId, waitReason: input?.waitReason,
          state: input?.state, finished: Boolean(await readFile(shellFinished, "utf8").catch(() => null)) }));
        throw error;
      }).finally(() => page.off("request", observeControl));
      const acknowledged = await wire.response();
      const ackAt = Date.now();
      const payload = await acknowledged.json();
      if (!acknowledged.ok()) t.diagnostic(JSON.stringify({ clickedAt, ackAt, status: acknowledged.status() }));
      assert.equal(acknowledged.ok(), true, payload.error);
      assert.equal(payload.result?.steerPending, true, "HTTP acknowledges storage without claiming native delivery");
      await expectQuietQueue("provider-steer-scheduled");
      await writeFile(manualSteerSend, "");
      const native = await waitFor(async () => {
        const evidence = await readFile(manualSteerProof, "utf8").catch(() => "");
        return evidence && JSON.parse(evidence.trim().split("\n")[0]);
      }, "OpenCode inbox receipt while shell is held");
      assert.equal(native.inInbox, true);
      assert.equal(native.inHistory, false);
      const steerCard = (id, state) => page.locator(
        `:is([data-chat-log], [data-live-turn-layout]) [data-role="user"][data-item-id="${id}"]${state}:visible`,
      );
      const waiting = id => steerCard(id, '[data-delivery-state="awaiting-application"]');
      const applied = id => steerCard(id, ':not([data-delivery-state="awaiting-application"])');
      const firstWaiting = waiting(native.id);
      await firstWaiting.waitFor({ timeout: 5000 });
      const inboxPaintAt = Date.now();
      await row.waitFor({ state: "detached" });
      await firstWaiting.getByText("Ждёт применения", { exact: true }).waitFor();
      await firstWaiting.getByText("fixture quoted excerpt", { exact: true }).waitFor();
      await firstWaiting.getByText("steer-fixture.txt", { exact: true }).waitFor();
      assert.equal(await applied(native.id).count(), 0);
      const firstMessageKey = await firstWaiting.getAttribute("data-message-key");
      assert.ok(firstMessageKey);
      const eligibilityReleaseAt = Date.now();
      await writeFile(manualEligibilityRelease, "");
      const repeat = await control("deferred-input", { id: queued.id, action: "steer", clientUserMessageId: manualClient });
      assert.equal(repeat.steerPending, true);
      if (cancelManualSteer) {
        const stopped = await control("cancel-run", ref);
        assert.equal(stopped.stopRequested, true);
        const history = () => control("task-history", { ...ref, limit: 10 });
        await waitFor(async () => (await history()).items.find(turn => turn.id === active.turnId && turn.status === "aborted"),
          "native terminal for the original turn");
        await row.getByRole("button", { name: "После хода" }).waitFor();
        assert.equal(await firstWaiting.count(), 0);
        assert.equal(await applied(native.id).count(), 0);
        assert.equal(await row.getByRole("button", { name: "В текущий ход" }).count(), 0);
        await sendAndProve(ref, independentPrompt, independentAnswer);
        assert.equal(requests, 2, "the original and the separately requested new turn reached the model");
        assert.equal((await readFile(manualSteerProof, "utf8")).trim().split("\n").length, 1);
        const database = new DatabaseSync(path.join(dataDir, "opencode", heldShellProfile, "data/opencode/opencode.db"),
          { readOnly: true });
        try {
          assert.equal(database.prepare("SELECT id FROM session_inbox WHERE session_id=? AND id=?").get(threadId, native.id), undefined);
          assert.equal(database.prepare("SELECT id FROM session_message WHERE session_id=? AND id=?").get(threadId, native.id), undefined);
        } finally { database.close(); }
        const declined = (await control("snapshot")).deferredInputs.find(item => item.id === queued.id);
        assert.equal(declined.state, "pending");
        assert.equal(declined.clientUserMessageId, manualClient);
        assert.deepEqual(errors, []);
        t.diagnostic(JSON.stringify({ clientId: manualClient, threadId, runId: active.id, turnId: active.turnId,
          nativeId: native.id, waitSaveHeldAt: eligibilityHeldAt, clickedAt, ackAt, inboxPaintAt,
          waitSaveReleaseAt: eligibilityReleaseAt, originalStatus: "aborted", inboxRemoved: true, nextTurnAnswered: true }));
        return;
      }
      const sourceAddress = { provider, threadId, turnId: active.turnId, itemId: active.turnId, role: "user" };
      const sourceHash = `sha256:${createHash("sha256").update(manualRoot).digest("hex")}`;
      const secondAnnotations = [{ text: manualRoot, annotation: "Keep the link to the original input",
        source: { ...sourceAddress, version: 1, messageKey: responseAnnotationSourceMessageKey(sourceAddress),
          surfaceKind: "message-body", surfaceIndex: 0, start: 0, end: manualRoot.length,
          contentHash: sourceHash, surfaceHash: sourceHash, selectionHash: sourceHash } }];
      const secondText = `# Response annotations:\n<response-annotations>\n${JSON.stringify(secondAnnotations)}`
        + `\n</response-annotations>\n\n## My request:\n${secondManualText}`;
      let omittedSecondReceipt = false;
      await page.route("**/api/control", async route => {
        if (route.request().method() !== "POST"
          || !["snapshot", "open-task"].includes(route.request().postDataJSON()?.action)) return route.continue();
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        const json = await response.json();
        const withoutSecond = rows => rows.filter(row => {
          if (row.clientUserMessageId !== secondManualClient) return true;
          omittedSecondReceipt = true;
          return false;
        });
        for (const snapshot of [json.result, json.result?.snapshot]) {
          if (Array.isArray(snapshot?.messageReceipts)) snapshot.messageReceipts = withoutSecond(snapshot.messageReceipts);
          const delta = snapshot?.collectionDeltas?.messageReceipts;
          if (Array.isArray(delta?.reset)) delta.reset = withoutSecond(delta.reset);
          if (Array.isArray(delta?.upserts)) delta.upserts = withoutSecond(delta.upserts);
          if (Array.isArray(delta?.order)) delta.order = delta.order.filter(key =>
            key !== [provider, threadId, secondManualClient].join("\0"));
        }
        return route.fulfill({ response, json });
      });
      const second = await control("send-message", { ...ref, clientUserMessageId: secondManualClient,
        text: secondText, displayText: secondManualText, responseAnnotations: secondAnnotations,
        responseAnnotationRequest: secondManualText, followUpMode: "queue" });
      assert.equal(second.queued, true);
      const secondRow = page.locator(`.queue-item[data-queue-id="${second.id}"]`);
      const secondAction = secondRow.getByRole("button", { name: "В текущий ход" });
      await secondAction.waitFor();
      const secondClickedAt = Date.now();
      const [secondAck] = await Promise.all([
        page.waitForResponse(response => response.request().method() === "POST"
          && new URL(response.url()).pathname === "/api/control"
          && response.request().postDataJSON()?.params?.id === second.id
          && response.request().postDataJSON()?.params?.action === "steer"),
        secondAction.click(),
      ]);
      const secondAckAt = Date.now();
      assert.equal((await secondAck.json()).result?.steerPending, true);
      const secondNative = await waitFor(async () => {
        const lines = (await readFile(manualSteerProof, "utf8")).trim().split("\n");
        return lines.length >= 2 && JSON.parse(lines[1]);
      }, "second OpenCode inbox receipt before the shell is released", 4_000);
      assert.notEqual(secondNative.id, native.id);
      assert.equal(secondNative.inInbox, true);
      assert.equal(secondNative.inHistory, false);
      const secondWaiting = waiting(secondNative.id);
      await secondWaiting.waitFor({ timeout: 5000 });
      const secondInboxPaintAt = Date.now();
      assert.equal(omittedSecondReceipt, true, "the browser must render outside its recent receipt window");
      const secondQuote = secondWaiting.locator("[data-response-annotation-source]");
      assert.equal(await secondQuote.count(), 1, "the first waiting frame must contain the original quote link");
      assert.equal(await secondQuote.locator(".msg-annotation-quote").textContent(), manualRoot);
      assert.match(await secondWaiting.innerText(), /Also apply the second queued clarification/u);
      const secondInbox = (await control("snapshot")).deferredInputs.find(item => item.id === second.id);
      assert.deepEqual(secondInbox.steerInbox.responseAnnotations, secondAnnotations);
      assert.equal(secondInbox.steerInbox.responseAnnotationRequest, secondManualText);
      assert.deepEqual(secondInbox.attachments, []);
      await secondRow.waitFor({ state: "detached" });
      assert.equal(await firstWaiting.count(), 1);
      assert.equal(await secondWaiting.count(), 1);
      const secondMessageKey = await secondWaiting.getAttribute("data-message-key");
      assert.ok(secondMessageKey && secondMessageKey !== firstMessageKey);
      const waitingOrder = await page.locator('[data-delivery-state="awaiting-application"]:visible')
        .evaluateAll(rows => rows.map(row => row.dataset.itemId));
      assert.deepEqual(waitingOrder, [native.id, secondNative.id]);
      assert.equal(await page.getByText("Hub сохранил уточнение для текущего хода.", { exact: true }).count(), 0);
      assert.equal(await page.getByText("OpenCode принял уточнение в очередь текущего хода.", { exact: true }).count(), 0);
      const independentAt = Date.now();
      await sendAndProve(otherRef, independentPrompt, independentAnswer);
      await tab(other.streamId).click();
      await page.getByText(independentAnswer, { exact: true }).first().waitFor();
      const independentPaintAt = Date.now();
      await tab(streamId).click();
      await firstWaiting.waitFor();
      await secondWaiting.waitFor();
      const remaining = native.receiptAt + 10_500 - Date.now();
      if (remaining > 0) await delay(remaining);
      assert.equal(await readFile(shellFinished, "utf8").catch(() => null), null);
      const releaseAt = Date.now();
      await writeFile(shellReleased, "");
      await row.waitFor({ state: "detached" });
      const liveUser = await waitFor(async () => {
        const { tasks } = await control("snapshot");
        const run = tasks.find(task => task.threadId === threadId)?.run;
        return run?.turnId === active.turnId && run.userMessages.find(user =>
          user.itemId === native.id && user.clientUserMessageId === manualClient);
      }, "exact clarification in the live Hub snapshot");
      assert.deepEqual(liveUser.responseAnnotations, responseAnnotations);
      const message = applied(native.id);
      const secondMessage = applied(secondNative.id);
      const [paintAt, secondPaintAt] = await Promise.all([
        message.waitFor().then(() => Date.now()), secondMessage.waitFor().then(() => Date.now()),
      ]);
      assert.equal(await message.count(), 1);
      assert.equal(await secondMessage.count(), 1);
      assert.equal(await firstWaiting.count(), 0);
      assert.equal(await secondWaiting.count(), 0);
      assert.equal(await message.getAttribute("data-message-key"), firstMessageKey);
      assert.equal(await secondMessage.getAttribute("data-message-key"), secondMessageKey);
      assert.equal(await secondMessage.locator("[data-response-annotation-source]").count(), 1);
      await secondRow.waitFor({ state: "detached" });
      assert.match(await message.innerText(), /Apply the queued clarification/u);
      assert.match(await secondMessage.innerText(), /Also apply the second queued clarification/u);
      await message.getByText("fixture quoted excerpt", { exact: true }).waitFor();
      await message.getByText("steer-fixture.txt", { exact: true }).waitFor();
      const stillReconciling = (await control("snapshot")).deferredInputs;
      assert.ok([queued.id, second.id].every(id => stillReconciling.some(item => item.id === id)),
        "both exact native users painted before the separate queue retirements");
      await writeFile(manualRetireRelease, "");
      releaseManualAnswer.resolve();
      const terminal = await waitFor(async () => {
        const history = await control("task-history", { ...ref, limit: 8 });
        // The final answer can be visible before the history page has its users.
        return history.items.find(turn => turn.id === active.turnId && turn.answer === manualAnswer
          && turn.messages.some(message => message.role === "user"));
      }, "held original turn completed with its clarification", 20_000);
      const historyAt = Date.now();
      const users = terminal.messages.filter(message => message.role === "user");
      assert.deepEqual(users.map(message => message.clientUserMessageId), ["manual-steer-original", manualClient, secondManualClient]);
      assert.deepEqual(users.slice(1).map(message => message.itemId), [native.id, secondNative.id]);
      assert.deepEqual(users[1].responseAnnotations, responseAnnotations);
      assert.equal((await readFile(manualSteerProof, "utf8")).trim().split("\n").length, 2);
      assert.equal(requests, 3, "one held shell step, one independent turn, and one continued step");
      const finishAt = Number(await readFile(shellFinished, "utf8"));
      const database = new DatabaseSync(path.join(dataDir, "opencode", heldShellProfile, "data/opencode/opencode.db"),
        { readOnly: true });
      let nativeAt;
      let secondNativeAt;
      let previousStepAt;
      try {
        const readUser = database.prepare(`SELECT seq, time_created, json_extract(data, '$.metadata.agentHubTurnId') AS turn
          FROM session_message WHERE session_id=? AND id=? AND type='user'`);
        const stored = readUser.get(threadId, native.id);
        const secondStored = readUser.get(threadId, secondNative.id);
        assert.equal(stored.turn, active.turnId);
        assert.equal(secondStored.turn, active.turnId);
        assert.ok(stored.seq < secondStored.seq);
        nativeAt = stored.time_created;
        secondNativeAt = secondStored.time_created;
        previousStepAt = database.prepare(`SELECT json_extract(data, '$.time.completed') AS at
          FROM session_message WHERE session_id=? AND seq<? AND type='assistant' ORDER BY seq DESC LIMIT 1`)
          .get(threadId, stored.seq)?.at;
      } finally { database.close(); }
      assert.ok(ackAt < releaseAt && native.receiptAt <= inboxPaintAt && inboxPaintAt < releaseAt && independentPaintAt < releaseAt);
      assert.ok(secondAckAt < releaseAt && secondNative.receiptAt <= secondInboxPaintAt && secondInboxPaintAt < releaseAt);
      assert.ok(finishAt >= releaseAt && previousStepAt >= finishAt && nativeAt >= previousStepAt
        && manualModelAt >= secondNativeAt && secondNativeAt >= nativeAt
        && paintAt >= nativeAt && secondPaintAt >= secondNativeAt && historyAt >= Math.max(paintAt, secondPaintAt));
      const wireTraceId = wire.postDataJSON().params.clientTraceId;
      const secondWireTraceId = secondAck.request().postDataJSON().params.clientTraceId;
      const traces = new DatabaseSync(path.join(dataDir, "command-traces.sqlite"), { readOnly: true });
      let timing;
      try {
        const readTrace = traces.prepare(`SELECT stage, outcome, observed_at_ms AS at, metadata_json
          FROM command_trace_spans WHERE command_id = ? ORDER BY sequence`);
        const exactTiming = (actionId, clientId, nativeId, acceptedAt) => {
          const action = readTrace.all(actionId);
          const delivery = readTrace.all(clientId);
          const saved = action.find(row => row.stage === "deferred-steer-reservation" && row.outcome === "succeeded");
          const nativeSpans = delivery.filter(row => row.stage === "opencode-steer-native");
          const sent = nativeSpans.find(row => row.outcome === "started");
          const queued = nativeSpans.find(row => row.outcome === "queued");
          const applied = nativeSpans.find(row => row.outcome === "succeeded");
          const inboxSaved = delivery.find(row => row.stage === "deferred-steer-inbox-persist" && row.outcome === "succeeded");
          const projected = delivery.find(row => row.stage === "opencode-steer-projected" && row.outcome === "succeeded");
          const retired = delivery.find(row => row.stage === "deferred-steer-retired" && row.outcome === "succeeded");
          const painted = delivery.find(row => row.stage === "ui-render" && row.outcome === "succeeded"
            && JSON.parse(row.metadata_json).action === "opencode-steer-message-paint");
          const inboxPainted = delivery.find(row => row.stage === "ui-render" && row.outcome === "succeeded"
            && JSON.parse(row.metadata_json).action === "opencode-steer-inbox-paint");
          if (!saved || !sent || !queued || !applied || !inboxSaved || !projected || !retired || !painted || !inboxPainted) return null;
          assert.equal(JSON.parse(saved.metadata_json).targetClientUserMessageId, clientId);
          for (const row of [sent, queued, applied, projected, retired, inboxPainted]) {
            const { runId, turnId, nativeMessageId } = JSON.parse(row.metadata_json);
            assert.deepEqual({ runId, turnId, nativeMessageId }, {
              runId: active.id, turnId: active.turnId, nativeMessageId: nativeId,
            });
          }
          const nativeTiming = JSON.parse(applied.metadata_json);
          assert.equal(nativeTiming.previousStepCompletedAtMs, previousStepAt);
          assert.equal(nativeTiming.nativeAcceptedAtMs, acceptedAt);
          const paint = JSON.parse(painted.metadata_json);
          assert.equal(paint.turnId, active.turnId);
          assert.equal(paint.nativeMessageId, nativeId);
          const firstSnapshot = JSON.parse(inboxPainted.metadata_json).requestTraceId;
          const appliedSnapshot = paint.requestTraceId;
          const snapshotStages = id => id ? readTrace.all(id).filter(row =>
            row.outcome === "succeeded" && ["snapshot-build", "http-control", "ui-snapshot"].includes(row.stage))
            .map(row => ({ stage: row.stage, at: row.at })) : [];
          assert.ok(projected.at <= painted.at && painted.at < retired.at);
          assert.ok(inboxSaved.at <= inboxPainted.at && inboxPainted.at < releaseAt);
          return { savedAt: saved.at, sendAt: sent.at, inboxTraceAt: queued.at, inboxSavedAt: inboxSaved.at,
            inboxPaintTraceAt: inboxPainted.at, projectedAt: projected.at, retiredAt: retired.at, paintTraceAt: painted.at,
            firstSnapshot, firstSnapshotStages: snapshotStages(firstSnapshot),
            appliedSnapshot, appliedSnapshotStages: snapshotStages(appliedSnapshot) };
        };
        timing = await waitFor(() => {
          const first = exactTiming(wireTraceId, manualClient, native.id, nativeAt);
          const following = exactTiming(secondWireTraceId, secondManualClient, secondNative.id, secondNativeAt);
          return first && following ? { first, following } : null;
        }, "linked reservation, native delivery and paint traces").catch(error => {
          const stages = id => readTrace.all(id).map(({ stage, outcome, metadata_json }) => ({
            stage, outcome, action: JSON.parse(metadata_json).action,
          }));
          t.diagnostic(JSON.stringify({ action: stages(wireTraceId), delivery: stages(manualClient),
            secondAction: stages(secondWireTraceId), secondDelivery: stages(secondManualClient) }));
          throw error;
        });
      } finally { traces.close(); }
      assert.ok(timing.first.savedAt <= ackAt && timing.first.savedAt <= timing.first.sendAt
        && timing.first.sendAt <= native.receiptAt);
      assert.ok(timing.first.inboxSavedAt <= timing.following.sendAt);
      assert.ok(nativeAt <= timing.first.retiredAt && nativeAt <= timing.first.paintTraceAt);
      assert.deepEqual(errors, []);
      t.diagnostic(JSON.stringify({ wireTraceId, clientId: manualClient, threadId, runId: active.id,
        turnId: active.turnId, nativeId: native.id, heldAt, eligibilityHeldAt, eligibilityReleaseAt, clickedAt, ackAt, ...timing.first,
        inboxAt: native.receiptAt, inboxPaintAt, independentAt, independentPaintAt, releaseAt, finishAt,
        previousStepAt, nativeAt, nextModelAt: manualModelAt, historyAt, paintAt,
        second: { wireTraceId: secondWireTraceId, clientId: secondManualClient, nativeId: secondNative.id,
          clickedAt: secondClickedAt, ackAt: secondAckAt, inboxAt: secondNative.receiptAt, nativeAt: secondNativeAt,
          inboxPaintAt: secondInboxPaintAt, paintAt: secondPaintAt, ...timing.following } }));
    }
    const ref = { provider, streamId, threadId };
    if (terminalFailure) {
      const selectChat = async () => {
        await page.locator('[data-view-button="chat"]').click();
        await page.locator(`[data-stream-tab-id="${streamId}"]:visible`).click();
      };
      const history = () => control("task-history", { ...ref, limit: 10 });
      const sendAndReadFailure = async (clientUserMessageId, upstreamCode, publicCode) => {
        await control("send-message", { ...ref, clientUserMessageId, text: clientUserMessageId });
        const item = await waitFor(async () => (await history()).items.find(turn => turn.status === "failed"
          && turn.messages.some(message => message.clientUserMessageId === clientUserMessageId)),
        `saved failed terminal for ${clientUserMessageId}`);
        const native = new DatabaseSync(path.join(dataDir, "opencode", failureProfile, "data/opencode/opencode.db"),
          { readOnly: true });
        try {
          const idle = native.prepare(`SELECT terminal.data FROM session_message root
            JOIN session_message terminal ON terminal.session_id = root.session_id AND terminal.seq > root.seq
            WHERE root.session_id = ? AND root.id = ? AND root.type = 'user' AND terminal.type = 'idle'
            ORDER BY terminal.seq LIMIT 1`).get(threadId, item.id);
          const errorBody = JSON.parse(idle.data).error.response.body;
          assert.equal(JSON.parse(errorBody).error.code, upstreamCode);
        } finally { native.close(); }
        const runtime = new DatabaseSync(path.join(dataDir, "runtime.sqlite"), { readOnly: true });
        try {
          const stored = runtime.prepare(`SELECT payload_json FROM provider_turn_terminals
            WHERE provider = 'opencode' AND thread_id = ? AND turn_id = ?`).get(threadId, item.id);
          assert.equal(JSON.parse(stored.payload_json).completion.terminalFailureCode, publicCode);
          for (const marker of rawErrorMarkers) assert.ok(!stored.payload_json.includes(marker));
        } finally { runtime.close(); }
        assert.equal(item.terminalFailureCode, publicCode);
        return item;
      };
      const reason = (id) => page.locator(`[data-chat-pane] [data-turn-id="${id}"] .msg-turn-failure-reason`);
      const assertReasons = async (spendTurn, neighborTurn) => {
        const first = reason(spendTurn.id);
        await first.waitFor({ state: "visible" });
        assert.match(await first.innerText(), /Достигнут лимит расходов API-ключа/u);
        assert.match(await first.innerText(), /\bapi_key_spend_limit_exceeded\b/u);
        if (neighborTurn) {
          const second = reason(neighborTurn.id);
          await second.waitFor({ state: "visible" });
          assert.match(await second.innerText(), /^fixture_unknown_failure: Synthetic upstream request refused: Project "\[данные скрыты\]" cannot use organization \[данные скрыты\]\./u);
          assert.doesNotMatch(await second.innerText(), /\bapi_key_spend_limit_exceeded\b/u);
        }
        const projected = JSON.stringify(await history()) + await page.locator("[data-chat-pane]").innerText();
        for (const marker of rawErrorMarkers) assert.ok(!projected.includes(marker));
      };

      await selectChat();
      const spendTurn = await sendAndReadFailure("fixture-spend-limit", spendLimitCode, spendLimitCode);
      await assertReasons(spendTurn);
      const neighborTurn = await sendAndReadFailure("fixture-neighbor-error", otherFailureCode);
      assert.notEqual(neighborTurn.id, spendTurn.id);
      await assertReasons(spendTurn, neighborTurn);
      await page.goto("about:blank");
      await stopHub();
      startHub();
      await waitReady();
      await openHubPage();
      await selectChat();
      await assertReasons(spendTurn, neighborTurn);
      assert.equal(requests, 2, "reload did not resubmit either failed turn");
      assert.deepEqual(errors, []);
      return;
    }
    if (closeWorktree) {
      const settledOperation = async ({ taskOperation }) => waitFor(async () => {
        const { operation } = await control("board-task-read", {
          operationRequestId: taskOperation.requestId, argumentsHash: taskOperation.argumentsHash,
        });
        if (!operation.taskOperation.terminal) return null;
        assert.equal(operation.taskOperation.status, "succeeded", operation.taskOperation.error);
        return operation.result;
      }, taskOperation.requestId);
      const activeBinding = () => {
        const db = new DatabaseSync(path.join(dataDir, "journal.sqlite"), { readOnly: true });
        try {
          return db.prepare(`SELECT provider_thread_id AS threadId, project_root AS projectRoot FROM hub_threads
            WHERE stream_id = ? AND provider = 'opencode' AND detached_at_ms IS NULL
            ORDER BY position DESC LIMIT 1`).get(streamId);
        } finally { db.close(); }
      };
      const restart = async () => {
        await page.goto("about:blank");
        await stopHub();
        startHub();
        await waitReady();
      };
      const moves = async () => (await readFile(closeMoveProof, "utf8").catch(() => ""))
        .trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      const stable = await settledOperation(await control("board-task-create", {
        workspaceId, text: "Stable OpenCode Start fixture", operationId: "stable-start-card",
      }));
      const checkoutOf = id => path.join(dataDir, "task-worktrees", id, taskRepositoryKey(projectRoot));
      const canonicalFinal = (item, clientId) => item.completed
        && item.messages.some(message => message.role === "user" && message.clientUserMessageId === clientId)
        && item.messages.some(message => message.role === "agent" && /^msg_[A-Za-z0-9]+$/u.test(message.itemId));
      await control("update-stream-settings", { streamId, mergeSettings: true, settings: { mode: "default", autoApprove: true } });
      await control("board-task-start", {
        id: stable.id, workspaceId, streamId, launchRequestId: "stable-start", clientUserMessageId: "stable-start", message: "stable-start",
      });
      assert.deepEqual({ ...activeBinding() }, { threadId, projectRoot });
      const stableHistory = () => control("task-history", { ...ref, projectRoot, limit: 10 });
      const stableTurn = await waitFor(async () => (await stableHistory()).items.find(item =>
        item.answer === "Close fixture answer 2" && canonicalFinal(item, "stable-start")), "stable Start terminal");
      assert.equal(managedDirectories.get("stable"), checkoutOf(stable.id));
      assert.equal(await readFile(path.join(checkoutOf(stable.id), "app.txt"), "utf8"), "main\nstable-start\n");
      assert.equal(await readFile(path.join(projectRoot, "app.txt"), "utf8"), "main\n");
      const ordinary = async (label, answer) => {
        await control("send-message", { ...ref, clientUserMessageId: label, text: label });
        const turn = await waitFor(async () => (await stableHistory()).items.find(item =>
          item.answer === answer && canonicalFinal(item, label)), label);
        assert.deepEqual({ ...activeBinding() }, { threadId, projectRoot });
        return turn;
      };
      await ordinary("ordinary-before-close", "Close fixture answer 4");
      await settledOperation(await control("board-task-complete", {
        id: stable.id, operationId: "stable-start-close",
      }));
      await assert.rejects(stat(checkoutOf(stable.id)), { code: "ENOENT" });
      await restart();
      await ordinary("ordinary-after-close-and-restart", "Close fixture answer 5");
      const stableMessage = stableTurn.messages.find(message => message.role === "agent");
      const stableAddress = { provider, threadId, turnId: stableTurn.id, itemId: stableMessage.itemId, role: "agent" };
      const stableHash = "sha256:" + createHash("sha256").update(stableMessage.text).digest("hex");
      const { annotationSource } = await control("task-history", { ...ref, projectRoot, annotationSource: {
        version: 2, ...stableAddress, messageKey: responseAnnotationSourceMessageKey(stableAddress),
        surfaceKind: "message-body", surfaceIndex: 0, start: 0, end: stableMessage.text.length,
        contentHash: stableHash, surfaceHash: stableHash, selectionHash: stableHash,
      } });
      assert.equal(annotationSource?.itemId, stableMessage.itemId);
      assert.equal(annotationSource.text, stableMessage.text);
      assert.equal((await moves()).length, 0);
      t.diagnostic(JSON.stringify({ stableStartThread: threadId, nativeMoves: 0, requests }));

      let foreignWorktree;
      for (const scenario of ["warm", "cold", "late", "replaced"]) {
        const cold = scenario === "cold";
        const label = `close-fixture-${scenario}`;
        const card = await settledOperation(await control("board-task-create", {
          workspaceId, text: label, operationId: `${label}-card`,
        }));
        const setupRequest = requests;
        await control("board-task-start", {
          id: card.id, workspaceId, streamId, launchRequestId: `${label}-setup`,
          clientUserMessageId: `${label}-setup`, message: `${label}-setup`,
          settings: { provider: "opencode", mode: "default" },
        });
        const setup = activeBinding();
        await waitFor(async () => (await control("task-history", {
          streamId, provider, threadId: setup.threadId, projectRoot, limit: 10,
        })).items.find(item => item.completed && item.answer === `Close fixture answer ${setupRequest + 1}`), "legacy fixture Task assigned");
        // Seed the durable binding and native Location produced by old versions.
        const bound = (await control("new-task", { provider, workspaceId, streamId,
          workingDirectory: checkoutOf(card.id) })).createdTask;
        assert.equal(bound.projectRoot, checkoutOf(card.id));
        assert.equal(activeBinding().threadId, bound.threadId);
        const initialRequests = requests;
        const target = { streamId, provider, threadId: bound.threadId };
        await control("send-message", { ...target, clientUserMessageId: `${label}-start`, text: `${label}-start` });
        if (scenario === "warm") {
          foreignWorktree = (await control("new-task", {
            provider, workspaceId, settings: { workingDirectory: bound.projectRoot },
          })).createdTask;
          assert.notEqual(foreignWorktree.streamId, streamId);
        }
        const history = () => control("task-history", { ...target, projectRoot: activeBinding()?.projectRoot, limit: 10 });
        const original = await waitFor(async () => (await history()).items.find(item =>
          item.answer === `Close fixture answer ${initialRequests + 1}` && canonicalFinal(item, `${label}-start`)),
        "original Close fixture turn");
        await writeFile(closeQueueGate, bound.projectRoot);
        const submit = (clientUserMessageId, extra = {}) => control("send-message", {
          ...target, clientUserMessageId, text: clientUserMessageId, ...extra,
        });
        const cancelId = `${label}-cancelled`;
        const cancelled = await submit(cancelId);
        assert.equal(cancelled.queued, true);
        await waitFor(async () => (await control("snapshot")).deferredInputs.some(item =>
          item.id === cancelled.id && item.waitReason === "provider-temporarily-unavailable"), "cancellable held input");
        await control("deferred-input", { id: cancelled.id, action: "cancel", clientUserMessageId: cancelId });
        const article = original.messages.find(message => message.role === "agent");
        const address = { provider, threadId: bound.threadId, turnId: original.id, itemId: article.itemId, role: "agent" };
        assert.ok(address.itemId, "original final has an exact citation address");
        const hash = `sha256:${createHash("sha256").update(article.text).digest("hex")}`;
        const source = { version: 2, ...address, messageKey: responseAnnotationSourceMessageKey(address),
          surfaceKind: "message-body", surfaceIndex: 0, start: 0, end: article.text.length,
          contentHash: hash, surfaceHash: hash, selectionHash: hash };
        const annotations = [{ text: article.text, annotation: "Retain the address to this answer", source }];
        const queuedId = `${label}-queued`;
        const queued = await submit(queuedId, { responseAnnotations: annotations });
        assert.equal(queued.queued, true);
        await waitFor(async () => (await control("snapshot")).deferredInputs.some(item =>
          item.id === queued.id && item.waitReason === "provider-temporarily-unavailable"), "queued input held before Close");
        if (scenario === "warm") {
          await openHubPage();
          await page.locator('[data-view-button="chat"]').click();
          await page.locator(`[data-stream-tab-id="${streamId}"]:visible`).click();
          const queueCard = page.locator(`.queue-item[data-queue-id="${queued.id}"]`);
          await queueCard.getByText("Связь с OpenCode временно недоступна", { exact: false }).first().waitFor();
          assert.doesNotMatch(await queueCard.innerText(), /Codex/u);
        }
        await writeFile(closeMoveBehavior, scenario === "replaced" ? `replace:/api/session/${bound.threadId}` : scenario);
        const closed = await settledOperation(await control("board-task-complete", {
          id: card.id, operationId: `${label}-ordinary-close`,
        }));
        assert.ok(closed.completedAt);
        await assert.rejects(stat(bound.projectRoot), { code: "ENOENT" });
        if (scenario === "replaced") {
          await page.goto("about:blank");
          await stopHub();
          const retainedRepository = path.join(root, "original-repository");
          await rename(projectRoot, retainedRepository);
          await mkdir(projectRoot);
          try {
            await writeFile(closeMoveBehavior, "");
            startHub();
            await waitReady();
            const refused = await waitFor(async () => (await control("snapshot")).deferredInputs.find(item =>
              item.id === queued.id && item.state === "paused"), "replacement at the registered path leaves the input saved");
            assert.match(refused.lastError, /Рабочая копия OpenCode закрыта.*Изменить/u);
            assert.equal((await moves()).filter(move => move.endpoint.includes(bound.threadId)).length, 0);
            assert.equal(activeBinding().projectRoot, bound.projectRoot);
            assert.equal(requests, initialRequests + 1);
            t.diagnostic(JSON.stringify({ commandId: queuedId, replacementRefused: true, nativeMoves: 0, nativePromptsForQueuedInput: 0 }));
          } finally {
            await stopHub();
            await rmdir(projectRoot);
            await rename(retainedRepository, projectRoot);
          }
          startHub();
          await waitReady();
          continue;
        }
        if (cold) {
          await waitFor(async () => (await readFile(closeMoveBehavior, "utf8")) === "cold-applied",
            "move committed natively before the lost reply");
          assert.equal(requests, initialRequests + 1, "no prompt before the move is confirmed by Hub");
          await restart();
        }
        const delivered = await waitFor(async () => (await history()).items.find(item =>
          item.answer?.includes(`Close fixture answer ${initialRequests + 2}`) && canonicalFinal(item, queuedId)),
        "original queued input after Close", 12_000).catch(async error => {
          const item = (await control("snapshot")).deferredInputs.find(item => item.id === queued.id);
          const trace = new DatabaseSync(path.join(dataDir, "command-traces.sqlite"), { readOnly: true });
          try {
            const spans = trace.prepare(`SELECT stage, outcome, metadata_json FROM command_trace_spans
              WHERE command_id = ? AND (stage LIKE 'opencode-%' OR stage LIKE 'deferred-%' OR stage = 'dispatch')
              ORDER BY sequence`).all(queuedId);
            t.diagnostic(JSON.stringify({ waitReason: item?.waitReason, lastError: item?.lastError, attempts: item?.attempts, requests,
              moves: await moves(), stages: spans.map(({ stage, outcome, metadata_json }) => {
                const { state, errorCode } = JSON.parse(metadata_json);
                return { stage, outcome, state, errorCode };
              }) }));
          } finally { trace.close(); }
          throw error;
        });
        const user = delivered.messages.find(message => message.clientUserMessageId === queuedId);
        assert.deepEqual(user?.responseAnnotations, annotations);
        const meaningfulMessages = messages => messages.map(({ responseAnnotationRequest, ...message }) =>
          responseAnnotationRequest ? { ...message, responseAnnotationRequest } : message);
        const retained = (await history()).items.find(item => item.id === original.id);
        assert.deepEqual(meaningfulMessages(retained.messages), meaningfulMessages(original.messages));
        const exactSource = await control("task-history", { ...target, projectRoot, annotationSource: source });
        assert.equal(exactSource.annotationSource?.text, article.text);
        assert.equal(exactSource.annotationSource?.itemId, article.itemId);
        if (cold) assert.equal(delivered.messages.find(message => message.role === "agent")
          ?.responseAnnotationReferences?.[0]?.target?.clientUserMessageId, queuedId);
        assert.equal(activeBinding().threadId, bound.threadId);
        assert.equal(activeBinding().projectRoot, projectRoot);
        assert.equal(requests, initialRequests + 2);
        assert.match(closePrompts.at(-1).current, new RegExp(queuedId, "u"));
        assert.ok(closePrompts.at(-1).context.includes(original.answer));
        assert.equal(closePrompts.some(message => message.current.includes(cancelId)), false);
        assert.equal((await moves()).filter(move => move.endpoint.includes(bound.threadId)).length, 1);
        const duplicate = await submit(queuedId, { responseAnnotations: annotations });
        assert.equal(duplicate.id, queued.id);
        assert.equal(duplicate.threadId, bound.threadId);
        assert.equal(duplicate.turnId, delivered.id);
        const posts = (await readFile(closePromptProof, "utf8")).trim().split("\n").map(line => JSON.parse(line))
          .filter(post => post.endpoint.includes(bound.threadId));
        assert.equal(posts.length, 2);
        assert.equal(posts[1].id, delivered.id);
        assert.equal(posts[1].directory, projectRoot);
        await assert.rejects(stat(bound.projectRoot), { code: "ENOENT" });
        t.diagnostic(JSON.stringify({ commandId: queuedId, scenario, restartedAfterLostMoveReply: cold,
          sessionId: bound.threadId, retainedTurnId: original.id, deliveredTurnId: delivered.id,
          nativeMoves: 1, nativePromptsForQueuedInput: 1 }));
      }
      const foreign = (await control("new-task", { provider, workspaceId, settings: { workingDirectory: externalDirectory } })).createdTask;
      await rmdir(externalDirectory);
      for (const [index, target] of [foreign, foreignWorktree].entries()) {
        const blocked = await control("send-message", { ...target,
          clientUserMessageId: `close-fixture-foreign-${index}`, text: "Foreign path" });
        const refusal = await waitFor(async () => (await control("snapshot")).deferredInputs.find(item =>
          item.id === blocked.id && item.state === "paused"), "unproven directory stays paused");
        assert.match(refusal.lastError, /Рабочая папка OpenCode недоступна.*Продолжить/u);
      }
      assert.equal((await moves()).length, 3);
      assert.equal(requests, 16);
      return;
    }
    await control("update-stream-rules", { streamId, content: originalRule });
    if (catalogOnly) {
      const savedModel = `openai/${OPEN_CODE_MODEL}`;
      await control("update-stream-settings", { streamId, mergeSettings: true, settings: { model: savedModel, reasoning: "high" } });
      await control("select-task", { ...ref, deferSnapshot: true });
      const model = page.locator('select[data-dialog-options="model"]');
      const reasoning = page.locator('select[data-dialog-options="reasoning"]');
      const openStreamPage = async () => {
        await openHubPage();
        await page.locator('[data-view-button="chat"]').click();
        await page.locator(`[data-workspace-select="${workspaceId}"]:visible`).click();
        await page.locator(`[data-stream-tab-id="${streamId}"]:visible`).click();
        await page.locator(`[data-stream-tab-id="${streamId}"][data-current]:visible`).waitFor();
      };
      const openSettings = async () => {
        await page.locator('[data-dialog-settings-toggle]').click();
        await page.locator('[data-dialog-settings][open]').waitFor();
      };
      const closeSettings = () => page.locator('[data-dialog-settings-close]').click();
      const checkSelection = () => page.waitForFunction(([expectedModel, expectedReasoning]) => {
        const model = document.querySelector('select[data-dialog-options="model"]');
        const reasoning = document.querySelector('select[data-dialog-options="reasoning"]');
        return !model.disabled && !reasoning.disabled && model.value === expectedModel && reasoning.value === expectedReasoning;
      }, [savedModel, "high"]);
      const catalogRequest = (cached) => page.waitForRequest(request =>
        request.method() === "POST" && new URL(request.url()).pathname === "/api/control"
        && request.postDataJSON()?.action === "opencode-credentials"
        && request.postDataJSON()?.params?.view === "catalog"
        && Boolean(request.postDataJSON()?.params?.preferCached) === cached);
      const boot = async ({ name, gate, lazy = false }) => {
        await page.goto("about:blank");
        await stopHub();
        await writeFile(catalogAttempts, "");
        await writeTextAtomic(catalogGate, gate);
        env.AGENT_HUB_STARTUP_PRESENTATION_ID = name;
        if (lazy) env.OPENCODE_FIXTURE_LAZY_CATALOG = "1";
        else delete env.OPENCODE_FIXTURE_LAZY_CATALOG;
        const start = performance.now();
        startHub();
        await waitReady();
        const readyMs = Math.round(performance.now() - start);
        assert.equal((await control("snapshot")).settings.openCodeEnabled, true);
        return readyMs;
      };
      const readAttempts = async () => (await readFile(catalogAttempts, "utf8")).trim().split(/\s+/u).filter(Boolean);
      const db = new DatabaseSync(path.join(dataDir, "command-traces.sqlite"), { readOnly: true });
      const spans = db.prepare("SELECT stage, outcome, observed_at_ms AS at, monotonic_duration_ms AS ms, metadata_json AS metadata"
        + " FROM command_trace_spans WHERE command_id = ? ORDER BY sequence");
      const measurePaint = (id) => waitFor(() => spans.all(id).find(span => span.stage === "ui-render" && span.outcome === "succeeded"
        && JSON.parse(span.metadata).action === "opencode-stream-catalog-paint"), "OpenCode model and Reasoning paint");
      try {
        const beforeReadyMs = await boot({ name: "fixture-opencode-lazy", gate: "", lazy: true });
        await openStreamPage();
        assert.deepEqual(await readAttempts(), [], "the request-driven baseline reads no catalog before settings");
        const baselineRequest = catalogRequest(true);
        await openSettings();
        const baselineId = (await baselineRequest).postDataJSON().params.clientTraceId;
        await checkSelection();
        const baselinePaint = await measurePaint(baselineId);

        const startupId = "startup:fixture-opencode-warm";
        const afterReadyMs = await boot({ name: "fixture-opencode-warm", gate: "hold" });
        await waitFor(async () => (await readAttempts()).length === 1, "the native model read starts without a UI request");
        await openStreamPage();
        const blockedRequest = catalogRequest(true);
        await openSettings();
        const blockedId = (await blockedRequest).postDataJSON().params.clientTraceId;
        assert.match(await model.locator("option").innerText(), /Сохранено:.*Загрузка каталога/u);
        assert.match(await reasoning.locator("option").innerText(), /Сохранено: high.*Загрузка каталога/u);
        const parallelId = "fixture-opencode-second-cold-reader";
        const concurrent = control("opencode-credentials", { view: "catalog", preferCached: true, clientTraceId: parallelId });
        void concurrent.catch(() => {});
        await waitFor(() => [blockedId, parallelId].every(id => spans.all(id).some(span =>
          span.stage === "opencode-account-catalog-join" && span.outcome === "started"
          && JSON.parse(span.metadata).requestTraceId === startupId)), "both requests join the original startup trace");
        assert.deepEqual(await readAttempts(), ["1"]);
        assert.equal((await control("runtime-health")).ready, true);
        const startup = spans.all(startupId);
        const ready = startup.find(span => span.stage === "startup-readiness" && span.outcome === "succeeded");
        const connect = startup.filter(span => span.stage === "opencode-account-connect" && span.outcome === "started");
        assert.equal(connect.length, 1);
        assert.ok(ready.at <= connect[0].at);
        await writeTextAtomic(catalogGate, "");
        await concurrent;
        await checkSelection();
        const joinedPaint = await measurePaint(blockedId);

        await writeTextAtomic(catalogGate, "hold");
        await openStreamPage();
        const cachedRequest = catalogRequest(true);
        const refreshRequest = catalogRequest(false);
        await openSettings();
        const cachedId = (await cachedRequest).postDataJSON().params.clientTraceId;
        assert.equal((await refreshRequest).postDataJSON().params.clientTraceId, cachedId);
        await checkSelection();
        const cachedPaint = await measurePaint(cachedId);
        await writeTextAtomic(catalogGate, "fail");
        await waitFor(() => spans.all(cachedId).some(span => span.stage === "opencode-catalog-attempt" && span.outcome === "failed"),
          "the failed refresh stays visible in the original trace");
        await checkSelection();
        const retained = await control("opencode-credentials", { view: "catalog", preferCached: true });
        assert.equal(retained.cached, true);
        assert.ok(retained.providers.find(item => item.id === "openai")?.models.some(model => model.id === OPEN_CODE_MODEL));

        const coldFailure = "startup:fixture-opencode-cold-failure";
        await boot({ name: "fixture-opencode-cold-failure", gate: "fail" });
        await waitFor(() => spans.all(coldFailure).some(span => span.stage === "opencode-account-catalog" && span.outcome === "failed"),
          "cold startup refusal is traced after Ready");
        await openStreamPage();
        await openSettings();
        await page.waitForFunction(() => document.querySelector('select[data-dialog-options="model"]').textContent
          .includes("Каталог недоступен"));
        assert.equal(await model.isDisabled(), true);
        await closeSettings();
        await writeTextAtomic(catalogGate, "");
        await openSettings();
        await checkSelection();
        assert.ok((await readAttempts()).every(id => id === "1"), "retry reuses the same private OpenCode process");
        assert.equal(requests + anthropicRequests, 0, "metadata discovery never calls a model");
        assert.deepEqual(errors, []);
        t.diagnostic(JSON.stringify({ baselineId, startupId, blockedId, cachedId, coldFailure, beforeReadyMs, afterReadyMs,
          baselineSettingsPaintMs: baselinePaint.ms, joinedSettingsPaintMs: joinedPaint.ms, cachedSettingsPaintMs: cachedPaint.ms }));
      } finally { db.close(); }
      return;
    }
    const activeTask = async () => {
      const snapshot = await control("snapshot");
      return (snapshot.tasks ?? snapshot.conversations).find(task => task.threadId === threadId);
    };
    if (v2) {
      const clientUserMessageId = "opencode-v2-full-first";
      const sent = await control("send-message", { ...ref, clientUserMessageId, text: "desktop first prompt" });
      assert.equal(sent.accepted, true);
      const turn = await waitFor(async () => {
        const current = await activeTask();
        return current?.running && current.run?.activeSteerAvailable && requests === 1 && current.run;
      }, "real Hub V2 run with steer");
      const steer = control("send-message", {
        ...ref, clientUserMessageId: "opencode-v2-full-steer", text: "real hub native steer probe", followUpMode: "steer",
      });
      void steer.catch(() => {});
      await waitFor(async () => await readFile(steerProof, "utf8").catch(() => ""), "exact steer inbox proof");
      firstDelta.resolve();
      const steered = await steer;
      assert.equal(steered.accepted, true);
      const history = await waitFor(async () => {
        const result = await control("task-history", { ...ref, limit: 10 });
        return result.items.some(item => item.completed && item.messages.some(message =>
          message.role === "agent" && message.text?.includes("desktop second answer"))) && result;
      }, "V2 completed as one original Hub turn", 20_000);
      assert.equal(history.items.filter(item => item.completed).length, 1);
      const firstTerminal = history.items.find(item => item.id === turn.turnId && item.completed);
      assert.equal(firstTerminal.answer, "desktop second answer");
      assert.ok(firstTerminal.activityGroups.some(group => group.phase === "commentary" && group.reasoning === "desktop first answer"));
      assert.deepEqual(firstTerminal.messages.filter(message => message.role === "agent").map(message => message.text),
        ["desktop second answer"]);
      assert.ok(openAIWire.get(2).user.includes("real hub native steer probe"));
      assertRules(openAIWire.get(1), originalRule, "desktop first prompt");
      assert.equal(requests, 2);
      assert.ok(turn.turnId);
      const { providers } = await control("opencode-credentials", {
        operation: "set-budget", provider: "openai", amount: "200", resetDay: 18,
      });
      const cycle = providers.find(account => account.id === "openai").budgetCycle;
      assert.equal(cycle.balance, null);
      const limitsRequest = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "rate-limit-history", params: { range: "24h", includeOpenCodeLimit: true } }),
      };
      assert.equal((await fetch(new URL("/api/control", webOrigin), limitsRequest)).status, 401);
      const pairing = await control("create-device-pairing");
      const trusted = await browser.newPage({ viewport: { width: 360, height: 760 } });
      try {
        await trusted.goto(webOrigin);
        const signedIn = trusted.waitForResponse(response => new URL(response.url()).pathname === "/api/device/session");
        await trusted.locator("[data-browser-auth-code]").fill(pairing.code);
        assert.equal((await signedIn).status(), 200);
        const url = new URL("/api/control", webOrigin).href;
        const limit = await trusted.request.post(url, { data: JSON.parse(limitsRequest.body) });
        assert.equal(limit.status(), 200);
        assert.deepEqual((await limit.json()).result?.openCodeLimit,
          { remainingPercent: null, resetsAt: cycle.to, status: "spend-unknown" });
        const credentials = await trusted.request.post(url, {
          data: { action: "opencode-credentials", params: { operation: "list" } },
        });
        assert.equal(credentials.status(), 200);
        const accountMetadata = await credentials.text();
        assert.equal(JSON.parse(accountMetadata).result.providers.find(account => account.id === "openai").connected, true);
        assert.equal(accountMetadata.includes(initialOpenAIKey), false);
      } finally {
        await trusted.context().close();
      }
      t.diagnostic("Owner device gets account metadata; neither the limit nor the account response exposes stored keys.");
      const trace = new DatabaseSync(path.join(dataDir, "command-traces.sqlite"), { readOnly: true });
      try {
        assert.equal((await control("send-message", { ...ref, clientUserMessageId: queuePredecessor,
          text: queuePredecessor })).accepted, true);
        await waitFor(() => requests === 3, "held predecessor model request");
        const queued = await control("send-message", { ...ref, clientUserMessageId: queueCommand,
          text: queueCommand, followUpMode: "queue" });
        assert.equal(queued.queued, true);
        assert.equal(queued.clientUserMessageId, queueCommand);
        const spans = () => trace.prepare("SELECT stage, outcome, observed_at_ms AS at, metadata_json AS metadata"
          + " FROM command_trace_spans WHERE command_id = ? ORDER BY sequence").all(queueCommand);
        const intake = await waitFor(() => spans().find(row => row.stage === "durable-intake-commit"
          && row.outcome === "succeeded"), "durable queued intake");
        await waitFor(() => spans().some(row => row.stage === "deferred-eligibility"
          && JSON.parse(row.metadata).waitReason === "task-running"), "queue observes actual busy predecessor");
        assert.equal(requests, 3);
        releaseModel.resolve();
        const idle = await waitFor(async () => JSON.parse(await readFile(idleProof, "utf8")), "native idle after terminal");
        assert.equal(idle.state, "idle");
        const projectionRelease = delay(1800).then(async () => {
          const at = Date.now();
          await writeFile(releaseProjection, "");
          return at;
        });
        await waitFor(() => requests === 4, "queued successor model request", 12_000);
        const firstEventAt = await waitFor(async () => {
          const run = (await activeTask())?.run;
          if (run?.clientUserMessageId === queueCommand && run?.providerStart?.firstEventAt) {
            return Date.parse(run.providerStart.firstEventAt);
          }
        }, "queued successor first progress projection");
        releaseNextModel.resolve();
        await page.getByText("queue successor answer", { exact: true }).first().waitFor({ state: "attached" });
        const projectedAt = Date.now();
        const nativeReceipts = (await readFile(queueAdmissionProof, "utf8")).trim().split("\n").map(line => JSON.parse(line));
        assert.deepEqual(nativeReceipts.map(row => row.phase), ["request", "accepted"]);
        const [promptRequest, promptReceipt] = nativeReceipts;
        assert.ok(promptReceipt.id);
        assert.equal(promptRequest.id, promptReceipt.id);
        const projectionReleaseAt = await projectionRelease;
        const dispatchWhileProjectionHeld = modelRequestedAt.get(4) < projectionReleaseAt;
        const projected = await control("task-history", { ...ref, limit: 10 });
        assert.equal(projected.items.filter(item => item.completed && item.messages.some(message =>
          message.role === "agent" && message.text === "queue successor answer")).length, 1);
        assert.equal(requests, 4);
        assert.equal(projected.items.some(item => item.id === promptReceipt.id && item.completed), true);
        const offsets = spans().flatMap(({ stage, outcome, at, metadata }) => {
          const { waitReason, delayMs, state } = JSON.parse(metadata);
          if (!["deferred-wake", "deferred-eligibility", "deferred-dispatch-persist", "admission",
            "opencode-native-activity", "opencode-message", "terminal-projection-readback"].includes(stage)) return [];
          return [{ stage, outcome, offsetMs: at - intake.at, waitReason, delayMs, state }];
        });
        t.diagnostic(JSON.stringify({ commandId: queueCommand, nativeIdleMs: idle.observedAtMs - intake.at,
          projectionReleaseMs: projectionReleaseAt - intake.at, modelRequestMs: modelRequestedAt.get(4) - intake.at,
          providerAcceptedMs: promptReceipt.at - intake.at, firstProgressMs: firstEventAt - intake.at,
          visibleFinalMs: projectedAt - intake.at,
          dispatchWhileProjectionHeld, successorRequests: requests - 3, offsets }));
        assert.equal(dispatchWhileProjectionHeld, true, "terminal projection must not retain an already idle provider");
      } finally {
        releaseModel.resolve();
        releaseNextModel.resolve();
        await writeFile(releaseProjection, "");
        trace.close();
      }
      await page.locator('[data-view-button="chat"]').click();
      await page.locator(`[data-stream-tab-id="${ref.streamId}"]:visible`).click();
      await page.locator("[data-composer-input]").fill("/compact");
      await page.locator('[data-slash-command="/compact"]').click();
      await waitFor(async () => (await activeTask())?.context?.compaction?.status === "completed",
        "Hub saved native compaction completion");
      assert.equal(summaryRequests, 1);
      assert.equal(requests, 4);
      t.diagnostic("Edge /compact retained the native completion of the selected OpenCode session.");
      await control("update-stream-settings", { streamId, mergeSettings: true, settings: { mode: "default", autoApprove: true } });
      const managed = [];
      for (const label of ["existing", "new", "transfer"]) {
        const marker = `native-managed-${label}`;
        let taskId = managed[0]?.taskId;
        if (label !== "transfer") {
          const { taskOperation: creation } = await control("board-task-create", {
            workspaceId, text: `Worktree fixture ${label}`, operationId: `${marker}-card`,
          });
          const card = await waitFor(async () => {
            const { operation } = await control("board-task-read", {
              operationRequestId: creation.requestId, argumentsHash: creation.argumentsHash,
            });
            if (!operation.taskOperation.terminal) return null;
            assert.equal(operation.taskOperation.status, "succeeded", operation.taskOperation.error);
            return operation.result;
          }, "managed worktree fixture card");
          taskId = card.id;
        }
        const started = await control("board-task-start", {
          id: taskId, workspaceId, launchRequestId: marker, clientUserMessageId: marker, message: marker,
          ...(label === "existing" ? { streamId } : label === "new" ? { streamName: "Native managed new", provider: "opencode" }
            : { streamId: managed[1].streamId, reassign: true, allowAutomaticLaunch: true }),
          settings: { provider: "opencode", mode: "default", autoApprove: true },
        });
        if (label === "transfer") assert.equal(started.taskAssignment.launchStatus, "submitted");
        const destinationId = started.startedBoardTask.streamId;
        const journal = new DatabaseSync(path.join(dataDir, "journal.sqlite"), { readOnly: true });
        let target;
        try {
          target = journal.prepare(`SELECT provider, provider_thread_id AS threadId, project_root AS projectRoot FROM hub_threads
            WHERE stream_id = ? AND detached_at_ms IS NULL ORDER BY position DESC LIMIT 1`).get(destinationId);
        } finally { journal.close(); }
        assert.equal(target?.provider, "opencode");
        assert.equal(target.projectRoot, projectRoot);
        if (label === "existing") assert.equal(target.threadId, threadId);
        if (label === "new") assert.notEqual(target.threadId, threadId);
        if (label === "transfer") assert.equal(target.threadId, managed[1].threadId);
        const read = (params = {}) => control("task-history", {
          provider: target.provider, threadId: target.threadId, limit: 10, ...params,
        });
        const turn = await waitFor(async () => (await read()).items.find(item =>
          item.completed && item.answer?.includes(`Native worktree answer ${label}`)), `managed OpenCode ${label} terminal`);
        assert.equal(turn.answer, `Native worktree answer ${label}\nSecond part of answer`);
        assert.ok(turn.activityGroups.some(group => group.phase === "commentary" && group.reasoning === "Managed worktree commentary"));
        assert.ok(turn.activityGroups.some(group => group.phase === "commentary"
          && group.reasoning === "Managed worktree commentary before final"));
        const { activityPage } = await read({ streamId: destinationId, activityPage: { scope: "grouped", turnId: turn.id } });
        assert.ok(activityPage.entries.some(activity => activity.label === "shell" && activity.status === "completed"));
        assert.deepEqual(turn.messages.filter(message => message.role === "agent").map(message => message.text), [turn.answer]);
        const previous = label === "transfer" ? "native-existing\n" : "";
        const workdir = managedDirectories.get(label);
        assert.ok(workdir?.includes(taskId));
        assert.equal(await readFile(path.join(workdir, "app.txt"), "utf8"), `main\n${previous}native-${label}\n`);
        assert.equal(await readFile(path.join(projectRoot, "app.txt"), "utf8"), "main\n");
        const gitBranch = spawnSync("git", ["branch", "--show-current"], {
          cwd: workdir, windowsHide: true, encoding: "utf8",
        });
        assert.equal(gitBranch.status, 0);
        assert.ok(gitBranch.stdout.trim() && gitBranch.stdout.trim() !== "main");
        assert.ok(managedToolOutputs.get(label)?.includes(gitBranch.stdout.trim()), "native shell ran on the exact Task branch");
        const traces = new DatabaseSync(path.join(dataDir, "command-traces.sqlite"), { readOnly: true });
        try {
          const stages = traces.prepare("SELECT stage, outcome, observed_at_ms AS at FROM command_trace_spans "
            + "WHERE command_id = ? ORDER BY sequence").all(marker);
          const start = stages.find(span => span.stage === "message-target-resolution" && span.outcome === "started");
          const end = stages.find(span => span.stage === "message-target-resolution" && span.outcome === "succeeded");
          assert.ok(stages.some(span => span.stage === "message-target-opencode-binding" && span.outcome === "succeeded"));
          assert.ok(stages.some(span => span.stage === "durable-intake-commit" && span.outcome === "succeeded"));
          assert.ok(!stages.some(span => span.stage === "message-target-catalog-refresh"));
          t.diagnostic(JSON.stringify({ commandId: marker, targetResolutionMs: end.at - start.at,
            threadId: target.threadId, branch: gitBranch.stdout.trim(), terminalId: turn.id }));
        } finally { traces.close(); }
        managed.push({ read, turn, taskId, threadId: target.threadId, streamId: destinationId });
      }
      assert.equal(requests, 10);
      const terminalTarget = managed.at(-1).streamId;
      const terminalTab = page.locator(`[data-stream-tab-id="${terminalTarget}"]:visible`);
      await terminalTab.click();
      await page.locator(`[data-stream-tab-id="${terminalTarget}"][data-current]:visible`).waitFor();
      await waitFor(async () => (await control("snapshot")).tasks.some(task =>
        task.selected && task.streamId === terminalTarget && task.threadId === managed.at(-1).threadId),
      "selected OpenCode Thread for the terminal test");
      const sendRequest = page.waitForRequest(request => new URL(request.url()).pathname === "/api/control"
        && request.method() === "POST" && request.postDataJSON()?.action === "send-message"
        && request.postDataJSON()?.params?.text === terminalPrompt);
      const composer = page.locator("[data-composer-input]");
      await composer.fill(terminalPrompt);
      await composer.press("Enter");
      const { clientUserMessageId: terminalCommand, streamId: submittedStream } = (await sendRequest).postDataJSON().params;
      assert.equal(submittedStream, terminalTarget);
      assert.ok(terminalCommand);
      await waitFor(() => requests === 11, "isolated managed terminal request");
      const activeTerminal = await waitFor(async () => {
        const snapshot = await control("snapshot");
        const task = snapshot.tasks.find(item => item.streamId === terminalTarget);
        return task?.run?.clientUserMessageId === terminalCommand && task.run.turnId && task;
      }, "exact live turn ID");
      const { threadId: terminalThread, run: { turnId: terminalTurn } } = activeTerminal;
      assert.equal(activeTerminal.provider, "opencode");
      const terminalTrace = new DatabaseSync(path.join(dataDir, "command-traces.sqlite"), { readOnly: true });
      const runtime = new DatabaseSync(path.join(dataDir, "runtime.sqlite"), { readOnly: true });
      const outbox = () => runtime.prepare(`SELECT state, command_state, attempt_count, last_error
        FROM provider_turn_terminal_outbox WHERE provider = 'opencode' AND thread_id = ? AND turn_id = ?
        AND terminal_revision = 1`).get(terminalThread, terminalTurn);
      const spans = () => terminalTrace.prepare(`SELECT stage, outcome, observed_at_ms AS at, metadata_json AS metadata
        FROM command_trace_spans WHERE command_id = ? ORDER BY sequence`).all(terminalCommand)
        .map(row => ({ ...row, metadata: JSON.parse(row.metadata) }));
      const paint = () => spans().find(row => row.stage === "ui-render" && row.outcome === "succeeded"
        && row.metadata.action === "history-terminal-paint" && row.metadata.turnId === terminalTurn
        && row.metadata.terminalRevision === 1 && row.metadata.textRendered === true);
      const final = page.locator(`[data-chat-pane] [data-role="agent"][data-turn-id="${terminalTurn}"] > .msg-body`)
        .filter({ hasText: "Second complete paragraph." });
      let visibleBeforeRelease = false;
      let releaseAt;
      const toast = page.locator("[data-toast]:visible").filter({ hasText: "Ответ готов" });
      try {
        try {
          await toast.waitFor({ state: "hidden" });
          releaseTerminalModel.resolve();
          await waitFor(() => readFile(historyHeld).then(() => true, () => false), "exact history writer queued");
          await terminalTab.locator("xpath=self::*[@data-answer-ready]").waitFor({ state: "attached" });
          await toast.waitFor();
          visibleBeforeRelease = await final.waitFor({ state: "visible", timeout: 3500 })
            .then(() => true, () => false);
        } finally {
          releaseAt = Date.now();
          await writeFile(historyReleased, "");
        }
        await final.waitFor({ state: "visible" });
        assert.equal((await final.innerText()).replaceAll(/\s+/gu, " "), terminalAnswer.replaceAll(/\s+/gu, " "));
        assert.equal(await final.count(), 1);
        const firstPaint = await waitFor(paint, "trace for exact painted terminal");
        const failedJournal = await waitFor(() => {
          const result = outbox();
          return result?.state === "pending" && result.command_state === "acked" && result.last_error && result;
        }, "exact acknowledged command with a pending journal");
        const historyWrite = spans().find(row => row.stage === "terminal-history-phases" && row.outcome === "succeeded");
        const historyRequestId = firstPaint.metadata.requestTraceId;
        const historyQueue = terminalTrace.prepare(`SELECT observed_at_ms AS at, metadata_json AS metadata
          FROM command_trace_spans WHERE command_id = ? AND stage = 'ui-control'
          AND json_extract(metadata_json, '$.action') = 'history-queue'`).get(historyRequestId);
        const snapshotTraceId = historyQueue && JSON.parse(historyQueue.metadata).requestTraceId;
        t.diagnostic(JSON.stringify({ terminalCommand, terminalThread, terminalTurn, releaseAt, visibleBeforeRelease,
          firstPaint, snapshotTraceId, historyRequestId, failedJournal, stages: spans().filter(row =>
            (row.stage === "client-submit" ? row.outcome === "started" : row.outcome === "succeeded")
            && ["client-submit", "durable-intake-commit", "opencode-accept", "terminal-commit",
              "opencode-terminal-observed", "terminal-command-ledger", "terminal-history-phases"].includes(row.stage)) }));
        assert.ok(visibleBeforeRelease && firstPaint.at < releaseAt && firstPaint.at < historyWrite.at,
          "the open chat painted the exact final before history persistence");
      } finally {
        terminalTrace.close();
        runtime.close();
      }
      await page.goto("about:blank");
      await stopHub();
      await writeFile(journalRecovered, "");
      startHub();
      await waitReady();
      const reopenedRuntime = new DatabaseSync(path.join(dataDir, "runtime.sqlite"), { readOnly: true });
      const reopenedJournal = new DatabaseSync(path.join(dataDir, "journal.sqlite"), { readOnly: true });
      try {
        await waitFor(() => {
          const result = reopenedRuntime.prepare(`SELECT state, command_state FROM provider_turn_terminal_outbox
            WHERE provider = 'opencode' AND thread_id = ? AND turn_id = ? AND terminal_revision = 1`)
            .get(terminalThread, terminalTurn);
          return result?.state === "delivered" && result.command_state === "acked";
        }, "same terminal receipt projected after restart", 20_000);
        const records = reopenedJournal.prepare(`SELECT record_json FROM journal_records
          WHERE provider = 'opencode' AND thread_id = ? AND turn_id = ?`).all(terminalThread, terminalTurn);
        assert.equal(records.length, 1);
        const record = JSON.parse(records[0].record_json);
        assert.equal(record.projectRoot, projectRoot);
        assert.equal(record.clientUserMessageId, terminalCommand);
        for (const { turn } of managed) {
          const recorded = reopenedJournal.prepare(`SELECT COUNT(*) AS count FROM journal_records
            WHERE provider = 'opencode' AND turn_id = ? AND project_root = ?`).get(turn.id, projectRoot);
          assert.equal(recorded.count, 1, `ordinary managed turn ${turn.id} projected once`);
        }
      } finally {
        reopenedRuntime.close();
        reopenedJournal.close();
      }
      await openHubPage();
      await terminalTab.click();
      await final.waitFor({ state: "visible" });
      assert.equal(await final.count(), 1);
      for (const { read, turn } of managed) {
        const persisted = (await read()).items.find(item => item.id === turn.id);
        assert.equal(persisted.answer, turn.answer);
        assert.deepEqual(persisted.activityGroups, turn.activityGroups);
        const messages = items => items.map(({ responseAnnotationRequest, ...message }) =>
          responseAnnotationRequest ? { ...message, responseAnnotationRequest } : message);
        assert.deepEqual(messages(persisted.messages), messages(turn.messages));
      }
      const oldHistory = await control("task-history", { provider, threadId, limit: 10 });
      assert.equal(oldHistory.items.find(item => item.id === firstTerminal.id)?.answer, firstTerminal.answer);
      assert.equal(requests, 11, "reopen reads the saved results without re-sending");
      assert.deepEqual(errors, []);
      return;
    }
    for (const [index, order] of ["first", "second", "after stop"].entries()) {
      if (order === "after stop") {
        const attempt = await control("send-message", { ...ref, clientUserMessageId: "opencode-desktop-held", text: "hold this turn" });
        assert.equal(attempt.accepted, true);
        await waitFor(() => requests === 3, "OpenCode Desktop sends the held request");
        await held.promise;
        const stopped = await control("cancel-run", ref);
        assert.equal(stopped.stopRequested, true);
        await waitFor(async () => (await activeTask())?.running === false, "OpenCode Desktop records the abort");
      }
      const clientUserMessageId = `opencode-desktop-${order.replaceAll(" ", "-")}`;
      const sent = await control("send-message", { ...ref, clientUserMessageId, text: `desktop ${order} prompt` });
      assert.equal(sent.accepted, true);
      if (order === "first") {
        await waitFor(async () => (await activeTask())?.run?.response?.trim() === "desktop", "OpenCode Desktop receives partial text");
        firstDelta.resolve();
      }
      const history = await waitFor(async () => {
        const result = await control("task-history", { ...ref, limit: 10 });
        return result.items.some(item => item.completed && item.messages.some(message =>
          message.role === "agent" && message.text === `desktop ${order} answer`)) && result;
      }, `OpenCode desktop history ${order}`, 20_000);
      const answers = history.items.filter(item => item.completed).flatMap(item => item.messages)
        .filter(message => message.role === "agent" && message.text?.includes("answer"));
      assert.equal(answers.length, index + 1);
      assert.equal(history.threadId, threadId);
      assertRules(openAIWire.get(order === "after stop" ? 4 : index + 1),
        order === "first" ? originalRule : updatedRule, `desktop ${order} prompt`);
      if (order === "first") await control("update-stream-rules", { streamId, content: updatedRule });
    }
    assert.equal(requests, 4);
    const recoveries = owner.diagnostics().stderr.match(/OpenCode reconnected after an unanswered idle read/gu)?.length ?? 0;
    assert.ok(recoveries <= 1);
    t.diagnostic(`OpenCode idle reconnects after cancel: ${recoveries}`);

    await page.goto("about:blank");
    await stopHub();
    startHub();
    await waitReady();
    await openHubPage();
    await page.getByText("desktop after stop answer", { exact: true }).first().waitFor({ state: "attached" });
    await openAccounts();
    await accountSummary.getByText("OpenAI", { exact: true }).waitFor();
    await sendAndProve(ref, "openai-after-hub-restart", "openai answer 5");
    await openProviderDialog();
    assert.equal(await providerSearch.inputValue(), "");
    await savedProviders.getByRole("button", { name: "OpenAI", exact: true }).waitFor();
    await saveKey("Anthropic", anthropicKey);
    if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "providers-dialog.png") });
    }
    await closeProviderDialog();
    const vaultPath = path.join(dataDir, "opencode", "vault", "credentials.json");
    const saved = JSON.parse(await readFile(vaultPath, "utf8"));
    const creationTrace = "fixture-opencode-external-create";
    const second = (await control("new-task", { provider: "opencode", workspaceId, clientTraceId: creationTrace,
      settings: { workingDirectory: externalDirectory, model: `anthropic/${anthropicModel}` } })).createdTask;
    assert.equal(second.projectRoot, externalDirectory);
    const secondRef = { provider: second.provider, streamId: second.streamId, threadId: second.threadId };
    await control("update-stream-rules", { streamId: second.streamId, content: independentRule });
    await sendAndProve(secondRef, "anthropic-initial", "anthropic exact answer 1");
    assertRules(anthropicWire.get(1), independentRule, "anthropic-initial");
    const moveTrace = "fixture-opencode-external-move";
    const { createdWorkspace: destination } = await control("create-workspace", { name: "OpenCode move destination" });
    const moved = await control("move-stream", { streamId: second.streamId,
      workspaceId: destination.workspace.id, clientTraceId: moveTrace });
    assert.ok(moved.workspaces.find(workspace => workspace.id === destination.workspace.id)
      .streams.some(stream => stream.id === second.streamId));
    await control("move-stream", { streamId: second.streamId, workspaceId });
    await control("select-task", { ...ref, deferSnapshot: true });
    const openedExternal = await control("open-task", { ...secondRef, limit: 10 });
    assert.equal(openedExternal.selectionChanged, true);
    assert.equal(openedExternal.history.threadId, second.threadId);
    assert.ok(openedExternal.history.items.some(item =>
      item.messages.some(message => message.role === "agent" && message.text === "anthropic exact answer 1")));
    await control("select-task", { ...ref, deferSnapshot: true });
    assert.equal((await control("select-task", { ...secondRef, deferSnapshot: true })).selectionChanged, true);
    const traceDb = new DatabaseSync(path.join(dataDir, "command-traces.sqlite"), { readOnly: true });
    try {
      const readStages = traceDb.prepare("SELECT stage FROM command_trace_spans WHERE command_id = ? AND outcome = 'succeeded'");
      await waitFor(() => {
        const stages = id => new Set(readStages.all(id).map(row => row.stage));
        return ["workspace-move-catalog-write", "workspace-move-state-save", "workspace-move-snapshot"]
          .every(stage => stages(moveTrace).has(stage))
          && ["task-create-catalog-stream", "task-create-preparation", "task-create-provider",
            "task-create-catalog-bind", "task-create-state-save", "task-create-snapshot"]
            .every(stage => stages(creationTrace).has(stage));
      }, "Original create/move command IDs retain stage timings");
    } finally { traceDb.close(); }
    await page.locator('[data-view-button="chat"]').click();
    const secondTab = page.locator(`[data-stream-tab-id="${second.streamId}"]:visible`);
    await secondTab.click();
    await page.locator(`[data-stream-tab-id="${second.streamId}"][data-current]:visible`).waitFor();
    const externalAnswer = page.locator(".msg-agent").filter({ hasText: "anthropic exact answer 1" });
    await externalAnswer.getByText("OpenCode", { exact: true }).waitFor();
    const streamSettings = page.locator("[data-dialog-settings-toggle]");
    await streamSettings.click();
    const modelButton = page.getByRole("button", { name: "Модель", exact: true });
    await page.setViewportSize({ width: 430, height: 680 });
    await modelButton.click();
    const labels = similarModelNames.map(name => `OpenAI · ${name}`);
    const firstOption = page.getByRole("option", { name: labels[0], exact: true });
    const secondOption = page.getByRole("option", { name: labels[1], exact: true });
    await firstOption.waitFor();
    const modelMenu = page.getByRole("listbox", { name: "Модель", exact: true });
    await modelMenu.evaluate((menu, expected) => {
      const box = menu.getBoundingClientRect();
      if (box.top < 0 || box.left < 0 || box.bottom > innerHeight || box.right > innerWidth
        || menu.scrollHeight <= menu.clientHeight || menu.scrollWidth > menu.clientWidth) {
        throw new Error("OpenCode model menu must scroll vertically inside the viewport");
      }
      for (const label of expected) {
        const option = [...menu.querySelectorAll('[role="option"]')].find(item => item.textContent === label);
        const range = document.createRange();
        range.selectNodeContents(option);
        const lines = [...range.getClientRects()];
        const optionBox = option.getBoundingClientRect();
        if (!lines.length || lines.some(line => line.left < optionBox.left - 1 || line.right > optionBox.right + 1
          || line.top < optionBox.top - 1 || line.bottom > optionBox.bottom + 1)) {
          throw new Error(`OpenCode model label is clipped: ${label}`);
        }
      }
    }, labels);
    await firstOption.click();
    await modelButton.getByText(labels[0], { exact: true }).waitFor();
    await modelButton.press("Enter");
    await page.waitForFunction(label => document.activeElement?.textContent === label, labels[0]);
    await firstOption.press("ArrowDown");
    await page.waitForFunction(label => document.activeElement?.textContent === label, labels[1]);
    await secondOption.press("Enter");
    await modelButton.getByText(labels[1], { exact: true }).waitFor();
    assert.equal(await modelButton.locator(".themed-select-value").evaluate(label => {
      const range = document.createRange();
      range.selectNodeContents(label);
      const fragments = [...range.getClientRects()];
      const box = label.getBoundingClientRect();
      return fragments.length > 0 && fragments.every(fragment =>
        fragment.left >= box.left - 1 && fragment.right <= box.right + 1
        && fragment.top >= box.top - 1 && fragment.bottom <= box.bottom + 1);
    }), true);
    await modelButton.click();
    if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "models-narrow.png") });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    const anthropicOption = page.getByRole("option", { name: "Anthropic · Claude Sonnet 4.6", exact: true });
    const updated = page.waitForResponse(response => response.request().method() === "POST"
      && response.url().endsWith("/api/control") && response.request().postDataJSON()?.action === "update-stream-settings");
    await anthropicOption.click();
    assert.equal((await updated).ok(), true);

    const hubPid = owner.child.pid;
    catalogRevision = 2;
    await refreshVendorCache();
    const refreshedCache = await readFile(catalogFile, "utf8");
    await modelButton.click();
    const addedOption = page.getByRole("option", { name: "Anthropic · Catalog refresh fixture", exact: true });
    await addedOption.waitFor();
    assert.equal(await anthropicOption.getAttribute("aria-selected"), "true");
    assert.equal(owner.child.pid, hubPid);

    catalogUnavailable = true;
    await modelButton.click();
    await refreshVendorCache();
    assert.equal(await readFile(catalogFile, "utf8"), refreshedCache);
    await modelButton.click();
    await addedOption.waitFor();
    assert.equal(await anthropicOption.getAttribute("aria-selected"), "true");
    t.diagnostic("Official Models.dev refresh added an option without restarting Hub; HTTP 503 preserved the cache and selection");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await openAccounts();
    await openProviderDialog();
    expectedOpenAIKey = updatedOpenAIKey;
    await saveKey("OpenAI", updatedOpenAIKey, true);
    assert.equal(JSON.parse(await readFile(vaultPath, "utf8")).keys.anthropic, saved.keys.anthropic);
    const attachmentRoot = path.join(root, "attachments");
    await mkdir(attachmentRoot, { recursive: true });
    const ignoredFile = path.join(attachmentRoot, "retained-fixture.zip");
    const image = path.join(attachmentRoot, createAttachmentStorageName("проверка %.png"));
    const pdf = path.join(attachmentRoot, createAttachmentStorageName("отчёт.pdf"));
    const scan = path.join(attachmentRoot, createAttachmentStorageName("скан.pdf"));
    const docx = path.join(attachmentRoot, createAttachmentStorageName("документ.docx"));
    const zip = path.join(attachmentRoot, createAttachmentStorageName("архив.zip"));
    const text = path.join(attachmentRoot, createAttachmentStorageName("заметка.md"));
    attachedPaths = [image, pdf, docx, zip, text, scan];
    await writeFile(ignoredFile, "this attachment must remain available");
    await writeFile(image, Buffer.from(imageBase64, "base64"));
    await writeFile(pdf, pdfFixture());
    await writeFile(scan, pdfFixture({ scanned: true }));
    await writeFile(docx, docxFixture());
    await writeFile(zip, zipFixture([["nested/папка.txt", zipControl]]));
    await writeFile(text, textControl);
    await control("send-message", { ...ref, clientUserMessageId: "opencode-unsupported-attachment",
      text: "retain this message", attachments: [ignoredFile] });
    const rejected = await waitFor(async () => (await control("snapshot")).deferredInputs
      ?.find(item => item.lastError?.includes("OpenCode не удалось прочитать PDF, DOCX или ZIP")), "OpenCode archive refusal is visible");
    assert.match(rejected.lastError, /вложения сохранены/u);
    assert.equal(await readFile(ignoredFile, "utf8"), "this attachment must remain available");
    assert.equal(requests, 5);
    await control("send-message", { ...secondRef, clientUserMessageId: "opencode-image-model-refusal",
      text: "retain this image", attachments: [image] });
    await waitFor(async () => (await control("snapshot")).deferredInputs
      ?.some(item => item.lastError?.includes("модель OpenCode не принимает изображения")),
    "OpenCode non-vision model refusal is visible");
    assert.equal(anthropicRequests, 1);
    assert.equal(await readFile(image, "base64"), imageBase64);
    await Promise.all([
      sendAndProve(ref, "openai-updated-with-documents", documentAnswer, attachedPaths),
      sendAndProve(secondRef, "anthropic-after-openai-update", "anthropic exact answer 2", [pdf]),
    ]);
    assertRules(openAIWire.get(6), updatedRule, "openai-updated-with-documents");
    assertRules(anthropicWire.get(2), independentRule, "anthropic-after-openai-update");
    t.diagnostic("Observed ordered Hub rules on OpenAI and Anthropic system channels, including replacement and Stream isolation");
    t.diagnostic("Managed OpenCode read PDF, DOCX and a ZIP member with the image and UTF-8 attachments intact.");
    t.diagnostic("Rejected malformed ZIP and an image on a non-vision model before POST; both lanes accepted their next input");
    t.diagnostic("First and repeated turns ran in the inherited Git folder and a separate selected non-Git folder.");
    const openAICiphertext = JSON.parse(await readFile(vaultPath, "utf8")).keys.openai;
    catalogUnavailable = false;
    catalogRevision = 3;
    await refreshVendorCache();
    await closeProviderDialog();
    await openProviderDialog();
    await savedProviders.getByRole("button", { name: "anthropic", exact: true }).click();
    const orphanRemove = providerDialog.getByRole("button", { name: "Удалить ключ anthropic", exact: true });
    await orphanRemove.waitFor();
    assert.equal(await keyInput.isVisible(), false);
    const orphan = (await control("opencode-credentials")).providers.find(provider => provider.id === "anthropic");
    assert.deepEqual(orphan, { id: "anthropic", name: "anthropic", available: false, saved: true, connected: false,
      models: [], monthlyBudget: null, monthlySpend: null });
    await assert.rejects(control("opencode-credentials", { operation: "save", provider: "anthropic", key: anthropicKey }),
      /Укажите API-провайдера и ключ/u);
    await orphanRemove.click();
    await providerDialog.getByRole("status").filter({ hasText: "Ключ удалён" }).waitFor();
    await orphanRemove.waitFor({ state: "hidden" });
    assert.equal(await accountSummary.getByText("anthropic", { exact: true }).count(), 0);
    assert.equal(await savedProviders.getByRole("button", { name: "anthropic", exact: true }).count(), 0);
    const afterRemoval = JSON.parse(await readFile(vaultPath, "utf8")).keys;
    assert.equal(afterRemoval.anthropic, null);
    assert.equal(afterRemoval.openai, openAICiphertext);
    await sendAndProve(ref, "openai-after-anthropic-delete", "openai answer 7");

    await savedProviders.getByRole("button", { name: "OpenAI", exact: true }).click();
    await providerDialog.getByRole("button", { name: "Удалить ключ OpenAI", exact: true }).click();
    await providerDialog.getByRole("status").filter({ hasText: "Ключ удалён" }).waitFor();
    await accountSummary.getByText("Ключи пока не добавлены").waitFor({ state: "attached" });
    await closeProviderDialog();
    await openProviderDialog();
    assert.equal(await keyInput.isVisible(), false);
    assert.equal(await providerSearch.inputValue(), "");
    await closeProviderDialog();
    assert.deepEqual(errors, []);
    await page.goto("about:blank");
    await stopHub();
    catalogRevision = 2;
    await refreshVendorCache();
    startHub();
    await waitReady();
    const restored = (await control("opencode-credentials")).providers.find(provider => provider.id === "anthropic");
    assert.deepEqual(restored, { id: "anthropic", name: "Anthropic", available: true, saved: false, connected: false,
      models: [], monthlyBudget: null, monthlySpend: null });
    const finalVault = await readFile(vaultPath, "utf8");
    assert.equal(JSON.parse(finalVault).keys.openai, null);
    assert.equal(JSON.parse(finalVault).keys.anthropic, null);
    assert.equal(anthropicRequests, 2);
    assert.equal(requests, 7);
    t.diagnostic("Removed the orphaned Anthropic key from Accounts, preserved OpenAI, and kept the tombstone after reopening Hub");
    const exposed = JSON.stringify(await control("snapshot")) + await page.locator("body").innerText()
      + owner.diagnostics().stderr + owner.diagnostics().stdout + finalVault;
    for (const secret of [initialOpenAIKey, updatedOpenAIKey, anthropicKey]) assert.ok(!exposed.includes(secret));
  } catch (error) {
    if (page) t.diagnostic(JSON.stringify(await page.evaluate(() => ({
      view: document.querySelector("[data-view]")?.dataset.view,
      accountHidden: document.querySelector("[data-opencode-account]")?.hidden,
      providerDialogOpen: document.querySelector("[data-opencode-providers]")?.open,
      status: document.querySelector("[data-opencode-credentials-status]")?.textContent,
      streamSettingsOpen: document.querySelector("[data-dialog-settings]")?.open,
      catalogSettings: [...document.querySelectorAll('select[data-dialog-options="model"], select[data-dialog-options="reasoning"]')]
        .map(select => ({ value: select.value, disabled: select.disabled, message: select.selectedOptions[0]?.textContent })),
    })).catch(() => null)));
    throw owner.failure(error);
  } finally {
    firstDelta.resolve();
    releaseManualAnswer.resolve();
    if (manualSteer) {
      await writeFile(manualEligibilityRelease, "").catch(() => {});
      await writeFile(manualRetireRelease, "").catch(() => {});
      await writeFile(manualSteerSend, "").catch(() => {});
      await writeFile(shellReleased, "").catch(() => {});
    }
    await browser?.close();
    if (owner.child?.connected) {
      owner.child.send("shutdown");
      await waitFor(() => !owner.child?.connected, "OpenCode Hub shutdown", 8_000).catch(() => {});
    }
    await owner.stop();
    await telegram.stop();
    upstream.closeAllConnections();
    upstream.close();
    await cleanupE2eTemporaryRoot(root);
  }
}

const manualSteerTest = "OpenCode manual steer returns before a held native shell applies it";
const cancelManualSteerTest = "OpenCode cancels the exact manual steer inbox after the original turn stops";
const heldShellExecutable = process.env.AGENT_HUB_TEST_OPENCODE_263_EXECUTABLE;
const heldShellProfile = "v2-update-heldShell";
for (const name of [manualSteerTest, cancelManualSteerTest]) {
  test(name, {
    skip: !heldShellExecutable || process.platform !== "win32", timeout: 120_000,
  }, t => openCodeBrowserFixture(heldShellExecutable, true, t));
}

async function installHeldShellOpenCode(root, executable) {
  const relative = "toolchains/opencode/2.6.3/opencode.exe";
  const binary = path.join(root, relative);
  const profileDirectory = path.join(root, "data", "opencode");
  const { copyFile } = await import("node:fs/promises");
  const { createReadStream } = await import("node:fs");
  await mkdir(path.dirname(binary), { recursive: true });
  await mkdir(path.join(profileDirectory, heldShellProfile), { recursive: true });
  await copyFile(executable, binary);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  await writeFile(path.join(profileDirectory, "managed-release.json"), JSON.stringify({
    profile: heldShellProfile, version: "2.6.3", executableSha256: hash.digest("hex"),
  }));
  return relative;
}

for (const [generation, toolExecutable] of [["V1", executable], ["V2", v2Executable]]) {
  test(`native Hub catalog and durable tools work from two managed OpenCode ${generation} Streams in the same directory`, {
    skip: !toolExecutable || process.platform !== "win32", timeout: 65_000,
  }, nativeHubToolFixture.bind(null, toolExecutable));
}

test("OpenCode 2.4.5 continues an active Hub Claim in the issued worktree", {
  skip: !v2Executable || process.platform !== "win32", timeout: 60_000,
}, async t => {
  const { TaskBoardService } = await import("../../src/application/task-board-service.mjs");
  const { TaskBoardStore } = await import("../../src/infrastructure/persistence/task-board-store.mjs");
  const { WorkspaceCatalogStore } = await import("../../src/infrastructure/persistence/workspace-catalog-store.mjs");
  const { TaskGitWorkspaceService } = await import("../../src/infrastructure/filesystem/task-git-workspace.mjs");
  const { initializeTaskGitRepository } = await import("../helpers/task-git-unproven-process.mjs");
  const root = await mkdtemp(path.join(tmpdir(), "hub-opencode-claim-"));
  const projectRoot = path.join(root, "repo");
  const databaseFile = path.join(root, "runtime.sqlite");
  const catalog = new WorkspaceCatalogStore({ databaseFile });
  const taskStore = new TaskBoardStore({ databaseFile });
  const tasks = new TaskBoardService({ store: taskStore, workspaceCatalog: catalog });
  let currentRun, task, worktree, server, terminal, sawOutsideDenial, claimReceipt;
  const requestId = "native-active-claim";
  const outsideFile = path.join(root, "outside.txt");
  const upstream = createServer((req, res) => void (async () => {
    const baseURL = `http://127.0.0.1:${upstream.address().port}/v1`;
    if (req.method === "GET" && (req.url === "/api.json" || req.url.startsWith("/experimental/v2.0/api.json"))) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        openai: {
          id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], npm: "@ai-sdk/openai", api: baseURL,
          models: { [OPEN_CODE_MODEL]: { id: OPEN_CODE_MODEL, name: "Fixture model", tool_call: true,
            limit: { context: 128_000, output: 8_192 }, provider: { npm: "@ai-sdk/openai", api: baseURL } } },
        },
      }));
      return;
    }
    if (req.method !== "POST") { res.writeHead(404).end(); return; }
    assert.equal(req.url, "/v1/responses");
    const { input } = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString("utf8"));
    if (input.some(item => item.role === "developer" && item.content?.startsWith?.("You name conversations"))) {
      return textResponse(res, "title", "Synthetic title");
    }
    const outputs = input.filter(item => item.type === "function_call_output");
    const last = outputs.at(-1)?.output;
    const tool = (name, args) => toolResponse(res, outputs.length + 1, name, args);
    if (!outputs.length) return tool("read", { path: outsideFile });
    if (outputs.length === 1) {
      assert.match(JSON.stringify(last), /external_directory/u);
      sawOutsideDenial = true;
      return tool("hub_task_claim", { task_id: task.id, request_id: requestId });
    }
    if (!worktree) {
      const result = JSON.parse(last);
      assert.equal(result.taskOperation.requestId, requestId);
      if (!result.taskOperation.terminal) return tool("hub_task_operation_get", { operation_request_id: requestId });
      assert.equal(result.taskOperation.status, "succeeded", JSON.stringify(result));
      assert.equal(result.result.claimedTurnId, currentRun.turnId);
      assert.equal(result.result.requiresWorktreeStart, undefined);
      claimReceipt = result;
      worktree = result.result.gitWorkspace;
      return tool("read", { path: path.join(worktree.projectRoot, "app.txt") });
    }
    const recentTool = input.filter(item => item.type === "function_call").at(-1)?.name;
    if (recentTool === "read") {
      assert.match(JSON.stringify(last), /\bmain\b/u);
      const file = path.join(worktree.projectRoot, "app.txt");
      return tool("patch", {
        patchText: `*** Begin Patch\n*** Update File: ${file}\n@@\n-main\n+changed after Claim\n*** End Patch`,
      });
    }
    if (recentTool === "patch") {
      assert.equal(await readFile(path.join(worktree.projectRoot, "app.txt"), "utf8"), "changed after Claim\n", JSON.stringify(last));
      return tool("shell", { command: "git branch --show-current", workdir: worktree.projectRoot });
    }
    assert.equal(recentTool, "shell");
    assert.equal(JSON.stringify(last).includes(worktree.branch), true, JSON.stringify(last));
    return textResponse(res, outputs.length + 1, "Continued the original turn");
  })().catch(error => {
    t.diagnostic(error.stack);
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }));
  try {
    await initializeTaskGitRepository(projectRoot);
    await writeFile(outsideFile, "outside fixture");
    await catalog.load();
    const workspace = await catalog.createWorkspace({ name: "Claim fixture", settings: { workingDirectory: projectRoot } });
    const stream = await catalog.createStream({ workspaceId: workspace.id, name: "OpenCode", settings: { provider: "opencode" } });
    task = await tasks.create({ text: "Fixture task", bucket: "workspace", workspaceId: workspace.id });
    const taskGitWorkspaces = new TaskGitWorkspaceService({
      dataDir: path.join(root, "data"), readPublication: async () => null, recordTiming() {},
    });
    const hub = new HubMcpService({
      workspaceCatalog: catalog, taskBoard: tasks, taskGitWorkspaces, workLog: { threadTurns: () => [] },
      attachmentDirectory: root, secret: "synthetic-claim-secret", reconcilePendingOnStartup: false,
    });
    hub.setActiveRuns(() => currentRun ? [currentRun] : []);
    const mcp = new HubMcpServer({ service: hub, secret: "synthetic-claim-endpoint" });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const origin = `http://127.0.0.1:${upstream.address().port}`;
    server = new OpenCodeServer({
      config: { executable: v2Executable, allowTools: false }, profileDirectory: path.join(root, "opencode"),
      credential: () => "synthetic-only", baseURL: origin + "/v1", modelsURL: origin,
    });
    const adapter = createOpenCodeProvider({
      server, saveState: async () => {}, reindexRun() {}, complete: async (run, result) => { terminal = { run, result }; },
      resolveModel: connection => server.modelFor(connection, `openai/${OPEN_CODE_MODEL}`, { mode: "default", autoApprove: true }),
      listHubTools: () => hub.tools(),
      readClaimedProjectRoot: run => hub.openCodeClaimedProjectRoot(run),
      callHubTool: (run, tool, args, callID) => mcp.callBoundTool(tool, { ...args, context_token: hub.contextToken(run) }, callID),
    });
    hub.setOpenCodeSupportsActiveClaim(adapter.supportsActiveClaim);
    const connection = await server.connect();
    const request = connection.request;
    connection.request = (route, options) => {
      if (options?.method === "PATCH" && route.startsWith("/api/session/")) {
        throw new Error("Fixture refuses native session mutations");
      }
      return request(route, options);
    };
    await waitFor(async () => (await server.providers(connection, { refresh: true }))
      .find(row => row.id === "openai")?.models.length, "Claim fixture model");
    const original = await adapter.createTask({ projectRoot });
    await catalog.bindThread({ streamId: stream.id, provider: original.provider, threadId: original.threadId, projectRoot });
    currentRun = createManagedTaskRun({ ...original, streamId: stream.id, workspaceId: workspace.id, clientUserMessageId: requestId });
    await adapter.launchTurn(currentRun, "Claim the fixture and edit its copy");
    const turnId = currentRun.turnId;
    await waitFor(() => terminal, "Claim turn terminal", 25_000);
    assert.equal(sawOutsideDenial, true);
    assert.equal(terminal.run.threadId, original.threadId);
    assert.equal(terminal.run.turnId, turnId);
    assert.equal(terminal.result.answer, "Continued the original turn");
    const session = await connection.request(`/api/session/${original.threadId}`, { directory: original.projectRoot });
    assert.equal(session.data.id, original.threadId);
    assert.equal(path.relative(original.projectRoot, session.data.location.directory), "");
    const retained = await hub.call("hub_task_operation_get", {
      context_token: hub.contextToken(currentRun), operation_request_id: requestId,
    });
    assert.deepEqual(retained.result, claimReceipt.result);
    assert.equal(retained.taskOperation.status, "succeeded");
    assert.equal(tasks.task(task.id).assignedStartPending, undefined);
    assert.equal(await readFile(path.join(projectRoot, "app.txt"), "utf8"), "main\n");
  } finally {
    await server?.close();
    upstream.closeAllConnections();
    upstream.close();
    catalog.close();
    taskStore.close();
    await cleanupE2eTemporaryRoot(root);
  }
});

async function nativeHubToolFixture(toolExecutable, t) {
  const { randomBytes } = await import("node:crypto");
  const { openCodeV2Route, readOpenCodeV2Turn } = await import("../../src/providers/opencode/opencode-v2-session.mjs");
  const { CodexEmbeddedBrowser } = await import("../../src/providers/codex/codex-embedded-browser.mjs");
  const { launchEmbeddedChromium } = await import("../../src/infrastructure/process/embedded-chromium.mjs");
  const { TaskBoardService } = await import("../../src/application/task-board-service.mjs");
  const { TaskBoardStore } = await import("../../src/infrastructure/persistence/task-board-store.mjs");
  const { WorkspaceCatalogStore } = await import("../../src/infrastructure/persistence/workspace-catalog-store.mjs");
  const root = await mkdtemp(path.join(tmpdir(), "hub-opencode-tools-"));
  const projectRoot = path.join(root, "repo");
  await mkdir(projectRoot);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: projectRoot, windowsHide: true }).status, 0);
  const databaseFile = path.join(root, "runtime.sqlite");
  const catalog = new WorkspaceCatalogStore({ databaseFile });
  const taskStore = new TaskBoardStore({ databaseFile });
  const tasks = new TaskBoardService({ store: taskStore, workspaceCatalog: catalog });
  await catalog.load();
  const browserCache = process.env.AGENT_HUB_TEST_CHROMIUM_CACHE;
  const browserSessions = new CodexEmbeddedBrowser({ dataDir: root,
    ...(browserCache && { launch: (directory, signal, options) => launchEmbeddedChromium(directory, signal, browserCache, options) }),
  });
  const stepsPerStream = browserCache ? 14 : 8;
  const hub = new HubMcpService({
    browserSessions,
    workspaceCatalog: catalog, taskBoard: tasks, workLog: { threadTurns: () => [] },
    attachmentDirectory: root, secret: randomBytes(32).toString("base64url"), reconcilePendingOnStartup: false,
  });
  const mcp = new HubMcpServer({ service: hub, secret: "synthetic-tool-endpoint" });
  const workspace = await catalog.createWorkspace({ name: "Synthetic workspace", settings: { workingDirectory: projectRoot } });
  const streams = await Promise.all(["First native Stream", "Second native Stream"].map(
    name => catalog.createStream({ workspaceId: workspace.id, name })));
  const task = await tasks.create({ text: "Synthetic native Task", bucket: "workspace", workspaceId: workspace.id });
  const observed = [];
  const missingTaskId = "00000000-0000-0000-0000-000000000000";
  const failedCalls = new Map();
  let currentRun;
  const completed = new Map();
  let requests = 0;
  let providerServer, origin;
  const upstream = createServer((req, res) => void (async () => {
    if (req.method === "GET" && (req.url === "/api.json" || req.url.startsWith("/experimental/v2.0/api.json"))) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ openai: { id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"],
        npm: "@ai-sdk/openai", api: origin + "/v1", models: {
          [OPEN_CODE_MODEL]: {
            id: OPEN_CODE_MODEL, name: "Fixture model", release_date: "2026-01-01",
            reasoning: false, attachment: true, tool_call: true, temperature: true,
            modalities: { input: ["text", "image"], output: ["text"] },
            limit: { context: 128_000, output: 8_192 },
            provider: { npm: "@ai-sdk/openai", api: origin + "/v1" },
          },
        },
      } }));
      return;
    }
    if (req.method === "GET" && /^\/native-browser\/[01]$/u.test(req.url)) {
      res.writeHead(200, { "content-type": "text/html" }).end(`<h1>Native browser marker ${req.url.at(-1)}</h1>`);
      return;
    }
    if (req.method !== "POST") { res.writeHead(404).end(); return; }
    assert.equal(req.url, "/v1/responses");
    const wire = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString("utf8"));
    assert.doesNotMatch(JSON.stringify(wire), /eyJ2Ijox[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|"context_token"\s*:/u);
    if (wire.input?.some(item => item.role === "developer" && item.content?.startsWith?.("You name conversations"))) {
      return textResponse(res, "title", "Synthetic title");
    }
    requests++;
    const index = Math.floor((requests - 1) / stepsPerStream);
    const step = (requests - 1) % stepsPerStream;
    const stream = streams[index];
    const requestId = "fixture-native-task-update-" + index;
    const updatedTitle = "Updated by native Hub tool " + index;
    const result = () => wire.input.filter(item => item.type === "function_call_output").at(-1)?.output;
    if (step === 0) {
      const names = new Set(wire.tools.map(item => item.name));
      assert.deepEqual([...names].filter(name => name.startsWith("hub_")).sort(),
        hub.tools().map(tool => tool.name).sort());
      assert.ok(!["bash", "apply_patch", "shell", "patch"].some(name => names.has(name)));
      const update = wire.tools.find(tool => tool.name === "hub_task_update");
      assert.ok(update.parameters.required.includes("request_id"));
      toolResponse(res, requests, "hub_context_get", {});
    } else if (step === 1) {
      assert.ok(JSON.stringify(result()).includes(stream.name ?? stream.displayName));
      toolResponse(res, requests, "hub_tasks_list", {});
    } else if (step === 2) {
      assert.ok(JSON.stringify(result()).includes(task.id));
      toolResponse(res, requests, "hub_task_get", { task_id: missingTaskId });
    } else if (step === 3) {
      assert.match(JSON.stringify(result()), /task not found|\u0417\u0430\u0434\u0430\u0447\u0430 \u043d\u0435 \u043d\u0430\u0439\u0434\u0435\u043d\u0430/u);
      const { sessionID, messageID, callID } = failedCalls.get(currentRun.threadId);
      const connection = await providerServer.connect();
      let errorPart;
      if (connection.v2) {
        const view = await readOpenCodeV2Turn(connection.request, openCodeV2Route(sessionID), projectRoot, currentRun.turnId);
        errorPart = view.steps.find(item => item.id === messageID).content.find(part => part.id === callID);
      } else {
        const route = "/session/" + encodeURIComponent(sessionID) + "/message/" + encodeURIComponent(messageID);
        const message = await connection.request(route, { directory: projectRoot });
        errorPart = message.parts.find(part => part.callID === callID);
      }
      assert.equal(errorPart.state.status, "error");
      toolResponse(res, requests, "hub_task_update", { task_id: task.id, title: updatedTitle, request_id: requestId });
    } else if (step === 4) {
      assert.equal(JSON.parse(result()).taskOperation.requestId, requestId);
      toolResponse(res, requests, "hub_task_update", { task_id: task.id, title: updatedTitle, request_id: requestId });
    } else if (step === 5) {
      assert.equal(JSON.parse(result()).taskOperation.requestId, requestId);
      toolResponse(res, requests, "hub_task_operation_get", { operation_request_id: requestId });
    } else if (step === 6) {
      const receipt = JSON.parse(result());
      assert.equal(receipt.taskOperation.status, "succeeded");
      assert.equal(tasks.task(task.id).title, updatedTitle);
      assert.equal(tasks.task(task.id).revision, task.revision + index + 1);
      toolResponse(res, requests, "hub_task_get", { task_id: task.id });
    } else if (step === 7) {
      assert.equal(JSON.parse(result()).title, updatedTitle);
      if (!browserCache) return textResponse(res, requests, "Native tools completed");
      toolResponse(res, requests, "hub_browser_session", { action: "connect", mode: "headless" });
    } else if (step === 8) {
      assert.equal(JSON.parse(result()).mode, "headless");
      await waitFor(async () => (await browserSessions.manage({
        provider: "opencode", streamId: stream.id, workspaceId: workspace.id,
      }, { action: "status" })).state === "ready", "native Hub Chromium ready");
      toolResponse(res, requests, "hub_browser_call", {
        name: "browser_tabs", arguments: { action: "new", url: origin + "/native-browser/" + index },
      });
    } else if (step === 9) {
      assert.ok(JSON.stringify(result()).includes("/native-browser/" + index));
      toolResponse(res, requests, "hub_browser_call", { name: "browser_snapshot", arguments: {} });
    } else if (step === 10) {
      assert.match(JSON.stringify(result()), new RegExp("Native browser marker " + index, "u"));
      toolResponse(res, requests, "hub_browser_call", {
        name: "browser_take_screenshot", arguments: { type: "png", filename: "native-tool.png" },
      });
    } else if (step === 11) {
      assert.match(JSON.stringify(result()), /native-tool\.png/u);
      const output = createHash("sha256").update(stream.id).digest("hex");
      const screenshot = await readFile(path.join(browserSessions.directory, "outputs", output, "native-tool.png"));
      assert.equal(screenshot.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      toolResponse(res, requests, "hub_browser_call", {
        name: "browser_tabs", arguments: index ? { action: "close", index: 0 } : { action: "list" },
      });
    } else if (step === 12) {
      if (index) assert.match(JSON.stringify(result()), /close only tabs it opened/u);
      toolResponse(res, requests, "hub_browser_session", { action: "status" });
    } else {
      assert.equal(JSON.parse(result()).state, "ready");
      await textResponse(res, requests, "Native tools completed");
    }
  })().catch(error => {
    t.diagnostic(error.message);
    res.writeHead(400).end();
  }));
  try {
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    origin = "http://127.0.0.1:" + upstream.address().port;
    providerServer = new OpenCodeServer({
      config: { executable: toolExecutable, allowTools: false }, profileDirectory: path.join(root, "opencode"),
      credential: () => "synthetic-only", baseURL: origin + "/v1", modelsURL: origin,
    });
    const adapter = createOpenCodeProvider({
      server: providerServer, creationTarget: () => ({ projectRoot, title: "Native tool proof" }),
      saveState: async () => {}, reindexRun: () => {}, complete: async (run, value) => completed.set(run.id, value),
      listHubTools: () => hub.tools(),
      callHubTool: async (run, tool, args, callID) => {
        const owner = catalog.resolveThread({ provider: "opencode", threadId: run.threadId });
        assert.equal(owner.streamId, run.streamId);
        assert.equal(owner.workspaceId, workspace.id);
        assert.equal(await providerServer.callHubTool({
          tool, arguments: args, sessionID: run.threadId, messageID: run.turnId, callID,
        }), null, "the native user item cannot stand in for the invoking assistant item");
        observed.push([run.streamId, tool]);
        const context_token = hub.contextToken({ provider: "opencode", streamId: run.streamId, threadId: run.threadId });
        const result = await mcp.callBoundTool(tool, { ...args, context_token }, callID);
        if (tool === "hub_task_get" && args.task_id === missingTaskId) assert.equal(result.isError, true);
        return result;
      },
    });
    const invokeNative = providerServer.callHubTool;
    providerServer.callHubTool = async input => {
      if (!failedCalls.has(input.sessionID) && input.tool === "hub_task_get" && input.arguments.task_id === missingTaskId) {
        failedCalls.set(input.sessionID, input);
      }
      if (input.tool !== "hub_task_update") return invokeNative(input);
      assert.equal(await invokeNative({ ...input, callID: "different-native-call" }), null);
      assert.equal(await invokeNative({
        ...input, arguments: { ...input.arguments, title: "Wrong native arguments" },
      }), null);
      const [original, duplicate] = await Promise.all([invokeNative(input), invokeNative(input)]);
      assert.deepEqual(duplicate, original);
      return original;
    };
    if (toolExecutable === v2Executable) {
      const connection = await providerServer.connect();
      await waitFor(async () => (await providerServer.providers(connection, { refresh: true }))
        .find(row => row.id === "openai")?.models.length, "native V2 tool model");
    }
    for (const [index, stream] of streams.entries()) {
      const native = await adapter.createTask();
      await catalog.bindThread({ streamId: stream.id, provider: "opencode", threadId: native.threadId, projectRoot });
      const run = createManagedTaskRun({ ...native, streamId: stream.id, clientUserMessageId: "native-tool-" + index });
      assert.equal(await providerServer.callHubTool({
        tool: "hub_task_get", arguments: { task_id: task.id }, sessionID: native.threadId, messageID: "msg_not_running", callID: "fixture-not-running",
      }), null);
      currentRun = run;
      await adapter.launchTurn(run, "Read context and the exact synthetic task");
      await waitFor(() => completed.has(run.id), "native tool terminal");
      assert.equal(completed.get(run.id).answer, "Native tools completed");
      assert.equal(await providerServer.callHubTool({
        tool: "hub_context_get", arguments: {}, sessionID: native.threadId, messageID: "msg_not_running", callID: "fixture-not-running",
      }), null, "terminal turns retire their read authority");
    }
    assert.equal(requests, 2 * stepsPerStream);
    assert.deepEqual(observed, streams.flatMap(stream => [
      "hub_context_get", "hub_tasks_list", "hub_task_get", "hub_task_update", "hub_task_update",
      "hub_task_operation_get", "hub_task_get",
      ...(browserCache ? ["hub_browser_session", "hub_browser_call", "hub_browser_call", "hub_browser_call", "hub_browser_call", "hub_browser_session"] : []),
    ].map(tool => [stream.id, tool])));
  } finally {
    await providerServer?.close();
    await browserSessions.stop();
    upstream.closeAllConnections();
    upstream.close();
    catalog.close();
    taskStore.close();
    await cleanupE2eTemporaryRoot(root);
  }
}
