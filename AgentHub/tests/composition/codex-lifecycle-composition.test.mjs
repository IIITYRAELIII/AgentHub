import assert from "node:assert/strict";
import test from "node:test";

import { createCodexLifecycleComposition } from "../../src/composition/codex-lifecycle-composition.mjs";

function identity(version, digest) {
  return { path: `C:/Codex/${version}/codex.exe`, version,
    sha256: digest.repeat(64), source: "vscode", publisher: "OpenAI" };
}

test("only an explicitly installed active executable refreshes the Codex catalog", async () => {
  const prior = identity("0.171.0", "A");
  const next = identity("0.177.1", "B");
  let active = prior;
  let stopping = false;
  let refreshAllowed;
  let finishCatalog;
  let refreshes = 0;
  const catalog = new Promise(resolve => { finishCatalog = resolve; });
  const { start, runtime, executableUpdates, operateExecutableUpdate } = createCodexLifecycleComposition({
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
  executableUpdates.startBackgroundChecks = () => assert.fail("Startup scheduled an update");
  executableUpdates.diagnostics = () => ({ active });
  runtime.start = async () => {};
  await start();

  const apply = () => operateExecutableUpdate("apply", { candidate: next, current: prior }, {
    isIdle: () => !stopping, signal: new AbortController().signal,
  });
  runtime.applyPreparedUpdate = async () => false;
  assert.equal(await apply(), false);
  assert.equal(refreshes, 0);
  runtime.applyPreparedUpdate = async ({ onAttempt }) => { onAttempt(); return false; };
  await assert.rejects(apply(), /рабочей версии/u);
  assert.equal(refreshes, 0);

  runtime.applyPreparedUpdate = async ({ onAttempt }) => {
    onAttempt();
    active = next;
    return true;
  };
  assert.equal(await apply(), true);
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
  assert.equal(await apply(), false);
  assert.equal(refreshes, 1);
});
