import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GitHubAccountService } from "../../src/application/github-account-service.mjs";
import { createAttachmentStorageName } from "../../src/domain/attachment-files.mjs";
import { createClientInterfaceComposition } from "../../src/composition/client-interface-composition.mjs";
import { createDesktopControlRouter } from "../../src/interfaces/desktop/desktop-control-router.mjs";
import { importCompositionWithPorts, boundPort, captureClientRuntimeOptions } from "../helpers/composition-ports.fixture.mjs";

test("client runtime restores receipts through bound presentation and shares persistence with lifecycle", async () => {
  const events = [];
  const ports = Object.fromEntries(["deferredInputPresentation", "taskState", "runtimeFacades", "statePersistence",
    "codexLifecycle", "codexTaskSettings", "runtimeCommand"].map((key) => [key, boundPort()]));
  ports.telegramDelivery = { api: { sendTaskSelectionNotification() {} } };
  const context = { threadId: "restored-thread", tokens: 42 };
  const saved = [];
  let lifecycle;
  let client;
  let journalIncludesClaude = true;
  const { createClientRuntimeComposition } = await importCompositionWithPorts(
    new URL("../../src/composition/client-runtime-composition.mjs", import.meta.url), {
      "./client-interface-composition.mjs": { createClientInterfaceComposition: async (options) => {
        client = options;
        return { deferredInputPresentation: {
          updateTelegramMessage: (...args) => events.push(["telegram", ...args]),
          updateDesktopReceipt: (...args) => events.push(["desktop", ...args]),
        }, providerLogin: { observeCodexMessage: (message) => events.push(["login", message]) } };
      } },
      "./delivery-outbox-composition.mjs": { createDeliveryOutboxComposition: async () => ({}) },
      "./task-state-wiring-composition.mjs": { createTaskStateWiring: () => ({}) },
      "./runtime-facades-composition.mjs": { createRuntimeFacadesComposition: () => ({}) },
      "./runtime-state-bootstrap-wiring-composition.mjs": { createRuntimeStateBootstrapWiring: async ({ initializeJournal }) => {
        ports.deferredInputPresentation.value.updateDeferredDesktopReceipt("client-original", "accepted");
        ports.deferredInputPresentation.value.updateDeferredMessage("chat", "original");
        state.agentPreferences.includeClaudeUsage = false;
        await initializeJournal({});
        return { runtimeStateCoordinator: { save: () => saved.push("durable") } };
      } },
      "./state-persistence-composition.mjs": { createStatePersistenceComposition: (options) => ({
        saveState: () => options.runtimeStateCoordinator.save(),
      }) },
      "./codex-lifecycle-composition.mjs": { createCodexLifecycleComposition: (options) => {
        lifecycle = options; return { runtime: {}, transport: {}, controller: {} };
      } },
      "./codex-task-settings-composition.mjs": { createCodexTaskSettingsComposition: () => ({}) },
      "./runtime-command-routing-composition.mjs": { createRuntimeCommandRoutingComposition: () => ({}) },
    });
  const state = { hostState: { chatId: "chat", stopping: false }, agentPreferences: { includeClaudeUsage: true },
    selectedProvider: () => "codex", selectedThreadId: () => "restored-thread", isCodex: () => true };
  const api = { saveState: () => ports.statePersistence.value.saveState(),
    handleCodexMessage: (message) => events.push(["provider", message]) };
  await createClientRuntimeComposition({ config: { deliveryRetryIntervalSeconds: 1 }, constants: {}, state,
    infrastructure: {
      workLogUsageStore: { setIncludeClaudeUsage(value) { journalIncludesClaude = value; } },
      runJournal: { initialize: async () => {
        events.push(["initializeJournal", journalIncludesClaude]);
      } },
    },
    provider: { taskRuns: { values: () => [{ id: "run-exact" }] },
      codexUsageTracker: { contexts: new Map([["restored-thread", context]]) },
      contextCompactions: { observeContext: (value) => events.push(["context", value]) },
      hubThreadNaming: { recoverThreadNaming() {} } }, tasks: {}, api, late: {}, ports });
  assert.deepEqual(events.slice(0, 4), [["desktop", "client-original", "accepted"], ["telegram", "chat", "original"],
    ["initializeJournal", false], ["context", context]]);
  assert.equal(client.runExists("run-exact"), true);
  assert.equal(client.runExists("foreign-run"), false);
  await lifecycle.controllerDependencies.saveState();
  assert.deepEqual(saved, ["durable"]);
  lifecycle.runtimeDependencies.handleMessage({ turnId: "turn-exact" });
  assert.deepEqual(events.slice(-2), [["login", { turnId: "turn-exact" }], ["provider", { turnId: "turn-exact" }]]);
  state.hostState.stopping = true;
  assert.equal(lifecycle.runtimeDependencies.isStopping(), true);
});

