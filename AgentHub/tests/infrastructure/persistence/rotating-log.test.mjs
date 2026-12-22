import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendRotatingLog, installRotatingConsole } from "../../../src/infrastructure/persistence/rotating-log.mjs";
import { createTaskOperationTimingLogRecorder, flushRuntimeLogs } from "../../../src/infrastructure/persistence/task-operation-timing-log.mjs";
import { instanceLockIsHeld } from "../../../src/infrastructure/process/instance-lock.mjs";
import { withTaskOperationTiming } from "../../../src/infrastructure/process/task-operation-timing.mjs";

test("appendRotatingLog bounds the current log and numbered backups", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "telegram-log-"));
  const logPath = path.join(directory, "bot.log");
  try {
    await Promise.all(["first\n", "second\n", "third\n", "fourth\n"].map(value =>
      appendRotatingLog(logPath, value, { maxBytes: 12, maxFiles: 2 })));
    assert.equal(await readFile(logPath, "utf8"), "fourth\n");
    assert.equal(await readFile(path.join(directory, "bot.1.log"), "utf8"), "third\n");
    assert.equal(await readFile(path.join(directory, "bot.2.log"), "utf8"), "second\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("appendRotatingLog redacts access fragments and named secrets", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-secret-log-"));
  const logPath = path.join(directory, "hub.log");
  try {
    await appendRotatingLog(logPath, [
      "http://127.0.0.1:8787/#access=live-access-token",
      " token=live-api-token\n",
    ].join(""), { maxBytes: 10_000, maxFiles: 2 });
    const logged = await readFile(logPath, "utf8");
    assert.doesNotMatch(logged, /live-access-token|live-api-token/u);
    assert.match(logged, /#access=\[redacted\]/u);
    assert.match(logged, /token=\[redacted\]/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a failed append does not prevent the next write to that file", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-recover-log-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logDirectory = path.join(directory, "later");
  const logPath = path.join(logDirectory, "hub.log");
  await assert.rejects(appendRotatingLog(logPath, "can't append\n"), { code: "ENOENT" });
  await mkdir(logDirectory);
  await appendRotatingLog(logPath, "next append\n");
  assert.equal(await readFile(logPath, "utf8"), "next append\n");
});

test("console and timing share a file queue without delaying another journal or live progress", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-async-log-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stdoutFile = path.join(directory, "stdout.log");
  const stderrFile = path.join(directory, "stderr.log");
  let entered, release;
  const slowEntered = new Promise(resolve => { entered = resolve; });
  const slowWrite = new Promise(resolve => { release = resolve; });
  const append = fs.appendFile;
  const patchAppend = t.mock.method(fs, "appendFile", async (file, value, ...args) => {
    if (file === stdoutFile && value.includes("console first")) {
      entered();
      await slowWrite;
    }
    return append(file, value, ...args);
  });
  syncBuiltinESMExports();
  const restore = installRotatingConsole({ stdoutFile, stderrFile, mirror: false });
  const record = createTaskOperationTimingLogRecorder({ logFile: stdoutFile, maxDelayMs: 30_000 });
  const identity = { operationId: "original", taskId: "task" };
  try {
    console.log("console first");
    await slowEntered;
    record({ ...identity, component: "task-operation-timing", traceId: 1, spanId: 1, stage: "workflow",
      phase: "start", at: "2026-12-22T06:00:00.000Z" });
    console.info("console second");
    record({ ...identity, component: "task-operation-timing", traceId: 1, stage: "buffered-checkpoint",
      phase: "checkpoint", at: "2026-12-22T06:00:01.000Z" });
    assert.equal(record.readProgress(identity).live, true);
    await appendRotatingLog(stderrFile, "independent file\n");
    assert.equal(await readFile(stderrFile, "utf8"), "independent file\n");
    const flushed = flushRuntimeLogs();
    release();
    await flushed;
    const lines = (await readFile(stdoutFile, "utf8")).trim().split("\n");
    assert.equal(lines.length, 4);
    assert.match(lines[0], /console first$/u);
    assert.match(lines[1], /\[task-operation-timing\] .*"stage":"workflow"/u);
    assert.match(lines[2], /console second$/u);
    assert.match(lines[3], /\[task-operation-timing\] .*"stage":"buffered-checkpoint"/u);
  } finally {
    release();
    await flushRuntimeLogs();
    restore();
    patchAppend.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a failed timing append preserves the operation error and records sink failure on the original trace", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-failed-log-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logFile = path.join(root, "hub.log");
  const append = fs.appendFile;
  const diagnostic = t.mock.method(console, "error", () => {});
  let failed = false;
  const patchAppend = t.mock.method(fs, "appendFile", (file, text, options) => {
    if (!failed && file === logFile) {
      failed = true;
      return Promise.reject(Object.assign(new Error("fixture write failed"), { code: "EIO" }));
    }
    return append(file, text, options);
  });
  syncBuiltinESMExports();
  try {
    const record = createTaskOperationTimingLogRecorder({ logFile });
    const originalError = new Error("original operation failed");
    await assert.rejects(withTaskOperationTiming({ operationId: "original", record }, () => {
      throw originalError;
    }), error => error === originalError);
    await flushRuntimeLogs();
    const rows = (await readFile(logFile, "utf8")).trim().split("\n")
      .map(line => JSON.parse(line.split("[task-operation-timing] ")[1]));
    assert.ok(rows.some(event => event.stage === "workflow" && event.outcome === "error"));
    assert.equal(rows.at(-1).stage, "timing-sink-final");
    assert.equal(rows.at(-1).operationId, "original");
    assert.equal(rows.at(-1).batchWriteErrors, 1);
    assert.equal(diagnostic.mock.callCount(), 1);
  } finally {
    await flushRuntimeLogs();
    patchAppend.mock.restore();
    syncBuiltinESMExports();
  }
});

const handoffTest = { skip: !["win32", "linux"].includes(process.platform), timeout: 15_000 };

async function startLogHandoff(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-log-replacement-"));
  const fixture = new URL("../../fixtures/rotating-log-replacement.mjs", import.meta.url);
  const children = [];
  t.after(async () => {
    for (const { child, closed } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  });
  function start(role) {
    const child = fork(fixture, [root, role], { windowsHide: true, execArgv: [] });
    const closed = once(child, "close");
    children.push({ child, closed });
    const messages = [];
    child.on("message", message => messages.push(message));
    return {
      send: action => child.send(action),
      async waitFor(...phases) {
        for (;;) {
          const message = messages.find(item => phases.includes(item.phase) || item.phase === "error");
          if (message) {
            assert.notEqual(message.phase, "error", message.message);
            return message;
          }
          await once(child, "message", { signal: t.signal });
        }
      },
      closed,
    };
  }
  const current = path.join(root, "agent-hub.log"), backup = path.join(root, "agent-hub.1.log");
  await writeFile(current, "seed\n");
  const retiring = start("retiring");
  await retiring.waitFor("ready");
  retiring.send("handoff");
  await retiring.waitFor("released");
  const replacement = start("replacement");
  await replacement.waitFor("ready");
  return { root, current, backup, retiring, replacement };
}

test("the retiring Hub and its ready replacement rotate the shared file in append order", handoffTest, async t => {
  const { current, backup, retiring, replacement } = await startLogHandoff(t);
  retiring.send("write");
  await retiring.waitFor("append-start");
  replacement.send("write");
  assert.equal((await replacement.waitFor("shared-writer-busy", "append-start")).phase, "shared-writer-busy");
  retiring.send("resume-append");
  await Promise.all([retiring.waitFor("written"), replacement.waitFor("written")]);
  retiring.send("finish");
  replacement.send("finish");
  assert.deepEqual(await retiring.closed, [0, null]);
  assert.deepEqual(await replacement.closed, [0, null]);
  assert.equal(await readFile(backup, "utf8"), "seed\nolder\n");
  assert.equal(await readFile(current, "utf8"), "newer\n");
});

test("the replacement's first progress restore sees a cross-process rotation through append", handoffTest, async t => {
  const { current, backup, retiring, replacement } = await startLogHandoff(t);
  retiring.send("write-progress");
  await retiring.waitFor("append-start");
  assert.equal(await readFile(backup, "utf8"), "seed\n");
  await assert.rejects(readFile(current, "utf8"), { code: "ENOENT" });
  replacement.send("restore-progress");
  assert.equal((await replacement.waitFor("shared-writer-busy", "restored")).phase, "shared-writer-busy");
  retiring.send("resume-append");
  const { progress } = await replacement.waitFor("restored");
  assert.equal(progress.stage, "workflow");
  assert.equal(progress.phase, "running");
  assert.equal(progress.live, false);
  replacement.send("finish");
  retiring.send("finish");
  assert.deepEqual(await replacement.closed, [0, null]);
  assert.deepEqual(await retiring.closed, [0, null]);
});

for (const action of ["fatal", "fatal-during-shutdown"]) {
  test(`replacement exits and releases its instance lock with a held journal: ${action}`, handoffTest, async t => {
    const { root, current, retiring, replacement } = await startLogHandoff(t);
    retiring.send("write-progress");
    await retiring.waitFor("append-start");
    assert.equal(await instanceLockIsHeld(root), true);
    replacement.send(action);
    await replacement.waitFor("shared-writer-busy");
    assert.deepEqual(await replacement.closed, [1, null]);
    assert.equal(await instanceLockIsHeld(root), false);
    await assert.rejects(readFile(current, "utf8"), { code: "ENOENT" });
    retiring.send("resume-append");
    await retiring.waitFor("written");
    retiring.send("finish");
    assert.deepEqual(await retiring.closed, [0, null]);
  });
}

test("a ready runtime retains ownership and finishes accepted work after quiesce and log drain time out",
  handoffTest, async t => {
    const { root, current, retiring, replacement } = await startLogHandoff(t);
    retiring.send("write-progress");
    await retiring.waitFor("append-start");
    replacement.send("ready-fatal");
    const { errorName } = await replacement.waitFor("quiesce-failed");
    assert.equal(errorName, "LifecycleOperationTimeoutError");
    await replacement.waitFor("shared-writer-busy");
    const phase = await Promise.race([
      replacement.waitFor("ready-fatal-returned", "unexpected-release").then(message => message.phase),
      replacement.closed.then(([code]) => `exited with ${code}`),
    ]);
    assert.equal(phase, "ready-fatal-returned");
    assert.equal(await instanceLockIsHeld(root), true);
    await assert.rejects(readFile(current, "utf8"), { code: "ENOENT" });
    replacement.send("finish-work");
    await replacement.waitFor("work-finished");
    assert.equal(await instanceLockIsHeld(root), true);
    retiring.send("resume-append");
    await retiring.waitFor("written");
    retiring.send("finish");
    replacement.send("finish");
    assert.deepEqual(await retiring.closed, [0, null]);
    assert.deepEqual(await replacement.closed, [1, null]);
    assert.match(await readFile(current, "utf8"), /ready diagnostic/u);
  });
