import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createProviderExecutableUpdateComposition } from "../../src/composition/provider-executable-update-composition.mjs";

for (const provider of ["codex", "claude", "opencode"]) {
  test(`${provider}: checks and switches require clicks, and an active turn delays the requested switch`, async () => {
    const calls = [];
    let checked = { version: "2.3.4" };
    let current = "2.3.3";
    let previous;
    let active = false;
    let now = 100;
    let idleWait;
    const updates = createProviderExecutableUpdateComposition({
      isReady: () => true, isStopping: () => false, activeRuns: () => active ? [{ provider }] : [],
      now: () => now, wait: () => {
        idleWait = Promise.withResolvers();
        return idleWait.promise;
      },
      owners: { [provider]: {
        status: () => ({ activeVersion: current, previousVersion: previous }),
        check: async () => { calls.push("metadata"); return checked; },
        prepare: async (release, options) => {
          calls.push(options.previous ? "backup" : "asset");
          return options.previous ? previous : release.version;
        },
        apply: async (version, { isIdle }) => {
          assert.equal(isIdle(), true);
          calls.push("apply");
          [current, previous] = [version, current];
          return true;
        },
      } },
    });
    updates.resume();
    assert.equal((await updates.status(provider)).phase, "idle");
    assert.deepEqual(calls, []);
    await updates.start(provider, "check");
    await setImmediate();
    assert.equal((await updates.status(provider)).phase, "available");
    assert.deepEqual(calls, ["metadata"]);
    await assert.rejects(updates.start(provider, "install", "9.0.0"), /Сначала/u);
    active = true;
    await updates.start(provider, "install", checked.version);
    await setImmediate();
    assert.equal((await updates.status(provider)).phase, "waiting");
    assert.deepEqual(calls, ["metadata"]);
    active = false;
    idleWait.resolve();
    await setImmediate();
    assert.deepEqual(calls, ["metadata", "asset", "apply"]);
    assert.equal((await updates.status(provider)).activeVersion, "2.3.4");
    await updates.start(provider, "previous");
    await setImmediate();
    assert.equal((await updates.status(provider)).activeVersion, "2.3.3");
    checked = null;
    await updates.start(provider, "check");
    await setImmediate();
    now += 14_999;
    assert.equal((await updates.status(provider)).remainingMs, 1);
    now += 1;
    assert.equal((await updates.status(provider)).phase, "idle");
    assert.deepEqual(calls, ["metadata", "asset", "apply", "backup", "apply", "metadata"]);
  });
}

test("the pinned Codex version is available without permission to update or restore", async () => {
  const updates = createProviderExecutableUpdateComposition({
    owners: { codex: {
      supported: () => false,
      status: () => ({ activeVersion: "0.177.4", previousVersion: "0.177.3" }),
    } },
  });
  assert.deepEqual(await updates.status("codex"), { supported: false, activeVersion: "0.177.4" });
  await assert.rejects(updates.start("codex", "check"), /недоступно/u);
  await assert.rejects(updates.start("codex", "previous"), /недоступно/u);
});

test("shutdown during an explicitly requested check cannot start an install", async () => {
  const response = Promise.withResolvers();
  const updates = createProviderExecutableUpdateComposition({
    isReady: () => true, isStopping: () => false, activeRuns: () => [],
    owners: { codex: {
      check: () => response.promise,
      status: () => ({}),
      prepare: () => assert.fail("A downloaded artifact was requested"),
    } },
  });
  await updates.start("codex", "check");
  updates.pause();
  response.resolve({ version: "2.3.4" });
  await setImmediate();
  assert.equal((await updates.status("codex")).phase, "idle");
  updates.resume();
  await assert.rejects(updates.start("codex", "install", "2.3.4"), /Сначала/u);
});
