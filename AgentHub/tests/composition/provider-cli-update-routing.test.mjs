import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createDesktopRunRouterWiring } from "../../src/composition/desktop-run-router-wiring-composition.mjs";
import { createProviderExecutableUpdateComposition } from "../../src/composition/provider-executable-update-composition.mjs";
import { DesktopControlServer, callDesktopControl } from "../../src/infrastructure/process/desktop-control.mjs";
import { MiniAppServer } from "../../src/interfaces/web/mini-app-server.mjs";

test("signed Desktop and owner Web reach all CLI update handlers in the runtime router", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-cli-update-router-"));
  const calls = [];
  const release = { version: "2.0.0" };
  let activeVersion = "1.0.0";
  const applied = Promise.withResolvers();
  const owners = Object.fromEntries(["codex", "claude", "opencode"].map(provider => [provider, {
    status: () => ({ activeVersion, previousVersion: null }),
    check: async () => { calls.push(["check", provider]); return release; },
    prepare: async candidate => {
      assert.equal(candidate, release);
      calls.push(["prepare", provider]);
      return { version: candidate.version };
    },
    apply: async ({ version }) => {
      activeVersion = version;
      calls.push(["apply", provider]);
      applied.resolve();
      return true;
    },
  }]));
  const updates = createProviderExecutableUpdateComposition({
    owners, isReady: () => true, isStopping: () => false, activeRuns: () => [],
  });
  const port = new Proxy(() => {}, { get: () => port });
  const services = new Proxy({ attachmentDirectory: directory, commandTrace: null },
    { get: (target, key) => key in target ? target[key] : port });
  const router = createDesktopRunRouterWiring({
    config: { dataDir: directory },
    constants: { taskExecutionOwners: { HUB: "hub" } },
    state: port,
    services,
    desktop: new Proxy({
      applicationCommands: {
        dispatch: () => assert.fail("CLI operations have a separate owner"),
        settingTarget: () => assert.fail("CLI operations are not settings"),
      },
      providerCliUpdateStatus: ({ provider }) => updates.status(provider),
      providerCliUpdate: ({ provider, operation, version }) => updates.start(provider, operation, version),
    }, { get: (target, key) => target[key] ?? port }),
  });
  const secret = "h".repeat(43);
  const ownerToken = "o".repeat(43), visitorToken = "v".repeat(43);
  const server = new DesktopControlServer({
    runtimeRoot: directory, handler: router.handleDesktopControl, protectSecret: async () => {},
  });
  const web = new MiniAppServer({
    host: "127.0.0.1", port: 0, localAccessSecret: secret, ownerUserId: "owner",
    journalDatabaseFile: path.join(directory, "journal.sqlite"),
    deviceStore: {
      resolveSession: async token => ({
        id: token === ownerToken ? "owner" : "visitor", deviceId: token,
      }),
    },
    controlHandler: router.handleDesktopControl,
  });
  t.after(async () => {
    await web.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  await server.start();
  const { url } = await web.start();
  const send = (token, action, params) => fetch(new URL("api/control", url), {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: `agent_hub_device=${token}` },
    body: JSON.stringify({ action, params }),
  });
  for (const provider of Object.keys(owners)) {
    const status = await callDesktopControl("provider-cli-update-status", { provider }, { runtimeRoot: directory });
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
  assert.equal((await send(ownerToken, "provider-cli-update", { provider: "codex", operation: "check" })).status, 200);
  const checked = await callDesktopControl("provider-cli-update-status", { provider: "codex" }, { runtimeRoot: directory });
  assert.deepEqual([checked.phase, checked.version], ["available", release.version]);
  assert.deepEqual(calls, [["check", "codex"]]);
  assert.equal((await send(ownerToken, "provider-cli-update", {
    provider: "codex", operation: "install", version: release.version,
  })).status, 200);
  await applied.promise;
  const installed = await callDesktopControl("provider-cli-update-status", { provider: "codex" }, { runtimeRoot: directory });
  assert.equal(installed.activeVersion, release.version);
  assert.deepEqual(calls, [["check", "codex"], ["prepare", "codex"], ["apply", "codex"]]);
});
