import assert from "node:assert/strict";
import test from "node:test";

import { createCodexLifecycleComposition } from "../../src/composition/codex-lifecycle-composition.mjs";

function identity(version, digest) {
  return { path: `C:/Codex/${version}/codex.exe`, version,
    sha256: digest.repeat(64), source: "vscode", publisher: "OpenAI" };
}

test("only a changed active executable schedules a background catalog refresh", async () => {
  const prior = identity("0.171.0", "A");
  const next = identity("0.177.1", "B");
  let active = prior;
  let stopping = false;
  let onPrepared;
  let refreshAllowed;
  let finishCatalog;
  let refreshes = 0;
  const catalog = new Promise(resolve => { finishCatalog = resolve; });
  const { start, runtime, executableUpdates } = createCodexLifecycleComposition({
    config: { dataDir: "fixture-data" },
    rpcTimeoutMs: 1_000,
    hubMcpServer: {},
    runtimeDependencies: {
      isStopping: () => stopping,
      refreshCodexModelsAfterUpdate: (canRefresh) => {
        refreshAllowed = canRefresh;
        refreshes++;
        return catalog;
      },
    },
    controllerDependencies: {},
  });
  executableUpdates.startBackgroundChecks = options => { onPrepared = options.onPrepared; };
  executableUpdates.diagnostics = () => ({ active });
  runtime.start = async () => {};
  await start();

  runtime.applyPreparedUpdate = async () => false;
  await onPrepared();
  assert.equal(refreshes, 0);
  runtime.applyPreparedUpdate = async () => true;
  await onPrepared();
  assert.equal(refreshes, 0);

  runtime.applyPreparedUpdate = async () => {
    active = next;
    return true;
  };
  await onPrepared();
  assert.equal(refreshes, 1);
  assert.equal(refreshAllowed(), true);
  active = prior;
  assert.equal(refreshAllowed(), false);
  active = next;
  finishCatalog();

  stopping = true;
  assert.equal(refreshAllowed(), false);
  runtime.applyPreparedUpdate = async () => {
    active = prior;
    return true;
  };
  await onPrepared();
  assert.equal(refreshes, 1);
});
