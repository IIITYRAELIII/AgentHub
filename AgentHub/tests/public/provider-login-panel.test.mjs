import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { ProviderLoginService } from "../../src/application/provider-login-service.mjs";

const WEB_APP = new URL("../../assets/web-app/", import.meta.url);
const app = await readFile(new URL("app.js", WEB_APP), "utf8");
const hubClient = await readFile(new URL("hub-client.js", WEB_APP), "utf8");
const index = await readFile(new URL("index.html", WEB_APP), "utf8");

async function panelApi() {
  const source = await readFile(new URL("provider-login-panel.js", WEB_APP), "utf8");
  const window = {};
  vm.runInNewContext(source, { Boolean, JSON, Object, String, window });
  return window.AgentHubProviderLoginPanel;
}

const CODE = "Kc0de-AbC_123#sTaTe-456_xyz";

test("hub410 actual client login handlers render compact replies before binding URLs without snapshot reads", async () => {
  const handlers = new Map(), calls = [];
  const tasks = [{ id: "unrelated-task" }], previous = { version: "same-version", tasks, server: { process: { pid: 42 }, components: ["retained"], accounts: [] } };
  const accounts = [{ provider: "codex", status: "pending", attemptId: "1" }];
  const context = {
    Array, String, handlers, lastSnapshot: previous, vscode: null,
    window: { open: (url, target, features) => calls.push(["open", url, target, features]) },
    agentHub: {
      on: (name, handler) => handlers.set(name, handler), toast() {},
      setServerStatus: server => { context.renderedServer = server; calls.push(["render", server.accounts]); },
      setProviderLoginUrl: (provider, local) => {
        assert.equal(context.renderedServer.accounts, accounts);
        calls.push(["bind", provider, local]);
      },
    },
    runAction: action => action(),
    control: async (action, params) => {
      assert.notEqual(action, "snapshot", "login replies must not depend on another large IPC read");
      calls.push([action, params]);
      return { accepted: true, accounts, login: { provider: params.provider, attemptId: "1", authUrl: "https://auth.example/synthetic" } };
    },
  };
  const first = hubClient.indexOf("function applyProviderLoginReply(");
  const last = hubClient.indexOf('agentHub.on("server:config-update"', first);
  assert.ok(first >= 0 && last > first);
  vm.runInNewContext(hubClient.slice(first, last), context);
  await handlers.get("server:provider-login")({ provider: "codex" });
  assert.ok(calls.findIndex(call => call[0] === "render") < calls.findIndex(call => call[0] === "bind"));
  assert.equal(context.lastSnapshot.tasks, tasks);
  assert.equal(context.lastSnapshot.server.process, previous.server.process);
  assert.deepEqual(previous.server.accounts, []);
  assert.equal(calls.filter(call => call[0] === "open").length, 1);
  await handlers.get("server:provider-login-code")({ provider: "claude", attemptId: "1", code: CODE });
  await handlers.get("server:provider-login-cancel")({ provider: "claude" });
  assert.equal(calls.filter(call => call[0] === "render").length, 3);
  assert.equal(calls.filter(call => call[0] === "open").length, 1);
  assert.equal(calls.filter(call => call[0] === "submit-provider-login-code")[0][1].code, CODE);
});

test("current account replaces attempt history and account switches change the render key", async () => {
  const panel = await panelApi();
  const account = { provider: "codex", status: "idle", currentAccount: { state: "signed-in", email: "one@example.test", method: "chatgpt" } };
  assert.equal(panel.accountView(account).statusText, "one@example.test");
  assert.equal(panel.accountView(account).loginStatusText, null);
  const changed = { ...account, currentAccount: { ...account.currentAccount, email: "two@example.test" } };
  assert.notEqual(panel.renderKey([panel.accountView(account)]), panel.renderKey([panel.accountView(changed)]));
  assert.equal(panel.accountView({ ...account, status: "pending" }).loginStatusText, "Ожидает входа в браузере");
  assert.equal(panel.accountView({ ...account, currentAccount: { state: "signed-out" } }).statusText, "Не выполнен вход");
  assert.equal(panel.accountView({ ...account, currentAccount: { state: "signed-in", method: "apiKey" } }).statusText, "API-ключ");
  assert.equal(panel.accountView({ ...account, currentAccount: { state: "checking" } }).statusText, "Проверяем аккаунт…");
});

test("the sign-in link and code field belong only to the local client of the same attempt", async () => {
  const panel = await panelApi();
  const pending = { provider: "claude", status: "pending", attemptId: "7", error: null };
  const local = { attemptId: "7", authUrl: "https://claude.com/cai/oauth/authorize?x=1" };

  const own = panel.accountView(pending, local);
  assert.equal(own.authUrl, local.authUrl);
  assert.equal(own.acceptsCode, true);
  assert.equal(own.canCancel, true);
  assert.equal(own.startText, "Войти заново");

  for (const foreign of [null, {}, { attemptId: "6", authUrl: local.authUrl }]) {
    const view = panel.accountView(pending, foreign);
    assert.equal(view.authUrl, null, "a client that did not start this attempt gets no link");
    assert.equal(view.acceptsCode, false);
  }
  assert.equal(panel.accountView({ ...pending, provider: "codex" }, local).acceptsCode, false, "Codex has no manual code");
  assert.equal(panel.accountView({ ...pending, status: "succeeded" }, local).authUrl, null);
  assert.equal(panel.accountView(pending, { attemptId: "7", authUrl: "http://insecure" }).authUrl, null);
});

