import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { callDesktopControl } from "../../desktop-control.mjs";
import { cleanupE2eTemporaryRoot, E2eChildProcessOwner, waitFor } from "../../e2e/telegram-harness.mjs";
import { createManagedTaskRun } from "../../src/domain/task-runs.mjs";
import { AgentProviderRegistry } from "../../src/providers/agent-provider-registry.mjs";
import { OpenCodeServer, OPEN_CODE_MODEL } from "../../src/providers/opencode/opencode-server.mjs";
import { createOpenCodeProvider } from "../../src/providers/opencode/opencode-provider.mjs";

const executable = process.env.AGENT_HUB_TEST_OPENCODE_EXECUTABLE;

function startResponse(res, id) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const response = { id: `resp_${id}`, object: "response", created_at: 1700000000, status: "in_progress",
    model: OPEN_CODE_MODEL, output: [], parallel_tool_calls: false };
  event("response.created", { response });
  const done = item => {
    event("response.output_item.done", { output_index: 0, item });
    event("response.completed", { response: { ...response, status: "completed", output: [item],
      usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } } });
    res.end();
  };
  return { event, done };
}

function toolResponse(res, id, name, args) {
  const { event, done } = startResponse(res, id);
  const item = { id: `fc_${id}`, type: "function_call", name, call_id: `call_${id}`, status: "in_progress", arguments: "" };
  event("response.output_item.added", { output_index: 0, item });
  const serialized = JSON.stringify(args);
  event("response.function_call_arguments.delta", { item_id: item.id, output_index: 0, delta: serialized });
  event("response.function_call_arguments.done", { item_id: item.id, output_index: 0, arguments: serialized, name });
  done({ ...item, status: "completed", arguments: serialized });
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
  const completions = new Map();
  const live = [];
  const held = Promise.withResolvers();
  const upstream = createServer((req, res) => {
    void (async () => {
      const input = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      assert.equal(req.url, "/v1/responses");
      assert.equal(input.model, OPEN_CODE_MODEL);
      assert.equal(input.stream, true);
      assert.equal(req.headers.authorization, "Bearer isolated-fixture");
      requests.push(input);
      const id = requests.length;
      if (id === 1) return toolResponse(res, id, "apply_patch", {
        patchText: "*** Begin Patch\n*** Add File: pilot.txt\n+verified\n*** End Patch",
      });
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
        return textResponse(res, id, "same session verified");
      }
      if (id === 5) {
        startResponse(res, id);
        held.resolve();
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
  });
  try {
    const adapter = createOpenCodeProvider({
      server, creationTarget: () => ({ projectRoot: workingDirectory, title: "OpenCode fixture" }),
      saveState: async () => {}, reindexRun() {},
      progress: run => live.push([run.turnId, run.responseText, run.activities?.length ?? 0]),
      complete: async (run, outcome) => completions.set(run.turnId, outcome),
      warn: message => t.diagnostic(message),
    });
    const providers = new AgentProviderRegistry([adapter]);
    const task = await providers.call("opencode", "createTask");
    await assert.rejects(server.assertDirectory(root), /pilot working directory/u);
    const start = async (input) => {
      const run = createManagedTaskRun(task);
      await providers.call("opencode", "launchTurn", run, input);
      assert.ok(run.providerStart.acceptedAt);
      return run;
    };
    const completion = run => waitFor(() => completions.get(run.turnId), "exact OpenCode terminal", 12_000);
    const first = await start("first fixture prompt");
    assert.equal((await completion(first)).answer, "fixture edit verified");
    assert.match(await readFile(path.join(workingDirectory, "pilot.txt"), "utf8"), /^verified\r?\n$/u);
    assert.ok(live.some(([turnId, text]) => turnId === first.turnId && text === "fixture "));
    assert.ok(live.some(([, , count]) => count >= 2));
    const second = await start("read the previous turn");
    assert.equal(second.threadId, first.threadId);
    assert.notEqual(second.turnId, first.turnId);
    assert.equal((await completion(second)).answer, "same session verified");
    const third = await start("hold this turn");
    await held.promise;
    assert.equal((await providers.call("opencode", "cancelRun", third)).stopRequested, true);
    assert.equal((await completion(third)).status, "aborted");
    const fourth = await start("run after stop");
    assert.equal((await completion(fourth)).answer, "next turn verified");
    assert.equal(requests.length, 6);
  } finally {
    await server.close();
    upstream.closeAllConnections();
    upstream.close();
    await cleanupE2eTemporaryRoot(root);
  }
});

test("a started Hub creates and retains an OpenCode stream through Desktop IPC", {
  skip: !executable || process.platform !== "win32", timeout: 90_000,
}, async t => {
  const app = path.resolve(import.meta.dirname, "../..");
  const root = await mkdtemp(path.join(tmpdir(), "hub-opencode-desktop-"));
  const projectRoot = path.join(root, "repo");
  const owner = new E2eChildProcessOwner({ label: "OpenCode Desktop Hub" });
  let requests = 0;
  const firstDelta = Promise.withResolvers();
  const held = Promise.withResolvers();
  const upstream = createServer((req, res) => {
    void (async () => {
      const input = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      assert.equal(req.url, "/v1/responses");
      assert.equal(input.model, OPEN_CODE_MODEL);
      assert.equal(req.headers.authorization, "Bearer isolated-fixture");
      assert.ok(!(input.tools ?? []).some(tool => ["apply_patch", "bash"].includes(tool.name)));
      const id = ++requests;
      if (id === 2) assert.match(JSON.stringify(input.input), /desktop first prompt/u);
      if (id === 1) return textResponse(res, id, "desktop first answer", firstDelta.promise);
      if (id === 2) return textResponse(res, id, "desktop second answer");
      if (id === 3) {
        startResponse(res, id);
        held.resolve();
        return;
      }
      await textResponse(res, id, "desktop after stop answer");
    })().catch(error => {
      t.diagnostic(error.message);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  try {
    await mkdir(projectRoot);
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: projectRoot, windowsHide: true }).status, 0);
    const dataDir = path.join(root, "data");
    const configFile = path.join(root, "config.json");
    await writeFile(configFile, JSON.stringify({
      components: { telegram: false, miniApp: false, androidApp: false, codexContextCleanup: false },
      provider: "codex", projectRoot, dataDir,
      openCode: { enabled: true, executable, workingDirectory: projectRoot },
      codexExecutable: process.execPath,
      codexExecutableArgs: [path.join(app, "e2e/fake-codex-app-server.mjs"), "--state", path.join(root, "fake-codex.json")],
      codexExecutableAutoUpdate: false, createInitialThreadOnStartup: false,
      codexRolloutContext: { enabled: false }, codexRateLimitPolling: false, claudeRateLimitPolling: false,
      diagnostics: { sentry: { enabled: false, dsn: "" } },
    }));
    const preload = path.join(root, "endpoint-fixture.mjs");
    const vendor = pathToFileURL(path.join(app, "src/providers/opencode/opencode-server.mjs")).href;
    const entry = pathToFileURL(path.join(app, "agent-hub-server.mjs")).href;
    const baseURL = `http://127.0.0.1:${upstream.address().port}/v1`;
    await writeFile(preload, `
      import { mock } from "node:test";
      const module = await import(${JSON.stringify(vendor)});
      mock.module(${JSON.stringify(vendor)}, { exports: {
        ...module,
        OpenCodeServer: class extends module.OpenCodeServer {
          constructor(options) { super({ ...options, baseURL: ${JSON.stringify(baseURL)} }); }
        },
      }});
      process.on("message", async request => {
        if (request !== "shutdown") return;
        const { shutdownAgentHub } = await import(${JSON.stringify(entry)});
        await shutdownAgentHub("opencode-test");
        process.disconnect();
      });
    `);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(PATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|PATHEXT|COMSPEC|OS|TEMP|TMP|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES)$/iu.test(name)));
    Object.assign(env, {
      AGENT_HUB_CONFIG: configFile, AGENT_HUB_RUNTIME_ROOT: root, AGENT_HUB_ISOLATED_ACCEPTANCE: "1",
      AGENT_HUB_OPENCODE_API_KEY: "isolated-fixture", AGENT_HUB_RELEASE_ID: "opencode-desktop-fixture",
      AGENT_HUB_DISABLE_SECRET_ACL: "1", USERPROFILE: path.join(root, "profile"),
      APPDATA: path.join(root, "profile", "roaming"), LOCALAPPDATA: path.join(root, "profile", "local"),
    });
    owner.start(() => spawn(process.execPath, [
      "--experimental-test-module-mocks", "--import", pathToFileURL(preload).href, path.join(app, "agent-hub-main.mjs"),
    ], { cwd: app, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"] }));
    const control = (action, params = {}) => callDesktopControl(action, params, { runtimeRoot: root, timeoutMs: 12_000 });
    await waitFor(async () => (await control("runtime-health")).ready, "isolated Hub Ready", 22_000);
    const tasks = await control("new-task", { provider: "opencode", workspaceName: "OpenCode pilot" });
    assert.equal(tasks.settings.openCodeEnabled, true);
    const { provider, streamId, threadId } = tasks.createdTask;
    assert.equal(provider, "opencode");
    assert.ok(streamId && threadId);
    const ref = { provider, streamId, threadId };
    const activeTask = async () => {
      const snapshot = await control("snapshot");
      return (snapshot.tasks ?? snapshot.conversations).find(task => task.threadId === threadId);
    };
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
    }
    assert.equal(requests, 4);
    const recoveries = owner.diagnostics().stderr.match(/OpenCode reconnected after an unanswered idle read/gu)?.length ?? 0;
    assert.ok(recoveries <= 1);
    t.diagnostic(`OpenCode idle reconnects after cancel: ${recoveries}`);
  } catch (error) {
    throw owner.failure(error);
  } finally {
    firstDelta.resolve();
    if (owner.child?.connected) {
      owner.child.send("shutdown");
      await waitFor(() => !owner.child?.connected, "OpenCode Hub shutdown", 8_000).catch(() => {});
    }
    await owner.stop();
    upstream.closeAllConnections();
    upstream.close();
    await cleanupE2eTemporaryRoot(root);
  }
});
