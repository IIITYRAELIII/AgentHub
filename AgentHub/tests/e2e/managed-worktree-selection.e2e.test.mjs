import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { callDesktopControl } from "../../desktop-control.mjs";
import { CHAT_ID, E2eChildProcessOwner, FakeTelegramApi, USER_ID, waitFor } from "../../e2e/telegram-harness.mjs";
import { TaskBoardService } from "../../src/application/task-board-service.mjs";
import { TaskLifecycleService } from "../../src/application/task-lifecycle-service.mjs";
import { samePath } from "../../src/infrastructure/filesystem/config.mjs";
import { runTaskGitCommand, TaskGitWorkspaceService } from "../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { localWebAccessUrl } from "../../src/infrastructure/network/loopback-web-access.mjs";
import { readRuntimeState, RuntimeStateStore } from "../../src/infrastructure/persistence/runtime-state-store.mjs";
import { TaskBoardStore } from "../../src/infrastructure/persistence/task-board-store.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { launchBrowser } from "../public/composer-production.fixture.mjs";

const app = path.resolve(import.meta.dirname, "../..");

function pendingRetry(target, id) {
  return { ...target, id, clientUserMessageId: `command-${id}`, chatId: CHAT_ID, taskTitle: "Deleted",
    input: [{ type: "text", text: id }], temporaryFiles: [], attempts: 1, laneReleased: true,
    clientSource: "desktop-control", conflictKind: "message-intake", telegramDeliveryRequested: false,
    lastErrorCode: "ERR_CODEX_WORKING_DIRECTORY_UNAVAILABLE", lastError: "Рабочая директория Codex недоступна",
    createdAt: new Date().toISOString() };
}

