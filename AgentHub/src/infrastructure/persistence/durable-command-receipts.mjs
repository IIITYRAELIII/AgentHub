import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { withInterprocessLocks } from "../process/interprocess-lock.mjs";
import { writeTextAtomic } from "./state-store.mjs";

export { commandFingerprint } from "../../domain/command-fingerprint.mjs";

export class DurableCommandRetryableError extends Error {
  constructor(message) {
    super(message);
    this.name = "DurableCommandRetryableError";
    this.code = "DURABLE_COMMAND_RETRYABLE";
  }
}

function serializedResult(value) {
  return JSON.parse(JSON.stringify(value ?? null));
}

function defaultProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const pendingPhases = new Set(["prepared", "effect-started"]);

export function canRetireInterruptedReceipt(record, policy, now, isProcessAlive) {
  const { pid, token } = record.effectOwner ?? {};
  // A stale timer alone cannot prove the process stopped its external effect.
  return record.phase === "effect-started" && Number.isSafeInteger(pid) && pid > 0
    && typeof token === "string" && token.length > 0
    && policy.canRetireInterrupted?.(record.id, now) && !isProcessAlive(pid);
}

export class DurableCommandReceipts {
  #file;
  #maxItems;
  #maxPending;
  #retainedAction;
  #records = new Map();
  #loaded = false;
  #inFlight = new Map();
  #isProcessAlive;
  #effectWaitMs;
  #effectWaitTimeoutMs;
  #effectStaleMs;
  #effectMaxAgeMs;
  #projectResult;
  #onTrace;
  #migrationPending = false;

