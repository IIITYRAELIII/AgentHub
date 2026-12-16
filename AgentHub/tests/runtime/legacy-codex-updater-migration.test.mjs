import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { retireLegacyCodexUpdater } from "../../src/runtime/legacy-codex-updater-migration.mjs";

test("a failed legacy updater migration can retry, and completed installations skip it", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-updater-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = path.join(root, "first"), second = path.join(root, "second");
  await Promise.all([mkdir(first), mkdir(second)]);
  const calls = [];
  async function run(_exe, _args, { env }) {
    calls.push(env.AGENT_HUB_LEGACY_CODEX_SCRIPT);
    if (calls.length === 1) throw new Error("cannot retire scheduler task");
  }
  const options = { platform: "win32", run };
  await assert.rejects(retireLegacyCodexUpdater(first, options), /cannot retire/u);
  await retireLegacyCodexUpdater(first, options);
  await retireLegacyCodexUpdater(first, options);
  await retireLegacyCodexUpdater(second, options);
  const script = root => path.join(root, "tools", "agenthub-codex-vscode-update.vbs");
  assert.deepEqual(calls, [script(first), script(first), script(second)]);
});

test("shutdown leaves migration retryable if a scheduler command returns after cancellation", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-updater-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const controller = new AbortController();
  let attempts = 0;
  await assert.rejects(retireLegacyCodexUpdater(root, {
    platform: "win32",
    signal: controller.signal,
    async run(_exe, _args, { signal }) {
      assert.equal(signal, controller.signal);
      attempts += 1;
      controller.abort();
    },
  }), { name: "AbortError" });
  await retireLegacyCodexUpdater(root, { platform: "win32", run: async () => { attempts += 1; } });
  assert.equal(attempts, 2);
});