test("the startup GitHub account publishes a Desktop bug report with a staged attachment", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-feedback-composition-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const staged = path.join(root, "attachments", createAttachmentStorageName("repro.txt"));
  const bytes = Buffer.from("Synthetic bug report attachment.");
  await mkdir(path.dirname(staged));
  await writeFile(staged, bytes);

  const issueUrl = "https://github.com/IIITYRAELIII/AgentHub/issues/42";
  const shareUrl = "https://storage.to/fixture42";
  const calls = [];
  let selected = null;
  const row = { id: "fixture-connection", account: { id: 7, login: "test-author" } };
  const githubAccount = new GitHubAccountService({
    vault: {
      read: async () => selected,
      selection: async () => selected,
      needsReconnect: async () => false,
      access: async value => ({ row: value, token: "synthetic-token" }),
    },
    fetchImpl: async (url, options) => {
      assert.equal(options.headers.Authorization, "Bearer synthetic-token");
      if (url === "https://api.github.com/graphql") {
        calls.push("access");
        return Response.json({ data: {
          viewer: { databaseId: row.account.id },
          repository: { hasIssuesEnabled: true, viewerCanCreateIssues: true },
        } });
      }
      assert.equal(url, "https://api.github.com/repos/IIITYRAELIII/AgentHub/issues");
      assert.equal(options.method, "POST");
      assert.deepEqual(JSON.parse(options.body), {
        title: "Synthetic report",
        body: "Synthetic body.\n\nВложения (доступны 7 суток)\n\n- [repro.txt](" + shareUrl + ")",
      });
      calls.push("issue");
      return Response.json({ number: 42, html_url: issueUrl }, { status: 201 });
    },
  });
  const uploadUrl = "https://r2.cloudflarestorage.com/fixture";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "https://storage.to/api/upload/init") {
      calls.push("init");
      assert.equal(JSON.parse(options.body).filename, "repro.txt");
      return Response.json({ success: true, type: "single", r2_key: "fixture", upload_url: uploadUrl });
    }
    if (url === uploadUrl) {
      calls.push("upload");
      assert.equal(options.method, "PUT");
      assert.deepEqual(options.body, bytes);
      return new Response(null);
    }
    assert.equal(url, "https://storage.to/api/upload/confirm");
    calls.push("confirm");
    assert.equal(JSON.parse(options.body).expiry_days, 7);
    return Response.json({
      success: true, owner_token: "fixture-owner",
      file: { id: "fixture42", url: shareUrl, expires_at: "2026-12-10T00:00:00Z" },
    }, { headers: { Date: "Thu, 03 Dec 2026 00:00:00 GMT" } });
  });

  const options = await captureClientRuntimeOptions({
    root,
    config: { dataDir: root, projectRoot: root, projects: [], components: {}, taskBoard: {},
      miniApp: { enabled: false, worker: { enabled: false } } },
    infrastructure: { githubAccount, workLogUsageStore: {} },
  });
  const unexpectedProviderCall = () => assert.fail("Feedback must not call a chat provider");
  options.api.sendRpc = unexpectedProviderCall;
  options.provider.resolveClaudeInvocation = unexpectedProviderCall;
  const reached = new Error("feedback handler ready");
  let clients;
  const { createClientRuntimeComposition } = await importCompositionWithPorts(
    new URL("../../src/composition/client-runtime-composition.mjs", import.meta.url), {
      "./client-interface-composition.mjs": { createClientInterfaceComposition: async clientOptions => {
        clients = await createClientInterfaceComposition(clientOptions);
        throw reached;
      } },
    });
  await assert.rejects(createClientRuntimeComposition(options), error => error === reached);
  const control = createDesktopControlRouter({
    handlers: { "submit-bug-report": clients.desktopSubmitBugReport },
    mutationActions: ["submit-bug-report"],
    receiptFile: path.join(root, "receipts.sqlite"),
  });
  try {
    const report = () => {
      const time = Date.now().toString(16).padStart(12, "0");
      const id = time.slice(0, 8) + "-" + time.slice(8) + "-7" + randomUUID().slice(15);
      return { action: "submit-bug-report", params: {
        accountId: row.account.id, reportId: id, title: "Synthetic report", text: "Synthetic body.",
        confirmed: true, attachments: [staged],
      }, context: { source: "local-mini-app", commandId: id } };
    };
    assert.match((await control.handleDesktopControl(report())).error, /Войдите в GitHub/u);
    assert.deepEqual(calls, []);
    selected = row;
    assert.equal((await githubAccount.snapshot()).status, "connected");
    const command = report();
    const expected = { issueUrl, issueNumber: 42 };
    assert.deepEqual(await control.handleDesktopControl(command), expected);
    assert.deepEqual(await control.handleDesktopControl(command), expected);
    assert.deepEqual(calls, ["access", "init", "upload", "confirm", "access", "issue"]);
  } finally {
    await control.close();
  }
});
