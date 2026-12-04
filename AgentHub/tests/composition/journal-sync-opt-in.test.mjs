import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { UsageSyncAutoService } from "../../src/application/usage-sync-auto-service.mjs";
import { loadConfig } from "../../src/infrastructure/filesystem/config.mjs";
import { migrateUsageSyncServerSetting } from "../../src/infrastructure/filesystem/usage-sync-settings-migration.mjs";
import { MiniAppPublisher } from "../../src/interfaces/web/mini-app-publisher.mjs";
import { serverConfigurationEntries, updateServerConfiguration } from "../../src/interfaces/web/server-configuration.mjs";
import { ServerControlController } from "../../src/interfaces/web/server-control-controller.mjs";
import { RuntimeTimerCoordinator } from "../../src/runtime/runtime-timer-coordinator.mjs";

async function until(predicate) {
  const end = performance.now() + 3000;
  while (!predicate() && performance.now() < end) await delay(5);
  assert.ok(predicate(), "expected runtime stage was reached");
}

test("upgrading a configured Hub leaves both automatic paths off until saved opt-in", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "journal-sync-opt-in-"));
  const file = path.join(root, "config.json");
  const secret = path.join(root, "sync.secret");
  const url = "https://retained.example.invalid/sync";
  const old = {
    projectRoot: root, components: { telegram: false, miniApp: false, androidApp: false },
    usageSyncServerUrl: url, unrecognizedOption: "keep me",
  };
  await writeFile(file, JSON.stringify(old));
  await writeFile(secret, "synthetic-only".repeat(4));
  const readConfig = () => loadConfig({ configFile: file });
  const migration = () => migrateUsageSyncServerSetting({ layout: { configFile: file, root } });
  assert.equal((await migration()).reason, "configured");
  const config = await readConfig();
  assert.equal(config.usageSyncServerUrl, url);
  assert.equal(config.journalSyncEnabled, false);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), old);

  const timers = new RuntimeTimerCoordinator();
  const routes = [], counts = { metadata: 0, journal: 0, snapshot: 0, usage: 0, usagePull: 0 };
  const listeners = new Set(), aborted = new Set(), waiting = new Set();
  let hold = true;
  let version = "fixture-v1";
  const blocked = async (label, signal) => {
    waiting.add(label);
    try { await delay(5000, undefined, { signal }); }
    catch (error) { aborted.add(label); throw error; }
  };
  const publisher = new MiniAppPublisher({
    dataDirectory: root, publicUrl: "https://worker.example.invalid",
    syncSecretFile: secret, backgroundSyncEnabled: config.journalSyncEnabled,
    journalDatabase: {
      metadata: () => { counts.metadata++; return { version }; },
      snapshot: () => { counts.journal++; return { version, updatedAt: "fixed", html: "index", days: {}, turns: {} }; },
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    },
    snapshotUserIds: ["42"], backgroundBudget: { reserve: async () => 0 },
    webSocketFactory: () => { throw new Error("disabled in this fixture"); },
    controlHandler: () => { counts.snapshot++; return { version }; },
    fetchImpl: async (target, options) => {
      const route = new URL(target).pathname;
      routes.push(route);
      if (route === "/api/control/pull") return Response.json({ commands: [] });
      if (route === "/api/device/list") return Response.json({ devices: [] });
      if (route === "/api/sync/status") return new Response(null, { status: 404 });
      if (hold) await blocked(route, options.signal);
      return Response.json({ ok: true, complete: true, version });
    },
    logger: { warn() {} },
  });
  const usage = new UsageSyncAutoService({
    timers, backgroundSyncEnabled: config.journalSyncEnabled, initialDelayMs: 1, intervalMs: 1000,
    identityStore: { deviceId: "fixture-device" },
    workLogUsageStore: { usageSyncSnapshot() { counts.usage++; return { events: [], journalRevision: 1 }; } },
    remoteConfigStore: {
      load: async () => ({ enrolledAt: "fixed", serverUrl: url, lastUsageHistoryResendVersion: 999 }),
      rememberPush: async () => {}, rememberPull: async () => {},
    },
    clientFactory({ signal }) {
      return {
        push: async () => { if (hold) await blocked("usage", signal); return { ok: true }; },
        pull: async () => { counts.usagePull++; return { events: [] }; },
        summary: async () => ({}),
      };
    },
  });
  t.after(async () => { usage.stop(); timers.clearAll(); await publisher.close(); await rm(root, { force: true, recursive: true }); });
  const controller = new ServerControlController({
    config, desktopSnapshot: async () => ({ configuration: serverConfigurationEntries(config) }),
    preTurnInstructions: {}, spawnCapture: async () => {},
    persistConfiguration: options => updateServerConfiguration({ ...options, protectConfig: async () => {} }),
    setJournalSyncEnabled(enabled) {
      usage.setBackgroundSyncEnabled(enabled);
      publisher.setBackgroundSyncEnabled(enabled);
    },
  });
  usage.scheduleInitial();
  assert.equal(await publisher.start(), false);
  await until(() => routes.includes("/api/control/pull"));
  assert.deepEqual(await publisher.trustedDevices("42"), { devices: [] });
  assert.equal(listeners.size, 0);
  assert.equal(timers.has("work-log-usage-sync"), false);
  assert.deepEqual(counts, { metadata: 0, journal: 0, snapshot: 0, usage: 0, usagePull: 0 });
  assert.ok(routes.every(route => route.startsWith("/api/control/") || route.startsWith("/api/device/")));

  const change = enabled => controller.updateConfiguration({ changes: { journalSyncEnabled: enabled } });
  const optIn = await change(true);
  assert.equal(optIn.snapshot.configuration.find(entry => entry.key === "journalSyncEnabled").value, true);
  assert.equal(optIn.snapshot.configuration.find(entry => entry.key === "journalSyncEnabled").pending, false);
  await until(() => waiting.size === 3);
  assert.equal((await readConfig()).journalSyncEnabled, true);
  assert.equal((await migration()).reason, "configured");
  assert.equal((await readConfig()).journalSyncEnabled, true);
  await change(false);
  await until(() => aborted.size === 3);
  assert.equal(counts.usagePull, 0);
  assert.equal(listeners.size, 0);
  assert.equal(timers.has("work-log-usage-sync"), false);
  assert.equal((await readConfig()).journalSyncEnabled, false);

  hold = false;
  version = "fixture-v2";
  await change(true);
  await until(() => counts.usagePull > 0 && routes.filter(route => route === "/api/snapshot/push").length === 2);
  assert.equal((await readConfig()).journalSyncEnabled, true);
  const persisted = JSON.parse(await readFile(file, "utf8"));
  assert.equal(persisted.usageSyncServerUrl, url);
  assert.equal(persisted.unrecognizedOption, old.unrecognizedOption);

  await writeFile(file, JSON.stringify({ projectRoot: root, components: old.components }));
  assert.equal((await readConfig()).journalSyncEnabled, false);
  console.log(JSON.stringify({ scenario: "upgrade-with-existing-url", disabledJournalReads: 0,
    disabledSnapshotCaptures: 0, disabledUsageReads: 0, disabledUploads: 0, cancelledInFlight: aborted.size,
    controlAvailable: routes.includes("/api/device/list"), restoreAfterSave: true }));
});
