import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { callDesktopControl } from "../../desktop-control.mjs";
import { cleanupE2eTemporaryRoot, E2eChildProcessOwner, waitFor } from "../../e2e/telegram-harness.mjs";
import { installerScope } from "../../src/application/installer-cutover.mjs";
import { MaintenanceOperationStore } from "../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { messageRequestFingerprint } from "../../src/infrastructure/persistence/message-receipts.mjs";
import { RuntimeStateStore } from "../../src/infrastructure/persistence/runtime-state-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { applyFixtureSnapshot, launchBrowser, openFixture, snapshot as browserSnapshot } from "../public/composer-production.fixture.mjs";

const source = path.resolve(import.meta.dirname, "../..");
const threadId = "10000000-0000-4000-8000-000000000799";
const pausedThreadId = "10000000-0000-4000-8000-000000000789";
const readJson = async file => JSON.parse(await readFile(file, "utf8"));

test("cold Hub releases an installer wait and dispatches the original queue", { timeout: 90_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-installer-startup-"));
  const owner = new E2eChildProcessOwner({ label: "installer startup fixture" });
  const dataDir = path.join(root, "data");
  const projectRoot = path.join(root, "project");
  const configFile = path.join(root, "config.json");
  const stateFile = path.join(root, "provider.json");
  const operations = new MaintenanceOperationStore({ dataDir });
  const scope = installerScope(dataDir);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|COMSPEC|PATH|PATHEXT|TEMP|TMP)$/iu.test(key)));
  Object.assign(env, {
    AGENT_HUB_RUNTIME_ROOT: root, AGENT_HUB_CONFIG: configFile,
    AGENT_HUB_DISABLE_SECRET_ACL: "1", AGENT_HUB_ISOLATED_ACCEPTANCE: "1",
    AGENT_HUB_RELEASE_ID: "installer-startup-fixture",
    HOME: path.join(root, "home"), USERPROFILE: path.join(root, "home"),
    APPDATA: path.join(root, "appdata"), LOCALAPPDATA: path.join(root, "localappdata"),
    CODEX_HOME: path.join(root, "codex"),
  });
  if (process.env.AGENT_HUB_TEST_DEPENDENCY_PRELOAD) {
    env.NODE_OPTIONS = `--require="${process.env.AGENT_HUB_TEST_DEPENDENCY_PRELOAD.replaceAll("\\", "/")}"`;
  }
  const control = (action, params = {}) => callDesktopControl(action, params, { runtimeRoot: root, timeoutMs: 1_500 });
  const acceptedIds = async () => (await readJson(stateFile)).threads.find(row => row.id === threadId)
    .turns.flatMap(turn => turn.items.filter(item => item.type === "userMessage").map(item => item.clientId));
  const idle = async () => {
    const state = (await control("runtime-health")).installerCutover;
    const turns = (await readJson(stateFile)).threads.find(row => row.id === threadId).turns;
    return turns.every(turn => turn.status !== "inProgress") && state.activeCount === 0 && !state.pendingAdmission;
  };
  const browserQueue = (item, receipt) => ({
    ...browserSnapshot(receipt ? [{ ...receipt, streamId: "stream-a", threadId: "thread-a" }] : []),
    version: item.id,
    deferredInputs: [{ ...item, streamId: "stream-a", threadId: "thread-a" }],
  });
  let log = "";
  let browser;
  const start = async () => {
    const child = owner.start(() => spawn(process.execPath, [path.join(source, "agent-hub-main.mjs")], {
      cwd: source, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    }));
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", bytes => { log = (log + bytes).slice(-8000); });
    }
    const result = await waitFor(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return { exited: child.exitCode ?? child.signalCode };
      const health = await control("runtime-health");
      return health.ready && health;
    }, "isolated Hub Ready", 15_000);
    assert.equal(result.exited, undefined);
    return result;
  };
  try {
    await mkdir(projectRoot, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const catalog = new WorkspaceCatalogStore({ databaseFile: path.join(dataDir, "journal.sqlite") });
    const runtime = new RuntimeStateStore({ dataDir });
    const targets = [];
    try {
      await catalog.load();
      await runtime.load();
      const workspace = catalog.createWorkspace({ name: "Installer restart fixture" });
      for (const id of [threadId, pausedThreadId]) {
        const stream = catalog.createStream({ workspaceId: workspace.id, name: id });
        catalog.updateStreamSettings(stream.id, { project: projectRoot });
        const target = { provider: "codex", workspaceId: workspace.id, streamId: stream.id, projectRoot, threadId: id };
        catalog.bindThread(target);
        targets.push(target);
      }
      for (const [index, id] of ["original-first", "original-second", "original-paused"].entries()) {
        const target = targets[index === 2 ? 1 : 0];
        const text = `Installer restart queue ${id}`;
        const createdAt = new Date(Date.now() - 10_000 + index).toISOString();
        const reason = "runtime-restart";
        const item = { ...target, id, clientUserMessageId: id, clientSource: "desktop-control",
          input: [{ type: "text", text }], temporaryFiles: [], createdAt, queueOrder: index + 1,
          waitReason: reason, conflictKind: reason, clientProjectionIntent: "conversation",
          paused: index === 2, manualPaused: index === 2 };
        await runtime.saveDeferredIntake({ item, destination: "queued", receipt: {
          ...target, clientUserMessageId: id, createdAt,
          fingerprint: await messageRequestFingerprint({ text, attachmentIdentities: [] }),
          result: { id, accepted: true, queued: true, deferred: true, reason, displayText: text,
            clientProjectionIntent: "conversation" },
        } });
      }
    } finally { await runtime.close(); await catalog.close(); }
    const installerRecord = (operationId, phase) => ({ ...scope, operationId,
      status: "running", phase, metadata: { autonomousInstaller: { runtimeRoot: root, mode: "wait",
        waitAdmissionProtocol: 2, maintenanceAdmissionProtocol: 1 } } });
    const historical = operations.create(installerRecord("historical-install", "installer-applying"));
    const timestamp = new Date().toISOString();
    const fakeThreads = await Promise.all(targets.map(async target => {
      const rollout = path.join(root, `rollout-${target.threadId}.jsonl`);
      await writeFile(rollout, JSON.stringify({ timestamp, type: "session_meta",
        payload: { id: target.threadId, cwd: projectRoot, timestamp, originator: "codex" } }) + "\n");
      return { id: target.threadId, cwd: projectRoot, name: target.threadId, turns: [],
        path: rollout, managedRolloutPath: rollout, model: "fake-codex", updatedAt: Math.floor(Date.now() / 1000) };
    }));
    await writeFile(stateFile, JSON.stringify({ nextThread: 800, nextTurn: 800, nextMessage: 1, requestCounts: {}, threads: fakeThreads }));
    await writeFile(configFile, JSON.stringify({
      components: { telegram: false, miniApp: false, androidApp: false, codexContextCleanup: false },
      provider: "codex", projectRoot, projects: [{ name: "Owned fixture", path: projectRoot }], dataDir,
      codexExecutable: process.execPath, codexExecutableArgs: [path.join(source, "e2e/fake-codex-app-server.mjs"),
        "--state", stateFile, "--require-isolated-acceptance"],
      codexExecutableAutoUpdate: false, createInitialThreadOnStartup: false,
      codexRolloutContext: { enabled: false }, codexRateLimitPolling: false, claudeRateLimitPolling: false,
      guardConcurrentRepositoryWrites: false, taskBoard: { triageEnabled: false },
      diagnostics: { sentry: { enabled: false, dsn: "" } },
    }));

    const health = await start();
    const snapshot = await control("snapshot");
    const paused = snapshot.deferredInputs.find(item => item.id === "original-paused");
    assert.equal(paused?.manualPaused, true);
    t.diagnostic(JSON.stringify({ admissionClosed: health.installerCutover.admissionClosed,
      pausedWaitReason: paused.waitReason, acceptedIds: await acceptedIds() }));
    assert.equal(health.installerCutover.admissionClosed, false);
    assert.notEqual(paused.waitReason, "runtime-restart");
    assert.equal(paused.conflictKind, "queue-backlog");
    assert.equal(snapshot.restartPending, false);
    const pausedReceipt = snapshot.messageReceipts.find(item => item.clientUserMessageId === "original-paused");
    assert.equal(pausedReceipt?.queued, true);
    assert.equal(pausedReceipt.reason, "queue-backlog");
    await waitFor(async () => (await acceptedIds()).length >= 2, "original FIFO queue reaches provider");
    assert.deepEqual(await acceptedIds(), ["original-first", "original-second"]);
    assert.deepEqual(operations.getReadonly(historical.operationId), historical);

    await waitFor(idle, "the original turns finish before the next cold start");
    await owner.stop();
    const second = await start();
    assert.notEqual(second.process.instanceId, health.process.instanceId);
    assert.equal(second.installerCutover.admissionClosed, false);
    assert.deepEqual(operations.getReadonly(historical.operationId), historical);
    const newId = "fresh-after-two-starts";
    const sent = await control("send-message", { ...targets[0], text: "Fresh input", clientUserMessageId: newId });
    assert.equal(sent.accepted, true);
    assert.notEqual(sent.reason, "runtime-restart");
    await waitFor(async () => (await acceptedIds()).includes(newId), "new input reaches provider");
    assert.deepEqual(await acceptedIds(), ["original-first", "original-second", newId]);
    assert.equal((await readJson(stateFile)).threads.find(row => row.id === pausedThreadId).turns.length, 0);

    await waitFor(idle, "new turn reaches idle before current installer cutover");
    const { instanceToken } = await readJson(path.join(dataDir, "bot.lock"));
    const checkpoint = params => control("runtime-maintenance-checkpoint", { ...params, dataDir, instanceId: instanceToken });
    const createInstaller = operationId => checkpoint({ action: "create", operationId,
      record: installerRecord(operationId, "installer-waiting") });
    await assert.rejects(createInstaller("competing-install"), /already owns this runtime/u);
    const settled = await checkpoint({ action: "transition", operationId: historical.operationId,
      revision: historical.revision, changes: { status: "failed", phase: "previous-ready", outcome: "rolled-back" } });
    assert.equal(settled.applied, true);
    const current = await createInstaller("current-install");
    const cutover = await control("installer-wait-cutover", { operationId: current.operationId,
      process: second.process, oldProcesses: [null, { pid: second.process.pid }] });
    assert.equal(cutover.installerCutover.admissionClosed, true);
    const currentWaitId = "queued-by-current-install";
    const queued = await control("send-message", { ...targets[0], followUpMode: "queue", text: "Wait for the current cutover",
      clientUserMessageId: currentWaitId });
    assert.equal(queued.queued, true);
    assert.equal(queued.reason, "runtime-restart");
    const waiting = (await control("snapshot")).deferredInputs.find(item => item.clientUserMessageId === currentWaitId);
    assert.equal(waiting?.conflictKind, "runtime-restart");
    assert.deepEqual(await acceptedIds(), ["original-first", "original-second", newId]);

    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await openFixture(page, { fixtureSnapshot: browserQueue(waiting) });
    const waitingRow = page.locator(`.queue-item[data-queue-id="${waiting.id}"]`);
    await waitingRow.waitFor({ state: "visible" });
    assert.match(await waitingRow.innerText(), /Ожидает перезапуска Hub/u);
    await applyFixtureSnapshot(page, browserQueue(paused, pausedReceipt));
    const pausedRow = page.locator('.queue-item[data-queue-id="original-paused"]');
    await pausedRow.waitFor({ state: "visible" });
    assert.doesNotMatch(await pausedRow.innerText(), /Ожидает перезапуска Hub/u);
    assert.equal(await waitingRow.count(), 0);
  } catch (error) {
    t.diagnostic(log);
    throw error;
  } finally {
    await browser?.close();
    await owner.stop();
    await cleanupE2eTemporaryRoot(root);
  }
});
