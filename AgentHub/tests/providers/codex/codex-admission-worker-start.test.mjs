import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runtimeWorkerMemorySnapshot } from "../../../src/domain/runtime-worker-memory.mjs";
import {
  readCodexAdmissionActivityInWorker, warmCodexAdmissionWorker,
} from "../../../src/providers/codex/codex-rollout-activity-worker-client.mjs";

test("preparing Codex admission creates one worker that serves the first fresh read", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-admission-worker-"));
  const file = path.join(root, "rollout.jsonl");
  try {
    const threadId = "thread-under-test";
    await writeFile(file, JSON.stringify({ type: "session_meta", payload: { id: threadId } }) + "\n");
    warmCodexAdmissionWorker();
    const worker = runtimeWorkerMemorySnapshot().rollout.workers[0];
    assert.ok(worker);
    warmCodexAdmissionWorker();
    const result = await readCodexAdmissionActivityInWorker(file, file, threadId, Date.now() + 5_000);
    assert.equal(result.activity.sourceKind, "plain");
    assert.ok(!result.activity.sourceUnavailable);
    assert.equal(result.activity.running, false);
    const workers = runtimeWorkerMemorySnapshot().rollout.workers;
    assert.deepEqual(workers.map(({ generation, threadId }) => ({ generation, threadId })),
      [{ generation: worker.generation, threadId: worker.threadId }]);
  } finally {
    await rm(file, { force: true });
    await rmdir(root);
  }
});

test("preparing Codex admission alone does not keep an otherwise idle process alive", async () => {
  const module = new URL("../../../src/providers/codex/codex-rollout-activity-worker-client.mjs", import.meta.url);
  const run = promisify(execFile);
  const { stdout, stderr } = await run(process.execPath, ["--input-type=module", "-e",
    `import { warmCodexAdmissionWorker } from ${JSON.stringify(module.href)}; warmCodexAdmissionWorker();`,
  ], { timeout: 5_000 });
  assert.equal(stdout, "");
  assert.equal(stderr, "");
});