async function seedCatalog(dataDir, { repositoryRoot, projectRoot, externalRoot, afterDelete }) {
  const databaseFile = path.join(dataDir, "journal.sqlite");
  const catalog = new WorkspaceCatalogStore({ databaseFile });
  const board = new TaskBoardStore({ databaseFile });
  const history = new LocalTaskSyncStore({ filePath: path.join(dataDir, "task-sync.json"), databaseFile });
  const runtime = new RuntimeStateStore({ dataDir });
  const forward = repositoryRoot !== projectRoot;
  let interruptDelete = false;
  const gitWorkspaces = new TaskGitWorkspaceService({ dataDir, recordTiming: () => {},
    runCommand: (args, options) => {
      if (interruptDelete && args[0] === "update-ref" && args[1] === "-d" && args[2].startsWith("refs/heads/")) {
        interruptDelete = false;
        throw new Error("Fixture interrupted Delete after removing the worktree");
      }
      return runTaskGitCommand(args, options);
    },
  });
  const taskBoard = new TaskBoardService({ store: board, workspaceCatalog: catalog });
  const lifecycle = new TaskLifecycleService({ taskBoard, workspaceCatalog: catalog, taskGitWorkspaces: gitWorkspaces });
  try {
    await catalog.load();
    await history.load();
    await runtime.load();
    const workspace = catalog.createWorkspace({ name: "Managed selection fixture",
      ...(afterDelete && { settings: { workingDirectory: projectRoot } }) });
    const targets = {};
    const names = afterDelete ? ["Regular", "Managed", "Deleted", "Foreign deleted"]
      : ["Regular", "Managed", "Other owner", "Foreign", "Unknown", "OpenCode"];
    if (forward && !afterDelete) names.push("Outside project");
    for (const [index, name] of names.entries()) {
      const stream = catalog.createStream({
        workspaceId: workspace.id, name, settings: {
          workingDirectory: !afterDelete || name === "Foreign deleted" || name === "Regular" ? projectRoot
            : name === "Deleted" && forward ? externalRoot : "",
        },
      });
      const threadId = name === "OpenCode" ? "ses_fixture" : `10000000-0000-4000-8000-00000000000${index + 1}`;
      let directory = projectRoot;
      let task, managed;
      if (["Managed", "Other owner", "Outside project", "Deleted"].includes(name)) {
        task = board.create({ text: name, bucket: "workspace", workspaceId: workspace.id, taskPrefix: "Fixture" });
        const outsideProject = name === "Outside project";
        managed = await gitWorkspaces.prepare({
          taskId: task.id, taskNumber: task.taskNumber,
          projectRoot: outsideProject ? repositoryRoot : projectRoot, dependencyMode: "skip",
        });
        directory = path.join(managed.projectRoot, outsideProject ? "sibling" : "nested");
        board.claim(task.id, { workspaceId: workspace.id, streamId: stream.id,
          provider: "codex", threadId, turnId: "fixture-turn", operationId: `claim-${index}` });
      }
      if (name === "Foreign") directory = targets["Other owner"].projectRoot;
      if (name === "Foreign deleted") directory = targets.Deleted.projectRoot;
      if (name === "Unknown") directory = externalRoot;
      if (name === "OpenCode") directory = externalRoot;
      const provider = name === "OpenCode" ? "opencode" : "codex";
      const target = { streamId: stream.id, provider, threadId, projectRoot: directory, source: "created" };
      targets[name] = target;
      catalog.bindThread(target);
      await history.recordHistory(target, [{ id: `retained-${index}`, status: "completed", completed: true,
        messages: [{ role: "agent", itemId: `answer-${index}`, text: `${name} retained answer` }] }]);
      if (name === "Deleted") {
        const original = { taskId: task.id, operationId: "delete-fixture" };
        if (!forward) await writeFile(path.join(directory, "local.txt"), "synthetic local changes");
        const preview = await lifecycle.delete(original);
        const confirm = () => lifecycle.delete({ ...original, confirmCleanup: true, expectedCleanupToken: preview.cleanupToken });
        if (forward) {
          interruptDelete = true;
          await assert.rejects(confirm(), /Fixture interrupted Delete/);
          await assert.rejects(access(managed.projectRoot), { code: "ENOENT" });
          const resumed = await lifecycle.resumeConfirmedDelete({ ...original, priorPreview: preview,
            originalArguments: { task_id: task.id, confirm_cleanup: true, expected_cleanup_token: preview.cleanupToken },
            preservedFiles: [], previewRequestId: "delete-preview-fixture" });
          assert.equal(resumed.cleanup.workspaces.length, 0);
        } else {
          assert.equal((await confirm()).deleted, true);
        }
        assert.equal(taskBoard.task(task.id, { required: false }), null);
        await assert.rejects(access(managed.projectRoot), { code: "ENOENT" });
      }
    }
    const initial = targets.Regular;
    await runtime.save({ activeProvider: initial.provider, activeProjectRoot: initial.projectRoot,
      threadIds: { codex: initial.threadId }, streamId: initial.streamId,
      ...(afterDelete && {
        pendingInputs: [pendingRetry(targets.Deleted, "retry-original"), pendingRetry(targets.Deleted, "leave-pending"),
          pendingRetry(targets["Foreign deleted"], "retry-foreign")],
      }) });
    return targets;
  } finally {
    await runtime.close();
    await history.close();
    await board.close();
    await catalog.close();
  }
}

for (const project of ["repository root", "nested-only project"]) {
  test(`the Web client selects the exact managed Codex Thread for a ${project}`,
    { timeout: 60_000 }, (t) => verifyManagedSelection(t, project === "nested-only project"));
}
for (const forward of [false, true]) {
  test(`cold Codex history and explicit deferred Retry after ${forward ? "continued Delete through Web" : "direct Delete through Desktop"}`,
    { timeout: 60_000 }, t => verifyManagedSelection(t, forward, true));
}

