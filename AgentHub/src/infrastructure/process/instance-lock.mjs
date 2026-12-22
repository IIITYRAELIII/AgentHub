import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { connect, createServer } from "node:net";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { processIsAlive } from "./process-liveness.mjs";

function pipeName(dataDir) {
  const id = createHash("sha256").update(path.resolve(dataDir).toLowerCase()).digest("hex").slice(0, 24);
  return instanceEndpointForId(id);
}

function instanceEndpointForId(id) {
  if (process.platform === "win32") return `\\\\.\\pipe\\agent-hub-${id}`;
  if (process.platform === "linux") return `\0agent-hub-${id}`;
  return path.join(os.tmpdir(), `agent-hub-${id}.sock`);
}

function isFilesystemSocket(endpoint) {
  return !endpoint.startsWith("\0") && !endpoint.startsWith("\\\\.\\pipe\\");
}

function socketHasOwner(endpoint, signal) {
  return new Promise((resolve, reject) => {
    const socket = connect({ path: endpoint, signal });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error) => {
      socket.destroy();
      if (["ECONNREFUSED", "ENOENT"].includes(error?.code)) resolve(false);
      else reject(error);
    });
  });
}

export function instanceLockEndpoint(dataDir) {
  try { return pipeName(realpathSync.native(dataDir)); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return pipeName(dataDir);
  }
}

// Connecting to the OS-owned channel does not require the Hub event loop
// to handle a request or send its identity.
export function instanceLockIsHeld(dataDir, signal) {
  return socketHasOwner(instanceLockEndpoint(dataDir), signal);
}

function readInstanceToken(endpoint, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint);
    let token = "";
    let settled = false;
    const timeout = setTimeout(() => {
      finish(reject, new Error("Timed out reading Agent Hub instance identity"));
    }, timeoutMs);
    const finish = (operation, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      operation(value);
    };
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      token += chunk;
      if (token.length > 128) finish(reject, new Error("Invalid Agent Hub instance identity"));
    });
    socket.once("end", () => finish(resolve, token.trim() || null));
    socket.once("error", (error) => {
      if (["ECONNREFUSED", "ENOENT"].includes(error?.code)) finish(resolve, null);
      else finish(reject, error);
    });
  });
}

function advertisedEndpoint(lock, canonical) {
  const endpoint = lock?.endpoint;
  if (typeof endpoint !== "string" || endpoint === canonical) return null;
  // Earlier Hub versions hashed the launch path. Only their instance-channel
  // namespace is allowed when following an address from disk.
  const match = /agent-hub-([a-f0-9]{24})(?:\.sock)?$/u.exec(endpoint);
  return match && endpoint === instanceEndpointForId(match[1]) ? endpoint : null;
}

export async function readInstanceLockOwner(dataDir, { timeoutMs = 2_000 } = {}) {
  const started = performance.now();
  const canonical = instanceLockEndpoint(dataDir);
  const direct = await readInstanceToken(canonical, timeoutMs);
  if (direct) return direct;
  const lock = parseLock(await readLockFile(path.join(dataDir, "bot.lock")));
  const previous = advertisedEndpoint(lock, canonical);
  if (!previous) return null;
  const token = await readInstanceToken(previous, Math.max(1, timeoutMs - (performance.now() - started)));
  if (token && token !== lock.instanceToken) throw new Error("Agent Hub instance identity changed");
  return token;
}

function occupiedInstance() {
  return Object.assign(new Error("Telegram bot is already running for this data directory"), { code: "HUB_INSTANCE_OCCUPIED" });
}

function readLockFile(file) {
  return readFile(file, "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
}

function listen(server, endpoint) {
  return new Promise((resolve, reject) => {
    const failed = (error) => {
      server.off("listening", ready);
      reject(error);
    };
    const ready = () => {
      server.off("error", failed);
      resolve();
    };
    server.once("error", failed);
    server.once("listening", ready);
    server.listen(endpoint);
  });
}

function close(server) {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

// A named pipe or abstract socket has no filesystem entry to recover after
// process death. Filesystem socket platforms need a different lease owner.
export async function withLocalProcessChannel(key, operation) {
  const id = createHash("sha256").update(key).digest("hex").slice(0, 24);
  const endpoint = instanceEndpointForId(id);
  if (isFilesystemSocket(endpoint)) throw new Error("Local process channel requires a kernel-owned endpoint");
  const server = createServer(socket => socket.destroy());
  for (;;) {
    try { await listen(server, endpoint); break; }
    catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      await delay(25);
    }
  }
  try { return await operation(); }
  finally { await close(server); }
}

function parseLock(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    if (Number.isSafeInteger(value)) return { pid: value, legacy: true };
    if (Number.isSafeInteger(value?.pid) && typeof value?.instanceToken === "string") return value;
  } catch {
    const pid = Number.parseInt(text, 10);
    if (Number.isSafeInteger(pid)) return { pid, legacy: true };
  }
  return null;
}

