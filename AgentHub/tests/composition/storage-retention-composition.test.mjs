import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createStorageRetentionComposition } from "../../src/composition/storage-retention-composition.mjs";
import { MaintenanceOperationStore } from "../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { writeRuntimePointer } from "../../src/infrastructure/filesystem/runtime-installation-custody.mjs";
import { defaultRuntimeRoot } from "../../src/infrastructure/filesystem/runtime-layout.mjs";

test("dev and isolated acceptance skip installed runtime cleanup", () => {
  const forbidden = new Proxy({}, { get() { throw new Error("production access forbidden"); } });
  for (const environment of [{}, { AGENT_HUB_RELEASE_ID: "r", AGENT_HUB_ISOLATED_ACCEPTANCE: "1" }]) {
    assert.equal(createStorageRetentionComposition({ config: {}, environment,
      taskGitWorkspaces: forbidden, health: forbidden, timers: forbidden, store: forbidden }), null);
  }
});

test("every installed user's startup schedules deferred ready work and periodic bounded cleanup", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-retention-composition-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new MaintenanceOperationStore({ dataDir });
  const environment = {
    AGENT_HUB_RELEASE_ID: "updated-runtime", AGENT_HUB_RUNTIME_ROOT: dataDir,
    LOCALAPPDATA: path.join(dataDir, "local"), XDG_STATE_HOME: path.join(dataDir, "state"),
  };
  const schedules = [], sources = new Map();
  let ready = false, busy = false, listed = 0;
  const service = createStorageRetentionComposition({ config: { dataDir }, store,
    taskBoard: {}, taskGitWorkspaces: { recordTiming: () => {}, storageRetentionOwner: () => ({ id: "test-owner",
      list: async () => { listed++; return { items: [], done: true }; },
      preview: async () => { throw new Error("no candidate"); }, prune: async () => { throw new Error("no candidate"); },
      reconcile: async () => { throw new Error("no intent"); } }),
      artifactRetentionOwner: options => {
        assert.equal(options.store, store);
        return { id: "task-git-artifact", reconcileInBackground: false,
          list: async () => ({ items: [], done: true }), preview: async () => { throw Error("explicit artifact input required"); },
          prune: async () => { throw Error("explicit artifact input required"); }, reconcile: async () => { throw Error("explicit artifact input required"); } };
      } },
    releaseGitWorkspaces: { storageRetentionOwner: () => ({ id: "release-generation-transport",
      list: async () => ({ items: [], done: true }), preview: async () => { throw new Error("no candidate"); },
      prune: async () => { throw new Error("no candidate"); }, reconcile: async () => { throw new Error("no intent"); } }),
      selectedRepositoryRetentionOwner: input => {
        assert.equal(typeof input.recordTiming, "function");
        assert.equal(input.store, store);
        return { id: "release-selected-repository", reconcileInBackground: false,
          list: async () => ({ items: [], done: true }),
          preview: async () => { throw Error("explicit input required"); },
          prune: async () => { throw Error("explicit input required"); },
          reconcile: async () => { throw Error("explicit input required"); } };
      } },
    releaseOperations: {},
    timers: { schedule: (name, run, delay) => schedules.push({ name, run, delay }), clear: name => sources.set("cleared", name) },
    readReady: () => ready, readBusy: () => busy, isStopping: () => false,
    health: { setDiagnosticSource: (name, read) => sources.set(name, read) }, environment,
  });
  assert.equal(listed, 0, "constructing the installed runtime does no discovery");
  service.scheduleInitial();
  assert.equal(schedules[0].delay, 5000);
  await service.runOnce(); assert.equal(listed, 0);
  ready = true; busy = true;
  await service.runOnce(); assert.equal(listed, 0);
  busy = false;
  schedules[0].run(); await service.runOnce();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(listed, 1);
  assert.equal(sources.get("storageRetention")().state, "idle");
  assert.equal(schedules.at(-1).delay, 6 * 60 * 60_000);
  const anotherRuntime = defaultRuntimeRoot({ environment });
  await mkdir(anotherRuntime, { recursive: true });
  for (const [root, releaseId] of [[dataDir, "selected-retired"], [anotherRuntime, "other-retired"]]) {
    await writeRuntimePointer(root, {
      current: "updated-runtime", previous: null, runtimeRetention: {
        version: 1, current: null, previous: null, retired: [{
          releaseId, manifestSha256: "1".repeat(64), root: { dev: "1", ino: "2", birthFileTime: "3" },
          retiredAt: "2026-01-01T00:00:00.000Z",
        }],
      },
    });
  }
  const releaseOwner = service.owners.find(owner => owner.id === "runtime-release");
  const result = await releaseOwner.list({ limit: 10, context: { releaseId: "updated-runtime" } });
  assert.deepEqual(result.items.map(item => item.releaseId), ["selected-retired"]);
  await service.close();
  assert.equal(sources.get("cleared"), "storage-retention");
});