async function verifyManagedSelection(t, nested, afterDelete = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-managed-selection-"));
  const dataDir = path.join(root, "data");
  const repositoryRoot = path.join(root, "project");
  const projectRoot = nested ? path.join(repositoryRoot, "project-scope") : repositoryRoot;
  const externalRoot = path.join(root, "external");
  const profile = path.join(root, "profile");
  const configFile = path.join(root, "config.json");
  const providerState = path.join(root, "codex.json");
  const owner = new E2eChildProcessOwner({ label: "managed selection fixture" });
  const telegram = new FakeTelegramApi();
  let browser;
  try {
    await Promise.all([dataDir, projectRoot, externalRoot, profile].map((dir) => mkdir(dir, { recursive: true })));
    const git = (...args) => execFileSync("git", args, { cwd: repositoryRoot, windowsHide: true });
    git("init", "-q", "--initial-branch=main");
    if (afterDelete) await writeFile(path.join(repositoryRoot, ".gitignore"), "/WIP/\n/project-scope/WIP/\n");
    await mkdir(path.join(projectRoot, "nested"));
    await writeFile(path.join(projectRoot, "nested", "fixture.txt"), "fixture");
    if (nested) {
      await mkdir(path.join(repositoryRoot, "sibling"));
      await writeFile(path.join(repositoryRoot, "sibling", "fixture.txt"), "outside the configured project");
    }
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "commit", "-qm", "Fixture");
    const targets = await seedCatalog(dataDir, { repositoryRoot, projectRoot, externalRoot, afterDelete });
    const threads = await Promise.all(Object.entries(targets).filter(([, target]) => target.provider === "codex")
      .map(async ([name, target]) => {
        const thread = { id: target.threadId, cwd: target.projectRoot, name, turns: [], updatedAt: 0 };
        if (!afterDelete) return thread;
        const rollout = path.join(root, `rollout-${target.threadId}.jsonl`);
        const timestamp = new Date().toISOString();
        await writeFile(rollout, JSON.stringify({ timestamp, type: "session_meta",
          payload: { id: target.threadId, cwd: target.projectRoot, timestamp, originator: "codex" } }) + "\n");
        return { ...thread, path: rollout, managedRolloutPath: rollout, managedRolloutOrdinal: 1 };
      }));
    await writeFile(providerState, JSON.stringify({
      nextThread: 10, nextTurn: 10, nextMessage: 10, requestCounts: {}, threads,
    }));
    const portProbe = createServer().listen(0, "127.0.0.1");
    await once(portProbe, "listening");
    const port = portProbe.address().port;
    await new Promise((resolve, reject) => portProbe.close(error => error ? reject(error) : resolve()));
    const origin = `http://127.0.0.1:${port}`;
    await telegram.start();
    await writeFile(configFile, JSON.stringify({
      components: { telegram: true, miniApp: true, androidApp: false, codexContextCleanup: false },
      telegramBotToken: "123:test-token", telegramApiBaseUrl: telegram.baseUrl,
      allowedUserIds: [USER_ID], allowedChatIds: [CHAT_ID],
      miniApp: { host: "127.0.0.1", port, quickTunnel: { enabled: false }, worker: { enabled: false } },
      provider: "codex", projectRoot, dataDir,
      projects: [{ path: projectRoot, name: "Registered fixture" }],
      codexExecutable: process.execPath,
      codexExecutableArgs: [path.join(app, "e2e/fake-codex-app-server.mjs"), "--state", providerState],
      codexExecutableAutoUpdate: false, createInitialThreadOnStartup: false,
      ...(afterDelete && { codexSandboxMode: nested ? "workspace-write" : "danger-full-access" }),
      codexRolloutContext: { enabled: false }, codexRateLimitPolling: false, claudeRateLimitPolling: false,
      guardConcurrentRepositoryWrites: false, taskBoard: { triageEnabled: false },
      voiceEnabled: false, ttsEnabled: false, diagnostics: { sentry: { enabled: false, dsn: "" } },
    }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(PATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|PATHEXT|COMSPEC|OS|TEMP|TMP|USERDOMAIN|USERNAME|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES)$/iu.test(name)));
    Object.assign(env, {
      AGENT_HUB_RUNTIME_ROOT: root, AGENT_HUB_CONFIG: configFile, AGENT_HUB_ISOLATED_ACCEPTANCE: "1",
      AGENT_HUB_DISABLE_SECRET_ACL: "1", HOME: profile, USERPROFILE: profile, CODEX_HOME: path.join(profile, "codex"),
      APPDATA: path.join(profile, "roaming"), LOCALAPPDATA: path.join(profile, "local"),
    });
    const preload = path.join(root, "loopback-only.mjs");
    await writeFile(preload, `
      const fetch = globalThis.fetch;
      globalThis.fetch = (input, options) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.hostname !== "127.0.0.1") throw new Error("Non-loopback fetch in isolated fixture");
        return fetch(input, options);
      };
    `);
    owner.start(() => spawn(process.execPath, ["--import", pathToFileURL(preload).href, path.join(app, "agent-hub-main.mjs")], {
      cwd: app, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    }));
    const control = (action, params = {}) => callDesktopControl(action, params, { runtimeRoot: root, timeoutMs: 3_000 });
    await waitFor(async () => owner.child.exitCode != null || (await control("runtime-health")).ready,
      "isolated Hub Ready", 20_000);
    assert.equal(owner.child.exitCode, null, "isolated Hub exited before Ready");
    if (afterDelete) {
      const action = nested ? await localWebControl(origin, root) : control;
      await verifyDeletedSelection({ control: action, targets, dataDir, providerState, cwd: nested ? externalRoot : projectRoot,
        projectRoot, expectedSandbox: nested ? "workspaceWrite" : "dangerFullAccess" });
      return;
    }
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8_000);
    await page.route(url => url.protocol === "https:" || (url.protocol === "http:" && url.origin !== origin),
      route => route.fulfill({ body: "" }));
    await page.addInitScript(() => {
      window.fixtureToasts = [];
      new MutationObserver(() => {
        const text = document.querySelector("[data-toast]")?.textContent?.trim();
        if (text && window.fixtureToasts.at(-1) !== text) window.fixtureToasts.push(text);
      }).observe(document, { subtree: true, childList: true, characterData: true });
    });
    const secret = (await readFile(path.join(root, "local-web.secret"), "utf8")).trim();
    await page.goto(localWebAccessUrl(origin, secret));
    await page.evaluate(() => window.AgentHubLocalSessionReady);

    const clickStream = (target) => page.locator(`[data-stream-task-id="${target.streamId}"]:visible`).first().click();
    async function select(name, expectedStatus = 200) {
      const target = targets[name];
      const selection = page.waitForResponse(response => {
        if (new URL(response.url()).pathname !== "/api/control" || response.request().method() !== "POST") return false;
        const { action, params } = response.request().postDataJSON() ?? {};
        return action === "select-task" && params?.streamId === target.streamId;
      });
      const [response] = await Promise.all([selection, clickStream(target)]);
      const { result, error } = await response.json();
      await page.locator("[data-chat-pane]").getByText(`${name} retained answer`, { exact: true }).first().waitFor();
      assert.equal(response.status(), expectedStatus, error ?? name);
      if (expectedStatus === 200) {
        assert.equal(result.selectionChanged, true);
        const selected = (await control("snapshot")).selected;
        assert.equal(selected.streamId, target.streamId);
        assert.equal(selected.provider, target.provider);
        assert.equal(selected.threadId, target.threadId);
        const saved = await readRuntimeState(dataDir);
        assert.ok(samePath(saved.activeProjectRoot, target.projectRoot), saved.activeProjectRoot);
      } else {
        assert.equal(error, "проект привязанного сообщения больше не разрешён");
        await page.locator("[data-toast]").filter({ hasText: error }).waitFor();
      }
    }
    await select("Managed");
    await select("Regular");
    await select("Managed");
    await page.reload();
    await page.locator("[data-chat-pane]").getByText("Managed retained answer", { exact: true }).first().waitFor();
    const repeat = await control("select-task", { ...targets.Managed, deferSnapshot: true });
    assert.deepEqual(repeat, { selectionChanged: false, snapshotDeferred: true });
    assert.deepEqual(await page.evaluate(() => window.fixtureToasts), []);

    await select("Foreign", 400);
    await select("Unknown", 400);
    if (nested) await select("Outside project", 400);
    assert.equal((await control("snapshot")).selected.threadId, targets.Managed.threadId);
    await select("OpenCode");
  } catch (error) {
    t.diagnostic(owner.diagnostics().stderr ?? "");
    throw error;
  } finally {
    await browser?.close();
    await owner.stop();
    await telegram.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function localWebControl(origin, root) {
  const secret = (await readFile(path.join(root, "local-web.secret"), "utf8")).trim();
  const session = await fetch(new URL("/api/local-session", origin), {
    method: "POST", headers: { Authorization: `local ${secret}`, "Content-Type": "application/json" }, body: "{}",
  });
  assert.equal(session.status, 200);
  const cookie = session.headers.get("set-cookie").split(";", 1)[0];
  await session.arrayBuffer();
  return async (action, params = {}) => {
    const response = await fetch(new URL("/api/control", origin), {
      method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ action, params }),
    });
    const { result, error } = await response.json();
    if (!response.ok) throw new Error(error ?? `Web control failed: HTTP ${response.status}`);
    return result;
  };
}

