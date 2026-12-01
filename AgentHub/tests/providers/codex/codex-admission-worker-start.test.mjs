import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runtimeWorkerMemorySnapshot } from "../../../src/domain/runtime-worker-memory.mjs";
import {
  readCodexAdmissionActivityInWorker, readCodexTerminalRolloutInWorker, warmCodexAdmissionWorker,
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

test("terminal worker reports a synchronous postMessage failure once with elapsed time", async () => {
  const traces = [];
  await assert.rejects(readCodexTerminalRolloutInWorker(
    "unused.jsonl", { injectedUncloneable: () => {} }, (timing, outcome) => {
      traces.push({ timing, outcome });
      throw new Error("trace caller unavailable");
    },
  ), { name: "DataCloneError" });
  assert.equal(traces.length, 1);
  assert.equal(traces[0].outcome, "failed");
  assert.equal(traces[0].timing.queueDepth, 0);
  assert.ok(Number.isFinite(traces[0].timing.elapsedMs) && traces[0].timing.elapsedMs >= 0);
  assert.equal(traces[0].timing.queueWaitMs, undefined);
  assert.equal(traces[0].timing.readMs, undefined);
});

test("live terminal attachment reads recover worker exit without joining the shared worker", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-terminal-worker-"));
  const sharedFile = path.join(root, "background.jsonl");
  const terminalFile = path.join(root, "terminal.jsonl");
  const exitFile = path.join(root, "exit.jsonl");
  const module = new URL("../../../src/providers/codex/codex-rollout-activity.mjs", import.meta.url);
  // Pause one stat only inside the actual rollout worker. Its other reads and
  // both workers' message queues remain production code.
  const gate = `
    import { isMainThread } from "node:worker_threads";
    import { createRequire, syncBuiltinESMExports } from "node:module";
    import { setTimeout as sleep } from "node:timers/promises";
    if (!isMainThread) {
      const fs = createRequire(${JSON.stringify(module.href)})("node:fs/promises");
      const stat = fs.stat;
      fs.stat = async (target, ...args) => {
        if (target === ${JSON.stringify(exitFile)}) process.exit(7);
        if (target === ${JSON.stringify(sharedFile)}) {
          await fs.writeFile(${JSON.stringify(path.join(root, "held"))}, "");
          while (!await stat(${JSON.stringify(path.join(root, "release"))}).then(() => true, () => false)) {
            await sleep(5);
          }
        }
        return stat(target, ...args);
      };
      syncBuiltinESMExports();
    }
  `;
  try {
    await Promise.all([writeFile(sharedFile, "{}\n"), writeFile(terminalFile,
      JSON.stringify({ type: "event_msg", payload: {
        type: "task_complete", turn_id: "turn-1", last_agent_message: "Text",
      } }) + "\n")]);
    const preload = `data:text/javascript,${encodeURIComponent(gate)}`;
    const program = `
      import assert from "node:assert/strict";
      import { stat, writeFile } from "node:fs/promises";
      import { setTimeout as sleep } from "node:timers/promises";
      import { readCodexRolloutActivity, readCodexTerminalAttachmentActivity } from ${JSON.stringify(module.href)};
      let backgroundDone = false;
      const background = readCodexRolloutActivity(${JSON.stringify(sharedFile)}).then(() => { backgroundDone = true; });
      try {
        while (!await stat(${JSON.stringify(path.join(root, "held"))}).then(() => true, () => false)) await sleep(5);
        const failures = [];
        await assert.rejects(readCodexTerminalAttachmentActivity(
          ${JSON.stringify(exitFile)}, { freshnessMs: Infinity, reparseTail: true },
          (timing, outcome) => { failures.push({ ...timing, outcome }); },
        ), /exited with code 7/u);
        assert.equal(failures.length, 1);
        assert.equal(failures[0].outcome, "failed");
        assert.equal(failures[0].queueDepth, 0);
        assert.ok(Number.isFinite(failures[0].elapsedMs) && failures[0].elapsedMs >= 0);
        assert.equal(failures[0].readMs, undefined);
        let timing;
        const activity = await readCodexTerminalAttachmentActivity(
          ${JSON.stringify(terminalFile)}, { freshnessMs: Infinity, reparseTail: true },
          (value, outcome) => { timing = { ...value, outcome }; },
        );
        assert.equal(activity.finalMessages["turn-1"], "Text");
        assert.equal(backgroundDone, false);
        assert.equal(timing.outcome, "succeeded");
        assert.equal(timing.queueDepth, 0);
        assert.ok(timing.queueWaitMs >= 0);
        assert.ok(timing.readMs >= 0);
        assert.ok(timing.returnMs >= 0);
      } finally {
        await writeFile(${JSON.stringify(path.join(root, "release"))}, "");
        await background;
      }
    `;
    const script = path.join(root, "terminal-worker.mjs");
    await writeFile(script, program);
    await promisify(execFile)(process.execPath, ["--import", preload, script], {
      timeout: 8_000,
    });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