test("a start response bound against a prior idle snapshot keeps the link and code field for the new pending attempt", async () => {
  const panel = await panelApi();
  // Mirrors renderServerAccounts: drop local state only when retainLocal says so.
  let local = null;
  const render = (account) => {
    if (!panel.retainLocal(account, local)) local = null;
    return panel.accountView(account, local);
  };
  const claudeUrl = "https://claude.com/cai/oauth/authorize?x=1";

  render({ provider: "claude", status: "idle", attemptId: null });
  local = { attemptId: "5", authUrl: claudeUrl };
  const stale = render({ provider: "claude", status: "cancelled", attemptId: "4" });
  assert.notEqual(local, null, "a snapshot taken before the start must not drop the new attempt");
  assert.equal(stale.acceptsCode, false);
  const idleAgain = render({ provider: "claude", status: "idle", attemptId: null });
  assert.notEqual(local, null);
  assert.equal(idleAgain.authUrl, null);

  const pending = render({ provider: "claude", status: "pending", attemptId: "5" });
  assert.equal(pending.authUrl, claudeUrl, "the open button is visible");
  assert.equal(pending.acceptsCode, true, "the Claude code field is visible");

  const done = render({ provider: "claude", status: "succeeded", attemptId: "5" });
  assert.equal(local, null, "the terminal state of the same attempt clears it");
  assert.equal(done.authUrl, null);

  local = { attemptId: "5", authUrl: "https://auth.example/codex" };
  const foreign = render({ provider: "codex", status: "pending", attemptId: "6" });
  assert.equal(local, null, "a newer foreign attempt clears it");
  assert.equal(foreign.authUrl, null);

  local = { attemptId: "8", authUrl: "https://auth.example/codex" };
  render({ provider: "codex", status: "idle", attemptId: null });
  assert.equal(render({ provider: "codex", status: "pending", attemptId: "8" }).authUrl, "https://auth.example/codex",
    "Codex keeps its fallback button through the same ordering");
});

test("status, completion, cancel and failure are shown from the shared state", async () => {
  const panel = await panelApi();
  assert.equal(panel.accountView({ provider: "codex", status: "idle" }).statusText, "Не удалось определить аккаунт");
  assert.equal(panel.accountView({ provider: "claude", status: "succeeded" }).statusText, "Не удалось определить аккаунт");
  const cancelled = panel.accountView({ provider: "claude", status: "cancelled" });
  assert.equal(cancelled.loginStatusText, "Вход отменён");
  assert.equal(cancelled.canCancel, false);
  const failed = panel.accountView({ provider: "claude", status: "failed", error: "Claude Code завершился с кодом 1" });
  assert.equal(failed.error, "Claude Code завершился с кодом 1");
  const rejectedCode = panel.accountView({ provider: "claude", status: "pending", attemptId: "1", error: "Claude Code не принял код" });
  assert.equal(rejectedCode.error, "Claude Code не принял код");
});

test("only a well-formed code for the exact attempt is submitted", async () => {
  const panel = await panelApi();
  const view = panel.accountView({ provider: "claude", status: "pending", attemptId: "3" }, { attemptId: "3" });
  for (const bad of ["", "no-hash", "#state", "code#", "a#b#c", "code #state"]) {
    assert.equal(panel.codeSubmission(view, bad), null);
  }
  assert.deepEqual({ ...panel.codeSubmission(view, `  ${CODE} `) }, { provider: "claude", attemptId: "3", code: CODE });
  assert.equal(panel.codeSubmission(panel.accountView({ provider: "claude", status: "pending", attemptId: "3" }), CODE), null);
});

test("snapshot re-renders do not depend on the typed code", async () => {
  const panel = await panelApi();
  const views = [panel.accountView({ provider: "claude", status: "pending", attemptId: "3" }, { attemptId: "3" })];
  assert.equal(panel.renderKey(views), panel.renderKey(views));
  assert.equal(panel.renderKey(views).includes("Kc0de"), false);
  const changed = [panel.accountView({ provider: "claude", status: "succeeded", attemptId: "3" }, { attemptId: "3" })];
  assert.notEqual(panel.renderKey(views), panel.renderKey(changed));
});