async function verifyDeletedSelection({ control, targets, dataDir, providerState, cwd, projectRoot, expectedSandbox }) {
  const deleted = targets.Deleted;
  const opened = await control("open-task", { ...deleted, limit: 30 });
  assert.equal(opened.selectionChanged, true);
  assert.ok(opened.history.items.some(item =>
    item.messages.some(message => message.role === "agent" && message.text === "Deleted retained answer")));
  const selection = (await control("snapshot")).selected;
  assert.equal(selection.threadId, deleted.threadId);
  assert.equal(selection.streamId, deleted.streamId);
  assert.ok(samePath((await readRuntimeState(dataDir)).activeProjectRoot, deleted.projectRoot));
  const provider = () => readFile(providerState, "utf8").then(JSON.parse);
  assert.equal((await provider()).requestCounts["turn/start"] ?? 0, 0);
  const retry = id => control("deferred-input", { id, action: "retry", clientUserMessageId: `command-${id}` });
  assert.equal((await retry("retry-original")).accepted, true);
  await waitFor(async () => (await provider()).threads.find(thread => thread.id === deleted.threadId)
    ?.turns.some(turn => turn.status === "completed" && turn.items.some(item => item.clientId === "command-retry-original")),
  "original deferred command accepted and completed on the deleted Task's Codex Thread", 12_000);
  const after = await provider();
  const thread = after.threads.find(thread => thread.id === deleted.threadId);
  assert.equal(after.requestCounts["turn/start"], 1);
  assert.equal(after.requestCounts["thread/start"] ?? 0, 0);
  assert.equal(thread.turns.length, 1);
  assert.ok(samePath(thread.turns[0].cwd, cwd), thread.turns[0].cwd);
  assert.equal(thread.turns[0].sandboxType, expectedSandbox);
  await assert.rejects(control("open-task", { ...targets["Foreign deleted"], limit: 30 }),
    /проект привязанного сообщения больше не разрешён/u);
  assert.equal((await retry("retry-foreign")).accepted, true);
  await waitFor(async () => (await readRuntimeState(dataDir)).pendingInputs
    ?.some(item => item.id === "retry-foreign" && item.attempts === 2),
  "foreign deferred command remains pending", 12_000);
  assert.equal((await provider()).requestCounts["turn/start"], 1);
  assert.equal((await readRuntimeState(dataDir)).pendingInputs.find(item => item.id === "leave-pending").attempts, 1);

  const managed = targets.Managed;
  const sent = await control("send-message", { ...managed, clientUserMessageId: "live-managed-send",
    text: "Fixture ordinary message on the live managed Thread" });
  assert.equal(sent.accepted, true);
  const turn = await waitFor(async () => (await provider()).threads.find(item => item.id === managed.threadId)
    ?.turns.find(item => item.items.some(message => message.clientId === "live-managed-send")),
  "ordinary message reaches the live managed Thread", 12_000);
  assert.ok(samePath(turn.cwd, projectRoot), turn.cwd);
}
