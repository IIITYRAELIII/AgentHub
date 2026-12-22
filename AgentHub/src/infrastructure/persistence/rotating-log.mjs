import { appendFile, realpath, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { format } from "node:util";

import { redactSecrets } from "../diagnostics/secret-redaction.mjs";
import { withLocalProcessChannel } from "../process/instance-lock.mjs";
import { withInterprocessLocks } from "../process/interprocess-lock.mjs";
import { taskOperationExecutionStorage } from "../../ports/task-operation-execution-context.mjs";
import { withoutTaskOperationTiming } from "../process/task-operation-timing.mjs";

const pending = new Map();

function logKey(filePath) {
  const absolute = path.resolve(filePath);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function backupPath(filePath, index) {
  const extension = path.extname(filePath);
  return `${filePath.slice(0, -extension.length)}.${index}${extension}`;
}

async function absentIsFine(operation) {
  try { return await operation; }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

async function rotateLogFile(filePath, maxFiles) {
  await absentIsFine(unlink(backupPath(filePath, maxFiles)));
  for (let index = maxFiles - 1; index >= 1; index -= 1) {
    await absentIsFine(rename(backupPath(filePath, index), backupPath(filePath, index + 1)));
  }
  await rename(filePath, backupPath(filePath, 1));
}

function observeWrite(write, result) {
  try { write.onSettled?.(result); } catch { /* Diagnostics never affect the next append. */ }
}

export async function withRotatingLogAccess(filePath, operation) {
  const directory = await realpath(path.dirname(filePath));
  const key = logKey(path.join(directory, path.basename(filePath)));
  if (process.platform === "win32" || process.platform === "linux") {
    return withLocalProcessChannel(`rotating-log:${key}`, operation);
  }
  return withInterprocessLocks([key], ({ signal }) => operation(signal), {
    onReleaseError: failures => {
      for (const { error } of failures) process.stderr.write(`Cannot release rotating log lock: ${error.message}\n`);
    },
  });
}

async function writeLine(filePath, write) {
  const started = performance.now();
  let ioStarted;
  let result = { ok: true };
  try {
    // A timing footer can read the cost of earlier writes to this file.
    const value = write.render ? redactSecrets(write.render()) : write.redacted;
    const valueBytes = Buffer.byteLength(value, "utf8");
    ioStarted = performance.now();
    const currentBytes = (await absentIsFine(stat(filePath)))?.size ?? 0;
    if (currentBytes > 0 && currentBytes + valueBytes > write.maxBytes) {
      await rotateLogFile(filePath, write.maxFiles);
    }
    await appendFile(filePath, value, "utf8");
  } catch (error) { result = { ok: false, error }; }
  observeWrite(write, {
    queueMs: started - write.queuedAt,
    ioMs: ioStarted == null ? 0 : performance.now() - ioStarted,
    outcome: result.ok ? "ok" : "error",
  });
  return result;
}

async function writePending(key, filePath, owner) {
  try {
    while (owner.queue.length) {
      const writes = owner.queue.splice(0);
      const results = [];
      let lockError;
      try {
        // The log directory belongs to the runtime. The lease arbitrates
        // writers sharing the path, including a retiring Hub and its replacement.
        await withRotatingLogAccess(filePath, async signal => {
          for (const write of writes) {
            signal?.throwIfAborted();
            results.push(await writeLine(filePath, write));
          }
        });
      } catch (error) { lockError = error; }
      for (const [index, write] of writes.entries()) {
        const result = results[index];
        if (!result) observeWrite(write, { queueMs: performance.now() - write.queuedAt, ioMs: 0, outcome: "error" });
        if (result?.ok) write.resolve();
        else write.reject(result?.error ?? lockError);
      }
    }
  } finally {
    pending.delete(key);
  }
}

export function appendRotatingLog(filePath, text, { maxBytes, maxFiles, onSettled } = {}) {
  const absolute = path.resolve(filePath);
  const key = logKey(absolute);
  const render = typeof text === "function" ? text : null;
  const redacted = render ? null : redactSecrets(text);
  let owner = pending.get(key);
  if (!owner) {
    owner = { queue: [] };
    pending.set(key, owner);
    // A log write is not a Task effect. Its lease must neither generate more
    // Task timing rows nor inherit cancellation from the producer that logged.
    owner.done = withoutTaskOperationTiming(() => taskOperationExecutionStorage.exit(() =>
      Promise.resolve().then(() => writePending(key, absolute, owner))));
  }
  return new Promise((resolve, reject) => owner.queue.push({
    render, redacted, maxBytes, maxFiles, onSettled, resolve, reject, queuedAt: performance.now(),
  }));
}

export async function drainRotatingLogs(filePath) {
  if (filePath) {
    const key = logKey(filePath);
    while (pending.has(key)) await pending.get(key).done;
  } else {
    while (pending.size) await Promise.all([...pending.values()].map(owner => owner.done));
  }
}

export function installRotatingConsole({
  stdoutFile,
  stderrFile,
  maxBytes,
  maxFiles,
  mirror = true,
}) {
  const original = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };
  const write = (filePath, originalMethod, args) => {
    const line = `${new Date().toISOString()} ${format(...args)}\n`;
    void appendRotatingLog(filePath, line, { maxBytes, maxFiles }).catch(error => {
      original.error(`Cannot write rotating log ${filePath}:`, error.message);
    });
    if (mirror) originalMethod(...args);
  };
  console.log = (...args) => write(stdoutFile, original.log, args);
  console.info = (...args) => write(stdoutFile, original.info, args);
  console.warn = (...args) => write(stderrFile, original.warn, args);
  console.error = (...args) => write(stderrFile, original.error, args);
  return () => {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
    console.error = original.error;
  };
}