export class SingleInstanceGuard {
  #dataDir;
  #lockFile;
  #isAlive;
  #releaseId;
  #restartOperationId;
  #runtimeWriterProtocol;
  #server = null;
  #endpoint = null;
  #handle = null;
  #token = randomUUID();
  #startedAt = new Date().toISOString();

  constructor({
    dataDir,
    lockFile = path.join(dataDir, "bot.lock"),
    isAlive = processIsAlive,
    releaseId = process.env.AGENT_HUB_RELEASE_ID,
    restartOperationId = process.env.AGENT_HUB_RESTART_OPERATION_ID,
    runtimeWriterProtocol = null,
  }) {
    this.#dataDir = dataDir;
    this.#lockFile = lockFile;
    this.#isAlive = isAlive;
    this.#releaseId = String(releaseId ?? "").trim() || null;
    this.#restartOperationId = String(restartOperationId ?? "").trim() || null;
    this.#runtimeWriterProtocol = runtimeWriterProtocol;
  }

  get instanceToken() {
    return this.#token;
  }

  async acquire({ writeRecord = true } = {}) {
    await mkdir(this.#dataDir, { recursive: true });
    const endpoint = instanceLockEndpoint(this.#dataDir);
    const server = createServer((socket) => {
      // The identity reply is best-effort for this one client. A probe that
      // disconnects early must not turn its socket write error into an owner
      // process failure or release the single-instance channel.
      socket.on("error", () => socket.destroy());
      socket.end(writeRecord ? this.#token : undefined);
    });
    try {
      await listen(server, endpoint);
    } catch (error) {
      if (error?.code === "EADDRINUSE") {
        if (!isFilesystemSocket(endpoint) || await socketHasOwner(endpoint)) {
          server.close();
          throw occupiedInstance();
        }
        await unlink(endpoint).catch((unlinkError) => {
          if (unlinkError?.code !== "ENOENT") throw unlinkError;
        });
        await listen(server, endpoint);
      } else {
        server.close();
        throw error;
      }
    }
    this.#server = server;
    this.#endpoint = endpoint;

    try {
      const existing = parseLock(await readLockFile(this.#lockFile));
      // Старый бот не держит системный канал. Его числовой lock нельзя отбирать,
      // пока PID жив: это обеспечивает безопасное обновление со старой версии.
      if (existing?.legacy && this.#isAlive(existing.pid)) {
        throw new Error(`Telegram bot is already running (PID ${existing.pid})`);
      }
      const previous = advertisedEndpoint(existing, endpoint);
      if (previous && await socketHasOwner(previous)) {
        throw occupiedInstance();
      }
      if (!writeRecord) return this;
      // Для нового формата свободный системный канал является источником истины:
      // даже переиспользованный системой PID не превращает аварийный lock в вечный.
      await unlink(this.#lockFile).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      });
      this.#handle = await open(this.#lockFile, "wx");
      await this.#writeLock(false);
      return this;
    } catch (error) {
      await close(this.#server);
      this.#server = null;
      await this.#removeEndpoint();
      throw error;
    }
  }

  async #writeLock(ready) {
    if (!this.#handle) throw new Error("Telegram bot instance lock is not acquired");
    const value = `${JSON.stringify({
        pid: process.pid,
        instanceToken: this.#token,
        startedAt: this.#startedAt,
        endpoint: this.#endpoint,
        releaseId: this.#releaseId,
        restartOperationId: this.#restartOperationId,
        localStartOperationId: process.env.AGENT_HUB_LOCAL_START_OPERATION_ID ?? null,
        ...(this.#runtimeWriterProtocol === 1 ? { runtimeWriterProtocol: 1 } : {}),
        ready,
      })}\n`;
    await this.#handle.truncate(0);
    await this.#handle.write(value, 0, "utf8");
    await this.#handle.sync();
  }

  async markReady() {
    await this.#writeLock(true);
    return this;
  }

  async markNotReady() {
    await this.#writeLock(false);
    return this;
  }

  async release() {
    await this.#handle?.close().catch(() => {});
    this.#handle = null;
    const current = parseLock(await readFile(this.#lockFile, "utf8").catch(() => ""));
    if (current?.instanceToken === this.#token) await unlink(this.#lockFile).catch(() => {});
    await close(this.#server);
    this.#server = null;
    await this.#removeEndpoint();
  }

  async #removeEndpoint() {
    const endpoint = this.#endpoint;
    this.#endpoint = null;
    if (endpoint && isFilesystemSocket(endpoint)) await unlink(endpoint).catch(() => {});
  }
}