  constructor({
    file,
    maxItems = 2_000,
    maxPending = 500,
    retainedAction = null,
    isProcessAlive = defaultProcessAlive,
    effectWaitMs = 25,
    effectWaitTimeoutMs = 30_000,
    effectStaleMs = 60_000,
    effectMaxAgeMs = 5 * 60_000,
    projectResult = null,
    onTrace = null,
  }) {
    this.#file = path.resolve(file);
    this.#maxItems = Math.max(100, Math.trunc(maxItems) || 2_000);
    this.#maxPending = Math.max(10, Math.trunc(maxPending) || 500);
    this.#retainedAction = retainedAction;
    this.#isProcessAlive = isProcessAlive;
    this.#effectWaitMs = Math.max(1, Math.trunc(effectWaitMs) || 25);
    this.#effectWaitTimeoutMs = Math.max(this.#effectWaitMs, Math.trunc(effectWaitTimeoutMs) || 30_000);
    this.#effectStaleMs = Math.max(0, Number.isFinite(Number(effectStaleMs))
      ? Math.trunc(effectStaleMs)
      : 60_000);
    this.#effectMaxAgeMs = Math.max(this.#effectWaitTimeoutMs, Number.isFinite(Number(effectMaxAgeMs))
      ? Math.trunc(effectMaxAgeMs)
      : 5 * 60_000);
    this.#projectResult = typeof projectResult === "function" ? projectResult : null;
    this.#onTrace = typeof onTrace === "function" ? onTrace : null;
  }

  async #readJournal() {
    try {
      const value = JSON.parse(await readFile(this.#file, "utf8"));
      if (value?.version !== 1 || !Array.isArray(value.records)) {
        throw new Error("invalid durable command receipt journal");
      }
      for (const record of value.records) {
        if (!record || typeof record.id !== "string" || typeof record.fingerprint !== "string") {
          throw new Error("invalid durable command receipt record");
        }
      }
      return value.records;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      return [];
    }
  }

  // A read-only view of the last atomically published journal, for routing
  // request IDs which must remain under a previous transport's receipt owner.
  async ids() {
    return (await this.#readJournal()).map(({ id }) => id);
  }

  async readTerminal({ id, fingerprint }) {
    const record = (await this.#readJournal()).find((value) => value.id === id);
    if (!record) return null;
    if (record.fingerprint !== fingerprint) throw new Error("durable command receipt fingerprint conflict");
    if (record.phase === "failed") throw new Error(record.error || "command failed");
    if (!["completed", "reconciled"].includes(record.phase)) return null;
    if (!Object.hasOwn(record, "result")) throw new Error("durable command result is absent from the journal");
    return { result: record.result };
  }

  async retainFrom(source, { id, fingerprint }) {
    const original = (await source.#readJournal()).find((record) => record.id === id);
    if (!original) throw new DurableCommandRetryableError("original command receipt is temporarily unavailable");
    if (original.fingerprint !== fingerprint) throw new Error("durable command receipt fingerprint conflict");
    await this.#withLock(async () => {
      const existing = this.#records.get(id);
      if (existing && existing.fingerprint !== fingerprint) {
        throw new Error("durable command receipt fingerprint conflict");
      }
      // A prepared receipt has not started an effect. Retain any more advanced
      // source state before the compatibility reader can execute this ID.
      if (existing && (existing.phase !== "prepared" || original.phase === "prepared")) return;
      this.#records.set(id, { ...original });
      await this.#persist();
    });
  }

  async retainForRollback(source) {
    const originals = await source.#readJournal();
    const ids = new Set();
    for (const record of originals) {
      if (!record.id || record.id.trim() !== record.id || ids.has(record.id)
          || !/^[0-9a-f]{64}$/u.test(record.fingerprint)
          || !["prepared", "effect-started", "completed", "reconciled", "failed"].includes(record.phase)
          || (["completed", "reconciled"].includes(record.phase) && !Object.hasOwn(record, "result"))
          || (record.phase === "failed" && typeof record.error !== "string")
          || (record.phase === "effect-started"
            && (!Number.isSafeInteger(record.effectOwner?.pid) || record.effectOwner.pid <= 0
              || typeof record.effectOwner.token !== "string" || !record.effectOwner.token))) {
        throw new Error("Runtime command rollback receipt identity is invalid");
      }
      ids.add(record.id);
    }
    if (!originals.length) return 0;
    return this.#withLock(async () => {
      if ((await this.#readJournal()).length !== this.#records.size) {
        throw new Error("Previous runtime command rollback journal has duplicate identities");
      }
      for (const original of originals) {
        const existing = this.#records.get(original.id);
        if (existing && !isDeepStrictEqual(existing, original)) {
          throw new Error("Runtime command rollback receipts disagree");
        }
      }
      const missing = originals.filter(({ id }) => !this.#records.has(id));
      for (const record of missing) this.#records.set(record.id, record);
      if (missing.length) await this.#persist();
      return originals.length;
    });
  }

  async #load({ fresh = false } = {}) {
    if (this.#loaded && !fresh) return;
    const records = new Map();
    for (let record of await this.#readJournal()) {
      if (this.#projectResult && ["completed", "reconciled"].includes(record.phase)) {
        const result = this.#projectResult(record.result, record);
        if (result !== record.result) {
          record = { ...record, result };
          this.#migrationPending = true;
        }
      }
      records.set(record.id, record);
    }
    this.#records = records;
    this.#loaded = true;
  }

  async #persist() {
    const ordered = [...this.#records.values()]
      .sort((left, right) => Number(left.updatedAtMs) - Number(right.updatedAtMs));
    // Never evict a prepared/effect-started receipt: dropping it could turn a
    // replay into a second external side effect. Terminal results are bounded.
    const pending = ordered.filter((record) => pendingPhases.has(record.phase));
    const terminal = ordered.filter((record) => !pendingPhases.has(record.phase));
    // A pending receipt may resolve after the terminal capacity has filled.
    // Retain it rather than dropping a completed external effect; admission of
    // new effects is still bounded in #execute.
    if (pending.filter(({ action }) => !this.#isRetained(action)).length > this.#maxPending) {
      throw new Error("durable command receipt journal exceeds its bounded capacity");
    }
    const records = [...pending, ...terminal];
    this.#records = new Map(records.map((record) => [record.id, record]));
    await mkdir(path.dirname(this.#file), { recursive: true });
    await writeTextAtomic(this.#file, `${JSON.stringify({ version: 1, records }, null, 2)}\n`);
    this.#migrationPending = false;
  }

  #withLock(operation, traceContext = null) {
    return withInterprocessLocks([this.#file], async () => {
      await this.#load({ fresh: true });
      try {
        return await operation();
      } finally {
        if (this.#migrationPending) await this.#persist();
      }
    }, {
      onAcquired: ({ waitMs, lockCount }) => {
        try {
          this.#onTrace?.({ ...traceContext, waitMs, lockCount });
        } catch {
          // Receipt timing cannot affect command durability.
        }
      },
    });
  }

  #effectOwnerIsLive(record) {
    const owner = record?.effectOwner;
    const startedAtMs = Number(record?.effectStartedAtMs ?? record?.updatedAtMs ?? 0);
    if (Date.now() - startedAtMs >= this.#effectMaxAgeMs) return false;
    if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) return this.#isProcessAlive(owner.pid);
    return Date.now() - startedAtMs < this.#effectStaleMs;
  }

  async #settle(commandId, fingerprint, { result, phase = "completed", error = null, effectToken = null }, traceContext) {
    return this.#withLock(async () => {
      const record = this.#records.get(commandId);
      if (!record || record.fingerprint !== fingerprint) {
        throw new Error("durable command receipt changed while the effect was running");
      }
      if (record.phase === "completed" || record.phase === "reconciled") return record.result;
      if (record.phase === "failed") throw new Error(record.error || "command failed");
      if (effectToken && record.effectOwner?.token !== effectToken) {
        throw new Error("durable command effect ownership changed while it was running");
      }
      if (record.phase !== "effect-started") {
        throw new Error("durable command receipt is not awaiting an effect");
      }
      record.phase = error ? "failed" : phase;
      if (error) {
        record.error = String(error?.message ?? error ?? "command failed").slice(0, 4_096);
        delete record.result;
      } else {
        record.result = this.#projectResult
          ? this.#projectResult(result, record)
          : serializedResult(result);
        delete record.error;
      }
      record.updatedAtMs = Date.now();
      delete record.effectOwner;
      delete record.effectStartedAtMs;
      await this.#persist();
      if (error) throw new Error(record.error);
      return record.result;
    }, traceContext);
  }

  async execute({ id, fingerprint, action, effect, reconcile = null, traceContext = null }) {
    const commandId = String(id ?? "").trim();
    const requestFingerprint = String(fingerprint ?? "").trim();
    if (!commandId || !requestFingerprint || typeof effect !== "function") {
      throw new Error("durable command receipt requires id, fingerprint and effect");
    }
    const inFlight = this.#inFlight.get(commandId);
    if (inFlight) {
      if (inFlight.fingerprint !== requestFingerprint) {
        throw new Error("durable command receipt fingerprint conflict");
      }
      return inFlight.operation;
    }
    const operation = this.#execute(
      { commandId, requestFingerprint, action, effect, reconcile },
      Date.now() + this.#effectWaitTimeoutMs,
      { ...traceContext, commandId, retryCount: 0 },
    );
    this.#inFlight.set(commandId, { fingerprint: requestFingerprint, operation });
    try {
      return await operation;
    } finally {
      if (this.#inFlight.get(commandId)?.operation === operation) this.#inFlight.delete(commandId);
    }
  }

  async forget(id) {
    return this.#withLock(async () => {
      const key = String(id ?? "").trim();
      if (this.#isRetained(this.#records.get(key)?.action) || !this.#records.delete(key)) return false;
      await this.#persist();
      return true;
    });
  }

  async forgetPrefix(prefix) {
    const value = String(prefix ?? "").trim();
    if (!value) return 0;
    return this.#withLock(async () => {
      let removed = 0;
      for (const [id, record] of this.#records) {
        if (!id.startsWith(value) || this.#isRetained(record.action)) continue;
        this.#records.delete(id);
        removed += 1;
      }
      if (removed) await this.#persist();
      return removed;
    });
  }

  #isRetained(action) {
    return this.#retainedAction !== null && action === this.#retainedAction.action;
  }

  #requireCapacity(retained, now) {
    if (retained) {
      const policy = this.#retainedAction;
      let count = 0;
      for (const [id, item] of this.#records) {
        if (!this.#isRetained(item.action)) continue;
        if (item.updatedAtMs < now - policy.retentionMs && (!pendingPhases.has(item.phase)
          || canRetireInterruptedReceipt(item, policy, now, this.#isProcessAlive))) {
          this.#records.delete(id);
        } else {
          count += 1;
        }
      }
      if (count >= policy.maxItems) throw new Error("durable retained receipt capacity is exhausted");
      return;
    }
    const ordinary = [...this.#records.values()].filter((item) => !this.#isRetained(item.action));
    const pendingCount = ordinary.filter((item) => pendingPhases.has(item.phase)).length;
    if (pendingCount >= this.#maxPending) {
      throw new Error("durable command receipt capacity is exhausted by unresolved effects");
    }
    if (ordinary.length - pendingCount >= this.#maxItems) {
      throw new Error("durable command receipt capacity is exhausted by unacknowledged results");
    }
  }

  async #execute({ commandId, requestFingerprint, action, effect, reconcile }, deadline, traceContext) {
    const decision = await this.#withLock(async () => {
      const now = Date.now();
      const retained = this.#isRetained(action);
      const expiredResult = retained ? this.#retainedAction.expiredResult(commandId, now) : null;
      if (expiredResult) return { kind: "result", result: expiredResult };
      let record = this.#records.get(commandId);
      if (record && record.fingerprint !== requestFingerprint) {
        throw new Error("durable command receipt fingerprint conflict");
      }
      if (record?.phase === "completed" || record?.phase === "reconciled") {
        return { kind: "result", result: record.result };
      }
      if (record?.phase === "failed") throw new Error(record.error || "command failed");
      if (record?.phase === "effect-started") {
        return this.#effectOwnerIsLive(record)
          ? { kind: "wait" }
          : { kind: "reconcile", record: { ...record } };
      }
      if (!record) {
        this.#requireCapacity(retained, now);
        record = {
          id: commandId,
          fingerprint: requestFingerprint,
          action: String(action ?? ""),
          phase: "prepared",
          createdAtMs: now,
          updatedAtMs: now,
        };
        this.#records.set(commandId, record);
      }
      record.phase = "effect-started";
      record.updatedAtMs = now;
      record.effectStartedAtMs = record.updatedAtMs;
      record.effectOwner = { token: randomUUID(), pid: process.pid };
      await this.#persist();
      return { kind: "effect", effectToken: record.effectOwner.token };
    }, traceContext);
    if (decision.kind === "result") return decision.result;
    if (decision.kind === "wait") {
      if (Date.now() >= deadline) {
        throw new DurableCommandRetryableError("command effect is still active in another process");
      }
      await delay(Math.min(this.#effectWaitMs, Math.max(1, deadline - Date.now())));
      return this.#execute(
        { commandId, requestFingerprint, action, effect, reconcile },
        deadline,
        { ...traceContext, retryCount: Number(traceContext?.retryCount ?? 0) + 1 },
      );
    }
    if (decision.kind === "reconcile") {
      if (typeof reconcile !== "function") {
        return this.#settle(commandId, requestFingerprint, {
          error: "command outcome is unknown after an interrupted effect",
        }, traceContext);
      }
      try {
        const reconciliation = await reconcile(decision.record);
        if (!reconciliation?.resolved) {
          if (reconciliation?.terminal === true) {
            return this.#settle(commandId, requestFingerprint, {
              error: reconciliation.error || "command outcome is unknown after an interrupted effect",
            }, traceContext);
          }
          throw new DurableCommandRetryableError(
            reconciliation?.error || "command reconciliation is not complete",
          );
        }
        return this.#settle(commandId, requestFingerprint, {
          result: reconciliation.result,
          phase: "reconciled",
        }, traceContext);
      } catch (error) {
        if (error instanceof DurableCommandRetryableError) throw error;
        return this.#settle(commandId, requestFingerprint, { error }, traceContext);
      }
    }
    let result;
    try {
      result = await effect();
    } catch (error) {
      return this.#settle(commandId, requestFingerprint, { error, effectToken: decision.effectToken }, traceContext);
    }
    return this.#settle(commandId, requestFingerprint, { result, effectToken: decision.effectToken }, traceContext);
  }
}
