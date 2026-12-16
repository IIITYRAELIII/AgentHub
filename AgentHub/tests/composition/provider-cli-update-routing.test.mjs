import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeferredComposerTransferRegistry } from "../../src/application/deferred-composer-transfer-registry.mjs";
import { DeferredInputStore } from "../../src/application/deferred-input-store.mjs";
import { TaskRunRegistry } from "../../src/domain/task-runs.mjs";
import { createProviderExecutableUpdateComposition } from "../../src/composition/provider-executable-update-composition.mjs";
import { SqliteDurableCommandReceipts } from "../../src/infrastructure/persistence/sqlite-durable-command-receipts.mjs";
import { DesktopControlServer, callDesktopControl } from "../../src/infrastructure/process/desktop-control.mjs";
import { MiniAppServer } from "../../src/interfaces/web/mini-app-server.mjs";
import { importCompositionWithPorts } from "../helpers/composition-ports.fixture.mjs";

test("signed Desktop and owner Web reach all CLI update handlers from the runtime shell", { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-cli-update-router-"));
  let server, web;
  const receiptStores = new Set();
  const execute = SqliteDurableCommandReceipts.prototype.execute;
  t.mock.method(SqliteDurableCommandReceipts.prototype, "execute", function (...args) {
    receiptStores.add(this);
    return execute.apply(this, args);
  });
  t.after(async () => {
    await web?.close();
    await server?.close();
    for (const store of receiptStores) await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const calls = [];
  const release = { version: "2.0.0" };
  const providers = ["codex", "claude", "opencode"];
  const applied = new Map();
  const owners = Object.fromEntries(providers.map(provider => {
    let activeVersion = "1.0.0";
    let previousVersion = null;
    return [provider, {
      status: () => ({ activeVersion, previousVersion }),
      check: async () => { calls.push(["check", provider]); return release; },
      prepare: async (candidate, { previous }) => {
        calls.push([previous ? "prepare-previous" : "prepare", provider]);
        if (previous) return { version: previousVersion };
        assert.equal(candidate, release);
        return { version: candidate.version };
      },
      apply: async ({ version }) => {
        previousVersion = activeVersion;
        activeVersion = version;
        calls.push(["apply", provider, version]);
        applied.get(provider).resolve();
        return true;
      },
    }];
  }));
  const updates = createProviderExecutableUpdateComposition({
    owners, isReady: () => true, isStopping: () => false, activeRuns: () => [],
  });
  const unused = () => assert.fail("CLI operations do not use other desktop services");
  const { createDesktopShellComposition } = await importCompositionWithPorts(
    new URL("../../src/composition/desktop-shell-composition.mjs", import.meta.url),
    {
      "./desktop-command-wiring-composition.mjs": {
        createDesktopCommandWiring: () => ({
          desktopSnapshotActions: { openTask: unused, openTurn: unused, taskDiff: unused },
          dispatchApplicationCommand: unused,
          selectTaskFromBinding: unused,
          applicationCommands: { dispatch: unused, settingTarget: unused },
        }),
      },
    },
  );
  let router;
  createDesktopShellComposition({
    config: { projectRoot: directory, dataDir: directory, allowedUserIds: new Set(), components: {} },
    diagnostics: { reportClientError: unused },
    limits: { projects: [], taskExecutionOwners: { HUB: "hub" } }, models: {},
    state: { hostState: {}, selectedTask: () => ({}), selectedTaskTitle: () => "", saveState: unused },
    catalog: { refreshTaskCatalog: unused },
    runtime: {
      providerExecutableUpdates: updates, attachmentDirectory: directory,
      workspaceCatalogStore: {
        stream() {}, workspace() {}, activeThread() {}, threadsForStream: () => [], hierarchy: () => [],
      },
      messagePins: { list: () => [], pin() {}, unpin() {} },
      taskBoard: { task() {}, admitPreparedStart() {}, markStarted() {} },
      composerTransfers: new DeferredComposerTransferRegistry(),
      deferredInputs: new DeferredInputStore(), taskRuns: new TaskRunRegistry(),
      approvalController: {}, taskReadStateStore: { markRead() {} },
      savedLastTaskMessageRecord: () => null,
      taskExternalActivity: unused, launchTurn: unused, startTurn: unused,
      updateDeferredDesktopReceipt: unused, cleanupDeferredFiles: unused, updateDeferredMessage: unused,
      scheduleNextDeferredInput: unused, scheduleQueuedInput: unused,
    },
    provider: { agentProviders: { call: unused } },
    clients: { desktopAttachmentDescriptors: unused, desktopOpenAttachment: unused, desktopSubmitBugReport: unused },
    presentation: {},
    repositories: { resolveTaskGitRepoRoots: unused, findRepositoryWriteConflict: unused },
    serverControlController: {},
    desktopCommandsPort: { api: {}, bind(value) { router = value; } },
  });
  const secret = "h".repeat(43);
  const ownerToken = "o".repeat(43), visitorToken = "v".repeat(43);
  server = new DesktopControlServer({
    runtimeRoot: directory, handler: router.handleDesktopControl, protectSecret: async () => {},
  });
  web = new MiniAppServer({
    host: "127.0.0.1", port: 0, localAccessSecret: secret, ownerUserId: "owner",
    journalDatabaseFile: path.join(directory, "journal.sqlite"),
    deviceStore: {
      resolveSession: async token => ({
        id: token === ownerToken ? "owner" : "visitor", deviceId: token,
      }),
    },
    controlHandler: router.handleDesktopControl,
  });
  await server.start();
  const { url } = await web.start();
  const send = (token, action, params) => fetch(new URL("api/control", url), {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: `agent_hub_device=${token}` },
    body: JSON.stringify({ action, params }),
  });
  const desktop = (action, params) => callDesktopControl(action, params, { runtimeRoot: directory });
  for (const provider of providers) {
    const status = await desktop("provider-cli-update-status", { provider });
    assert.deepEqual([status.supported, status.phase, status.activeVersion], [true, "idle", "1.0.0"]);
    const response = await send(ownerToken, "provider-cli-update-status", { provider });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.result?.supported, true, JSON.stringify(body));
  }
  for (const action of ["provider-cli-update-status", "provider-cli-update"]) {
    const response = await send(visitorToken, action, { provider: "codex", operation: "check" });
    assert.equal(response.status, 400);
  }
  assert.deepEqual(calls, []);
  for (const provider of providers) {
    await desktop("provider-cli-update", { provider, operation: "check" });
    const checked = await desktop("provider-cli-update-status", { provider });
    assert.deepEqual([checked.phase, checked.version], ["available", release.version]);
    for (const operation of ["install", "previous"]) {
      const done = Promise.withResolvers();
      applied.set(provider, done);
      if (operation === "install") {
        assert.equal((await send(ownerToken, "provider-cli-update", {
          provider, operation, version: release.version,
        })).status, 200);
      } else {
        await desktop("provider-cli-update", { provider, operation });
      }
      await done.promise;
      const appliedStatus = await desktop("provider-cli-update-status", { provider });
      assert.equal(appliedStatus.activeVersion, operation === "install" ? release.version : "1.0.0");
    }
  }
  assert.deepEqual(calls, providers.flatMap(provider => [
    ["check", provider], ["prepare", provider], ["apply", provider, "2.0.0"],
    ["prepare-previous", provider], ["apply", provider, "1.0.0"],
  ]));
});
