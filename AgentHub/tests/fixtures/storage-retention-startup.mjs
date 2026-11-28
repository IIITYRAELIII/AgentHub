// Run the actual production composition in a private child; observers delegate
// to the real owners. No source rewriting, Test Contour or dependency substitutes.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { StorageRetentionService } from "../../src/application/storage-retention-service.mjs";
import { TaskGitWorkspaceService } from "../../src/infrastructure/filesystem/task-git-workspace.mjs";
import { TaskIntegrationGitService } from "../../src/infrastructure/filesystem/task-integration-git.mjs";
import { RuntimeReleaseRetention } from "../../src/infrastructure/filesystem/runtime-release-retention.mjs";
import { RuntimeTimerCoordinator } from "../../src/runtime/runtime-timer-coordinator.mjs";
import { agentHubRuntimeHealth } from "../../src/application/runtime-health.mjs";
import { RuntimeUpdateBackupRetention } from "../../src/infrastructure/persistence/runtime-update-backup-retention.mjs";

const events = [], owners = [], schedules = [];
const installedSubset = process.argv.includes("--installed-subset");
const installedOwners = ["runtime-update-backup", "native-merge-transport", "runtime-release"];
const historicalOwners = [...installedOwners, "release-generation-transport", "release-selected-repository", "task-git-artifact"];
let service;
for (const Owner of [RuntimeUpdateBackupRetention, RuntimeReleaseRetention]) {
  const original = Owner.prototype.list;
  Owner.prototype.list = async function (...args) {
    events.push(`list:${this.id}`);
    return original.apply(this, args);
  };
}
for (const [Factory, method] of [[TaskGitWorkspaceService, "artifactRetentionOwner"],
  [TaskIntegrationGitService, "storageRetentionOwner"], [TaskIntegrationGitService, "selectedRepositoryRetentionOwner"]]) {
  const original = Factory.prototype[method];
  Factory.prototype[method] = function (options) {
    if (Factory === TaskGitWorkspaceService) {
      assert.ok(options.taskBoard, "real Task board must reach the native merge owner");
    } else {
      assert.equal(options.readGeneration("missing-fixture-operation", 1), null,
        "read-only historical Task owner must resolve the retention proof");
    }
    const owner = original.call(this, options);
    if (method === "selectedRepositoryRetentionOwner") {
      assert.ok(options.taskBoard);
      assert.equal(typeof options.recordTiming, "function");
      assert.equal(owner.reconcileInBackground, false);
    }
    const list = owner.list.bind(owner);
    owner.list = async (...args) => {
      events.push(`list:${owner.id}`);
      return list(...args);
    };
    owners.push(owner.id);
    return owner;
  };
}
const nativeOwner = TaskGitWorkspaceService.prototype.storageRetentionOwner;
TaskGitWorkspaceService.prototype.storageRetentionOwner = function (options) {
  assert.ok(options.taskBoard, "real Task board must reach the native merge owner");
  const owner = nativeOwner.call(this, options);
  const list = owner.list.bind(owner);
  owner.list = async (...args) => {
    events.push(`list:${owner.id}`);
    return list(...args);
  };
  return owner;
};
const initial = StorageRetentionService.prototype.scheduleInitial;
StorageRetentionService.prototype.scheduleInitial = function (...args) {
  service = this;
  assert.deepEqual(this.owners.map(owner => owner.id), historicalOwners);
  // Reproduce the published installed composition's existing three real owners
  // in the same process, with the full future composition checked above.
  if (installedSubset) this.owners = this.owners.filter(owner => installedOwners.includes(owner.id));
  events.push("initial");
  return initial.apply(this, args);
};
const schedule = RuntimeTimerCoordinator.prototype.schedule;
RuntimeTimerCoordinator.prototype.schedule = function (name, callback, milliseconds, ...rest) {
  if (name === "storage-retention") schedules.push(milliseconds);
  return schedule.call(this, name, callback, milliseconds, ...rest);
};
const close = StorageRetentionService.prototype.close;
StorageRetentionService.prototype.close = async function (...args) {
  events.push("close-enter");
  await close.apply(this, args);
  events.push("close-return");
};

