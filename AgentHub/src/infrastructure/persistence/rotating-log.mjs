import { appendFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { format } from "node:util";

import { redactSecrets } from "../diagnostics/secret-redaction.mjs";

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

export function appendRotatingLog(filePath, text, {
  maxBytes,
  maxFiles,
  onSettled,
} = {}) {
  const absolute = path.resolve(filePath);
  const key = logKey(absolute);
  const render = typeof text === "function" ? text : null;
  const redacted = render ? null : redactSecrets(text);
  const queuedAt = performance.now();
  const write = (pending.get(key) ?? Promise.resolve()).then(async () => {
    const started = performance.now();
    let ioStarted;
    let outcome = "error";
    try {
      // A timing footer can read the cost of earlier writes to this file.
      const value = render ? redactSecrets(render()) : redacted;
      const valueBytes = Buffer.byteLength(value, "utf8");
      ioStarted = performance.now();
      const currentBytes = (await absentIsFine(stat(absolute)))?.size ?? 0;
      if (currentBytes > 0 && currentBytes + valueBytes > maxBytes) {
        await rotateLogFile(absolute, maxFiles);
      }
      await appendFile(absolute, value, "utf8");
      outcome = "ok";
    } finally {
      try {
        onSettled?.({ queueMs: started - queuedAt, ioMs: ioStarted == null ? 0 : performance.now() - ioStarted, outcome });
      } catch { /* Diagnostics never affect the next append. */ }
    }
  });
  const tail = write.then(settled, settled);
  pending.set(key, tail);
  function settled() {
    if (pending.get(key) === tail) pending.delete(key);
  }
  return write;
}

export async function drainRotatingLogs(filePath) {
  if (filePath) {
    const key = logKey(filePath);
    while (pending.has(key)) await pending.get(key);
  } else {
    while (pending.size) await Promise.all(pending.values());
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