test("the page keeps the code local: memory-only draft, cleared on submit, never stored or opened", () => {
  assert.match(index, /<script src="\/provider-login-panel\.js" defer><\/script>/u);
  assert.match(app, /const providerLoginCodeDrafts = new Map\(\);/u);
  assert.match(app, /providerLoginCodeDrafts\.delete\(view\.provider\);\s*input\.value = "";/u);
  assert.match(app, /if \(!panel\.retainLocal\(account, providerLoginLocal\.get\(account\?\.provider\)\)\) \{/u);
  assert.doesNotMatch(app, /localStorage[^\n]*providerLogin|sessionStorage[^\n]*providerLogin/u);
  assert.match(hubClient, /control\("submit-provider-login-code", \{ provider, attemptId, code \}\)/u);
  assert.match(hubClient, /if \(provider === "codex" && login\?\.authUrl\) await openExternalHttpsPage\(login\.authUrl\);/u);
});

test("gateway loss after a provider login effect leaves the original browser request single-shot", async () => {
  const effects = [];
  let loginSequence = 0;
  let commandSequence = 0;
  const worker = new EventEmitter();
  worker.pid = 42;
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  worker.stdin = { write: (line, done) => { effects.push(["code", line]); done(); } };
  const login = new ProviderLoginService({
    sendRpc: async (method, params) => {
      if (method === "account/login/start") {
        const loginId = "codex-" + ++loginSequence;
        effects.push(["start", loginId]);
        return { loginId, verificationUrl: "https://auth.example.test/device", userCode: "TEST-CODE" };
      }
      if (method === "account/login/cancel") effects.push(["cancel", params.loginId]);
      return {};
    },
    resolveClaudeInvocation: () => ({ command: "claude-fixture" }),
    spawnProcess: () => worker,
    stopProcessTree: async () => true,
    readClaudeLoggedIn: async () => false,
    claudeUrlWaitMs: 0,
    timers: { setTimeout: () => null, clearTimeout() {} },
    logger: { error() {} },
  });
  const window = { setTimeout: callback => callback() };
  const lifecycleSource = await readFile(new URL("messages/lifecycle.js", WEB_APP), "utf8");
  const lifecycle = vm.runInNewContext(lifecycleSource + "\nAgentHubMessageLifecycle", { window });
  const requests = [];
  let loseReply;
  const actions = {
    "start-provider-login": params => login.start(params.provider, { deviceCode: true }),
    "cancel-provider-login": params => login.cancel(params.provider),
    "submit-provider-login-code": params => login.submitCode(params.provider, params.code, params.attemptId),
  };
  const sandbox = vm.createContext({
    window,
    ...lifecycle,
    crypto: { randomUUID: () => String(++commandSequence) },
    localSessionReady: Promise.resolve(),
    LONG_CONTROL_ACTIONS: new Set(),
    DEFAULT_CONTROL_TIMEOUT_MS: 1_000,
    authorizationHeaders: () => ({}),
    async hubFetchWithin(_path, init) {
      const { action, params, commandId } = JSON.parse(init.body);
      requests.push({ action, commandId });
      const result = await actions[action](params);
      if (loseReply?.action === action) {
        const { status, after } = loseReply;
        loseReply = null;
        await after?.();
        return new Response("", { status });
      }
      return Response.json({ ok: true, result });
    },
  });
  const options = hubClient.slice(hubClient.indexOf("const HTTP_CONTROL_RETRY_DELAYS_MS"),
    hubClient.indexOf("const backgroundHttpScheduler"));
  const transport = hubClient.slice(hubClient.indexOf("async function httpControl("),
    hubClient.indexOf("function clientTraceSurface("));
  const send = vm.runInContext(options + transport + "\nhttpControl", sandbox);
  const gateway = { code: "AGENT_HUB_HTTP_GATEWAY" };

  try {
    loseReply = { action: "start-provider-login", status: 502 };
    await assert.rejects(send("start-provider-login", { provider: "codex" }), gateway);
    assert.deepEqual(effects, [["start", "codex-1"]]);

    const explicit = await send("start-provider-login", { provider: "codex" });
    assert.equal(explicit.userCode, "TEST-CODE");
    assert.deepEqual(effects.slice(1), [["cancel", "codex-1"], ["start", "codex-2"]]);

    let newerAttempt;
    loseReply = { action: "cancel-provider-login", status: 503,
      after: async () => { newerAttempt = await login.start("codex", { deviceCode: true }); } };
    await assert.rejects(send("cancel-provider-login", { provider: "codex" }), gateway);
    assert.deepEqual(effects.slice(3), [["cancel", "codex-2"], ["start", "codex-3"]]);
    assert.equal(login.entry("codex").attemptId, newerAttempt.attemptId);
    assert.equal(login.entry("codex").status, "pending");

    const claude = await login.start("claude");
    loseReply = { action: "submit-provider-login-code", status: 504 };
    await assert.rejects(send("submit-provider-login-code", { provider: "claude", attemptId: claude.attemptId, code: CODE }),
      gateway);
    assert.deepEqual(effects.slice(5), [["code", CODE + "\n"]]);
    assert.equal(requests.length, 4);
    assert.equal(new Set(requests.map(request => request.commandId)).size, requests.length);
    assert.doesNotMatch(JSON.stringify(login.snapshot()), /TEST-CODE|auth\.example\.test|Kc0de/u);
  } finally { login.dispose(); }
});