let server;
let releaseDiscovery = () => {};
try {
  server = await import("../../agent-hub-server.mjs");
  // Startup's promise represents the whole runtime lifetime (waitForever),
  // rather than readiness. Observe its rejection while waiting on real health.
  let startupFailure;
  void server.startAgentHub().catch(error => { startupFailure = error; });
  const readyDeadline = Date.now() + 10_000;
  while (!agentHubRuntimeHealth.snapshot().ready && Date.now() < readyDeadline) {
    if (startupFailure) throw startupFailure;
    await delay(10);
  }
  if (startupFailure) throw startupFailure;
  process.send({ stage: "ready" });
  assert.equal(agentHubRuntimeHealth.snapshot().ready, true);
  assert.ok(service, "production bootstrap must schedule the constructed retention service");
  assert.deepEqual(owners, ["release-generation-transport", "release-selected-repository", "task-git-artifact"]);
  assert.deepEqual(service.owners.map(owner => owner.id), installedSubset ? installedOwners : historicalOwners);
  assert.deepEqual(schedules, [5000]);
  const parent = service.store.get("storage-retention:v1");
  const original = service.store.get("historical-selected-original");
  if (installedSubset) assert.deepEqual(parent.metadata.ownerIds, historicalOwners);
  if (installedSubset) assert.equal(parent.metadata.retainedHistoricalPending, undefined,
    "construction/readiness must not begin migration before the deferred timer");
  if (installedSubset) assert.equal(original.status, "reconciling");
  if (!installedSubset) assert.equal(parent, null, "readiness must precede storage discovery");
  const deadline = Date.now() + 15_000;
  // Idle is published before lease cleanup and the timer callback's finally.
  // Await the observable installed timer too, not merely the cached run status.
  while ((service.status().state !== "idle" || schedules.length < 2
      || !service.timers.has("storage-retention")) && Date.now() < deadline) await delay(25);
  assert.equal(service.status().state, "idle");
  assert.equal(service.status().more, false);
  const migrated = service.store.get("storage-retention:v1");
  assert.deepEqual(migrated.metadata.ownerIds, historicalOwners);
  assert.equal(service.status().pending, installedSubset ? 1 : 0);
  if (installedSubset) {
    assert.equal(service.status().retainedPending, 1);
    assert.deepEqual(migrated.metadata.pending, parent.metadata.pending);
    assert.deepEqual(migrated.metadata.retainedHistoricalPending, [original.operationId]);
    assert.deepEqual(service.store.get(original.operationId), original);
    assert.deepEqual(events.filter(event => event.startsWith("list:")), installedOwners.map(id => `list:${id}`));
  } else {
    assert.ok(events.includes("list:runtime-update-backup"));
    assert.ok(events.includes("list:native-merge-transport"));
    assert.ok(events.includes("list:release-generation-transport"));
  }
  assert.equal(schedules.at(-1), 6 * 60 * 60_000);
  assert.equal(agentHubRuntimeHealth.snapshot().diagnostics.storageRetention.state, "idle");
  process.send({ stage: "first-cycle", events, schedules });

  // Hold an empty, real discovery reply to make shutdown's drain observable.
  let entered, release;
  const inDiscovery = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  releaseDiscovery = release;
  const owner = service.owners[0], list = owner.list.bind(owner);
  owner.list = async (...args) => {
    const result = await list(...args);
    entered();
    await held;
    events.push("discovery-return");
    return result;
  };
  service.now = () => new Date(Date.now() + 7 * 60 * 60_000);
  const flight = service.runOnce();
  await Promise.race([inDiscovery, delay(3000).then(() => {
    throw new Error(`second-cycle discovery unavailable: ${JSON.stringify(service.status())}`);
  })]);
  process.send({ stage: "drain-probe" });
  const shuttingDown = server.shutdownAgentHub("isolated-retention-test");
  const drainDeadline = Date.now() + 3000;
  while (!events.includes("close-enter") && Date.now() < drainDeadline) await delay(10);
  assert.ok(events.includes("close-enter"));
  assert.equal(events.includes("close-return"), false, "shutdown must await the actual in-flight owner");
  assert.equal(service.timers.has("storage-retention"), false);
  release();
  await flight;
  await shuttingDown;
  assert.ok(events.indexOf("discovery-return") < events.indexOf("close-return"));
  assert.equal(service.timers.has("storage-retention"), false);
  const scheduleCount = schedules.length;
  await delay(50);
  assert.equal(schedules.length, scheduleCount, "stopped cleanup must not reschedule");
  process.send({ ok: true, events, owners, schedules }, () => process.exit(0));
} catch (error) {
  process.send?.({ ok: false, error: error.stack });
  releaseDiscovery();
  await Promise.race([server?.shutdownAgentHub("isolated-retention-failure").catch(() => {}), delay(3000)]);
  // A failed factory may have opened services before returning a shutdown owner.
  // This exits only this disposable child, never the installed Hub.
  process.exit(1);
}
