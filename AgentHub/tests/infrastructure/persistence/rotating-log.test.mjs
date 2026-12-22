import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendRotatingLog, installRotatingConsole } from "../../../src/infrastructure/persistence/rotating-log.mjs";
import { createTaskOperationTimingLogRecorder, flushRuntimeLogs } from "../../../src/infrastructure/persistence/task-operation-timing-log.mjs";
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
