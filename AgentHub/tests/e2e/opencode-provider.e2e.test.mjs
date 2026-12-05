import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer as createTcpServer } from "node:net";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { callDesktopControl } from "../../desktop-control.mjs";
import { CHAT_ID, cleanupE2eTemporaryRoot, E2eChildProcessOwner, FakeTelegramApi, USER_ID, waitFor } from "../../e2e/telegram-harness.mjs";
import { createManagedTaskRun } from "../../src/domain/task-runs.mjs";
import { AgentProviderRegistry } from "../../src/providers/agent-provider-registry.mjs";
import { OpenCodeServer, OPEN_CODE_MODEL } from "../../src/providers/opencode/opencode-server.mjs";
import { createOpenCodeProvider } from "../../src/providers/opencode/opencode-provider.mjs";
import { localWebAccessUrl } from "../../src/infrastructure/network/loopback-web-access.mjs";
import { launchBrowser } from "../public/composer-production.fixture.mjs";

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
      if (req.url === "/api.json" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          openai: { id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], npm: "@ai-sdk/openai", models: {} },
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
    modelsURL: `http://127.0.0.1:${upstream.address().port}`,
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

test("a started Hub manages OpenCode API keys in Accounts and routes each selected model", {
  skip: !executable || process.platform !== "win32", timeout: 180_000,
}, async t => {
  const app = path.resolve(import.meta.dirname, "../..");
  const root = await mkdtemp(path.join(tmpdir(), "hub-opencode-desktop-"));
  const projectRoot = path.join(root, "repo");
  const owner = new E2eChildProcessOwner({ label: "OpenCode Desktop Hub" });
  const telegram = new FakeTelegramApi();
  const initialOpenAIKey = "sk-openai-isolated-fixture";
  const updatedOpenAIKey = "sk-openai-updated-fixture";
  const anthropicKey = "sk-ant-isolated-fixture";
  const anthropicModel = "claude-sonnet-4-6";
  const addedModel = "claude-sonnet-catalog-fixture";
  let catalogRevision = 1;
  let catalogRequests = 0;
  let catalogUnavailable = false;
  let expectedOpenAIKey = initialOpenAIKey;
  let browser;
  let page;
  let requests = 0;
  let anthropicRequests = 0;
  const firstDelta = Promise.withResolvers();
  const held = Promise.withResolvers();
  const upstream = createServer((req, res) => {
    void (async () => {
      if (req.url === "/api.json" && req.method === "GET") {
        catalogRequests += 1;
        if (catalogUnavailable) { res.writeHead(503).end(); return; }
        const model = (id, name) => ({ id, name, release_date: "2026-01-01", reasoning: false,
          attachment: false, temperature: true, tool_call: true,
          limit: { context: 200_000, output: 8_192 } });
        const models = { [anthropicModel]: model(anthropicModel, "Claude Sonnet 4.6") };
        if (catalogRevision === 2) models[addedModel] = model(addedModel, "Catalog refresh fixture");
        const catalog = {
          openai: { id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], npm: "@ai-sdk/openai", models: {} },
          ...(catalogRevision !== 3 ? {
            anthropic: { id: "anthropic", name: "Anthropic", env: ["ANTHROPIC_API_KEY"], npm: "@ai-sdk/anthropic", models },
          } : {}),
        };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(catalog));
        return;
      }
      const input = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      if (req.url === "/anthropic/v1/messages") {
        assert.equal(req.headers["x-api-key"], anthropicKey);
        assert.equal(input.model, anthropicModel);
        anthropicRequests += 1;
        const text = `anthropic exact answer ${anthropicRequests}`;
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
      assert.equal(req.url, "/v1/responses");
      assert.equal(input.model, OPEN_CODE_MODEL);
      assert.equal(req.headers.authorization, `Bearer ${expectedOpenAIKey}`);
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
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: projectRoot, windowsHide: true }).status, 0);
    const dataDir = path.join(root, "data");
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
    const modelsURL = `http://127.0.0.1:${upstream.address().port}`;
    const baseURL = `${modelsURL}/v1`;
    await writeFile(preload, `
      import { mock } from "node:test";
      const module = await import(${JSON.stringify(vendor)});
      mock.module(${JSON.stringify(vendor)}, { exports: {
        ...module,
        OpenCodeServer: class extends module.OpenCodeServer {
          constructor(options) {
            super({ ...options, baseURL: ${JSON.stringify(baseURL)}, modelsURL: ${JSON.stringify(modelsURL)},
              providerEndpoints: { anthropic: ${JSON.stringify(`http://127.0.0.1:${upstream.address().port}/anthropic/v1`)} } });
          }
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
      /^(PATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|PATHEXT|COMSPEC|OS|TEMP|TMP|USERDOMAIN|USERNAME|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES)$/iu.test(name)));
    Object.assign(env, {
      AGENT_HUB_CONFIG: configFile, AGENT_HUB_RUNTIME_ROOT: root, AGENT_HUB_ISOLATED_ACCEPTANCE: "1",
      AGENT_HUB_RELEASE_ID: "opencode-desktop-fixture",
      USERPROFILE: path.join(root, "profile"),
      APPDATA: path.join(root, "profile", "roaming"), LOCALAPPDATA: path.join(root, "profile", "local"),
    });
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
    await refreshVendorCache();
    startHub();
    await waitReady();
    browser = await launchBrowser();
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(12_000);
    const account = page.locator("[data-opencode-account]");
    const openHubPage = async () => {
      const secret = (await readFile(path.join(root, "local-web.secret"), "utf8")).trim();
      await page.goto("about:blank");
      await page.goto(localWebAccessUrl(webOrigin, secret));
      await page.evaluate(() => window.AgentHubLocalSessionReady);
    };
    const openAccounts = async () => {
      await page.locator('[data-view-button="server"]').click();
      const toggle = account.locator("[data-opencode-providers-toggle]");
      if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
      await account.getByLabel("API-ключ OpenAI", { exact: true }).waitFor();
      assert.equal(await account.evaluate(node => node.nextElementSibling.hasAttribute("data-github-account")), true);
    };
    const saveKey = async (provider, key, replace = false) => {
      await account.getByLabel(`API-ключ ${provider}`, { exact: true }).fill(key);
      await account.getByRole("button", { name: `${replace ? "Заменить" : "Сохранить"} ключ ${provider}`, exact: true }).click();
      await account.getByRole("status").filter({ hasText: "Ключ сохранён" }).waitFor();
      assert.equal(await account.getByLabel(`API-ключ ${provider}`, { exact: true }).inputValue(), "");
    };
    const sendAndProve = async (target, id, answer) => {
      await control("send-message", { ...target, clientUserMessageId: id, text: id });
      await waitFor(async () => (await control("task-history", { ...target, limit: 10 })).items
        .some(item => item.completed && item.messages.some(message => message.role === "agent" && message.text === answer)),
      answer, 20_000);
    };
    await openHubPage();
    await openAccounts();
    await saveKey("OpenAI", initialOpenAIKey);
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

    await page.goto("about:blank");
    await stopHub();
    startHub();
    await waitReady();
    await openHubPage();
    await page.getByText("desktop after stop answer", { exact: true }).first().waitFor({ state: "attached" });
    await openAccounts();
    await account.getByRole("button", { name: "Заменить ключ OpenAI", exact: true }).waitFor();
    await sendAndProve(ref, "openai-after-hub-restart", "openai answer 5");
    await saveKey("Anthropic", anthropicKey);
    const vaultPath = path.join(dataDir, "opencode", "vault", "credentials.json");
    const saved = JSON.parse(await readFile(vaultPath, "utf8"));
    const second = (await control("new-task", { provider: "opencode", workspaceName: "Second OpenCode provider" })).createdTask;
    const secondRef = { provider: second.provider, streamId: second.streamId, threadId: second.threadId };
    await page.locator('[data-view-button="chat"]').click();
    await page.evaluate(threadId => { location.hash = `#/chat/opencode/${encodeURIComponent(threadId)}`; }, second.threadId);
    await page.locator(`[data-stream-tab-id="${second.streamId}"][data-current]:visible`).waitFor();
    const streamSettings = page.locator("[data-dialog-settings-toggle]");
    await streamSettings.click();
    const modelButton = page.getByRole("button", { name: "Модель", exact: true });
    await modelButton.click();
    const anthropicOption = page.getByRole("option", { name: "Anthropic · Claude Sonnet 4.6", exact: true });
    const updated = page.waitForResponse(response => response.request().method() === "POST"
      && response.url().endsWith("/api/control") && response.request().postDataJSON()?.action === "update-stream-settings");
    await anthropicOption.click();
    assert.equal((await updated).ok(), true);
    await sendAndProve(secondRef, "anthropic-initial", "anthropic exact answer 1");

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
    expectedOpenAIKey = updatedOpenAIKey;
    await saveKey("OpenAI", updatedOpenAIKey, true);
    assert.equal(JSON.parse(await readFile(vaultPath, "utf8")).keys.anthropic, saved.keys.anthropic);
    await sendAndProve(ref, "openai-updated", "openai answer 6");
    await sendAndProve(secondRef, "anthropic-after-openai-update", "anthropic exact answer 2");
    const openAICiphertext = JSON.parse(await readFile(vaultPath, "utf8")).keys.openai;
    catalogUnavailable = false;
    catalogRevision = 3;
    await refreshVendorCache();
    const accountToggle = account.locator("[data-opencode-providers-toggle]");
    await accountToggle.click();
    await accountToggle.click();
    const orphanRemove = account.getByRole("button", { name: "Удалить ключ anthropic", exact: true });
    await orphanRemove.waitFor();
    assert.equal(await account.getByLabel("API-ключ Anthropic", { exact: true }).count(), 0);
    assert.equal(await account.getByLabel("API-ключ anthropic", { exact: true }).count(), 0);
    const orphan = (await control("opencode-credentials")).providers.find(provider => provider.id === "anthropic");
    assert.deepEqual(orphan, { id: "anthropic", name: "anthropic", available: false, saved: true, connected: false, models: [] });
    await assert.rejects(control("opencode-credentials", { operation: "save", provider: "anthropic", key: anthropicKey }),
      /Укажите API-провайдера и ключ/u);
    await orphanRemove.click();
    await account.getByRole("status").filter({ hasText: "Ключ удалён" }).waitFor();
    await orphanRemove.waitFor({ state: "detached" });
    const afterRemoval = JSON.parse(await readFile(vaultPath, "utf8")).keys;
    assert.equal(afterRemoval.anthropic, null);
    assert.equal(afterRemoval.openai, openAICiphertext);
    await sendAndProve(ref, "openai-after-anthropic-delete", "openai answer 7");

    await account.getByRole("button", { name: "Удалить ключ OpenAI", exact: true }).click();
    await account.getByRole("status").filter({ hasText: "Ключ удалён" }).waitFor();
    await page.goto("about:blank");
    await stopHub();
    catalogRevision = 2;
    await refreshVendorCache();
    startHub();
    await waitReady();
    const restored = (await control("opencode-credentials")).providers.find(provider => provider.id === "anthropic");
    assert.deepEqual(restored, { id: "anthropic", name: "Anthropic", available: true, saved: false, connected: false, models: [] });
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
      listHidden: document.querySelector("[data-opencode-providers]")?.hidden,
      status: document.querySelector("[data-opencode-credentials-status]")?.textContent,
      streamSettingsOpen: document.querySelector("[data-dialog-settings]")?.open,
    })).catch(() => null)));
    throw owner.failure(error);
  } finally {
    firstDelta.resolve();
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
});
