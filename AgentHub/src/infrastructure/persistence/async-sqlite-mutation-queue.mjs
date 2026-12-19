import { performance } from "node:perf_hooks";
import { setImmediate as yieldToIo } from "node:timers/promises";

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
// Make room for a chat's replay and repair, then give the bypassed write its turn.
const MAX_BYPASSES = 2;

export function sqliteContention(error) {
  const primaryCode = Number(error?.errcode) & 0xff;
  return primaryCode === 5 || primaryCode === 6
    || /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/u.test(String(error?.code ?? ""))
    || /database is (?:locked|busy)|database table is locked|SQLITE_BUSY/iu.test(String(error?.message ?? ""));
}

export class AsyncSqliteMutationQueue {
  #waiting = new Set();
  #pending = new Set();
  #draining = false;
  #canOvertake;
  #diagnostics = {
    queued: 0, retries: 0, exhausted: 0, lastWaitMs: 0, lastAt: null,
    completed: 0, failed: 0, maxDepth: 0,
    lastQueueWaitMs: 0, maxQueueWaitMs: 0, lastExecutionMs: 0, lastTotalMs: 0,
  };

  constructor({ canOvertake = null } = {}) {
    this.#canOvertake = canOvertake;
  }

  #next() {
    const first = this.#waiting.values().next().value;
    if (!this.#canOvertake || first.scheduling?.priority !== "background") return first;
    const bypassed = [];
    for (const entry of this.#waiting) {
      if (entry.scheduling?.priority === "interactive") {
        try {
          if (this.#canOvertake(entry.scheduling, bypassed.map(({ scheduling }) => scheduling))) {
            entry.overtook = bypassed.length;
            for (const previous of bypassed) previous.timesOvertaken++;
            return entry;
          }
        } catch { /* If independence cannot be established, retain admission order. */ }
        break;
      }
      if (entry.scheduling?.priority !== "background" || entry.timesOvertaken >= MAX_BYPASSES) break;
      bypassed.push(entry);
    }
    return first;
  }

  #start() {
    if (this.#draining) return;
    this.#draining = true;
    queueMicrotask(async () => {
      while (this.#waiting.size) {
        const entry = this.#next();
        this.#waiting.delete(entry);
        await entry.execute().then(entry.resolve, entry.reject);
      }
      this.#draining = false;
    });
  }

  async run(operation, { timeoutMs = 2_000, requestId = null, retryContention = true,
    contentionStartsAtFirstFailure = false, yieldBeforeExecute = false, onTiming = null,
    recordMutationTiming = null, scheduling = null } = {}) {
    if (typeof operation !== "function") throw new TypeError("SQLite mutation operation is required");
    const { promise, resolve, reject } = Promise.withResolvers();
    const entry = { enqueuedAt: performance.now(), queueWaitMs: 0, executionMs: 0, retries: 0, exhausted: false,
      scheduling, overtook: 0, timesOvertaken: 0, promise, resolve, reject };
    // Count outstanding writes at admission, including the executing write.
    const queueDepth = this.#pending.size;
    let failure = null;
    this.#pending.add(entry);
    this.#diagnostics.queued += 1;
    this.#diagnostics.maxDepth = Math.max(this.#diagnostics.maxDepth, this.#diagnostics.queued);
    entry.execute = async () => {
      if (yieldBeforeExecute) await yieldToIo();
      const startedAt = performance.now();
      let attempts = 0, persistenceMs = 0, contentionWaitMs = 0, outcome = "ok";
      entry.queueWaitMs = startedAt - entry.enqueuedAt;
      this.#diagnostics.lastQueueWaitMs = startedAt - entry.enqueuedAt;
      this.#diagnostics.maxQueueWaitMs = Math.max(this.#diagnostics.maxQueueWaitMs, this.#diagnostics.lastQueueWaitMs);
      // timeoutMs bounds contention after dequeue. It never cancels a queued
      // write or releases the executing slot before that write settles.
      // Some callbacks validate external evidence before their first SQL write.
      // Those owners can reserve the same budget from the first observed busy error.
      const contentionBudget = Math.max(1, Number(timeoutMs) || 2_000);
      let deadline = contentionStartsAtFirstFailure ? null : startedAt + contentionBudget;
      let delayMs = 10;
      try {
        for (;;) {
          try {
            const attemptAt = performance.now();
            attempts += 1;
            try { return await operation(); }
            finally { persistenceMs += performance.now() - attemptAt; }
          } catch (error) {
            if (!retryContention || !sqliteContention(error)) throw error;
            deadline ??= performance.now() + contentionBudget;
            if (performance.now() >= deadline) {
              entry.exhausted = true;
              this.#diagnostics.exhausted += 1;
              this.#diagnostics.lastWaitMs = performance.now() - startedAt;
              this.#diagnostics.lastAt = new Date().toISOString();
              error.requestId = requestId;
              throw error;
            }
            this.#diagnostics.retries += 1;
            entry.retries += 1;
            this.#diagnostics.lastWaitMs = performance.now() - startedAt;
            this.#diagnostics.lastAt = new Date().toISOString();
            const waitAt = performance.now();
            await wait(Math.min(delayMs, Math.max(1, deadline - performance.now())));
            contentionWaitMs += performance.now() - waitAt;
            delayMs = Math.min(200, delayMs * 2);
          }
        }
      } catch (error) { outcome = "error"; throw error; }
      finally {
        entry.executionMs = performance.now() - startedAt;
        this.#diagnostics.lastExecutionMs = performance.now() - startedAt;
        try {
          const recorded = onTiming?.({ queueDepth, queueWaitMs: startedAt - entry.enqueuedAt,
            executionMs: performance.now() - startedAt, persistenceMs, contentionWaitMs, attempts, outcome,
            ...(scheduling ? { mutationPriority: scheduling.priority,
              overtook: entry.overtook, timesOvertaken: entry.timesOvertaken } : {}) });
          recorded?.catch?.(() => {});
        } catch { /* Timing never owns persistence or its outcome. */ }
      }
    };
    this.#waiting.add(entry);
    this.#start();
    try {
      const result = await promise;
      this.#diagnostics.completed += 1;
      return result;
    } catch (error) {
      failure = error;
      this.#diagnostics.failed += 1;
      throw error;
    } finally {
      this.#diagnostics.lastTotalMs = performance.now() - entry.enqueuedAt;
      this.#pending.delete(entry);
      this.#diagnostics.queued = Math.max(0, this.#diagnostics.queued - 1);
      if (typeof recordMutationTiming === "function") {
        try {
          recordMutationTiming({ queueWaitMs: entry.queueWaitMs, executionMs: entry.executionMs,
            totalMs: performance.now() - entry.enqueuedAt, retries: entry.retries, exhausted: entry.exhausted,
            outcome: failure ? "failed" : "succeeded", processId: process.pid,
            errorCode: !failure ? null : ["ERR_SQLITE_ERROR", "SQLITE_BUSY", "SQLITE_LOCKED"].includes(failure.code)
              ? failure.code : "other",
            ...(Number.isSafeInteger(failure?.errcode) ? { errcode: failure.errcode } : {}) });
        } catch { /* Diagnostics cannot replace the queued mutation outcome. */ }
      }
    }
  }

  diagnostics() {
    const oldest = this.#pending.values().next().value;
    return { ...this.#diagnostics, oldestAgeMs: oldest ? performance.now() - oldest.enqueuedAt : 0 };
  }

  // A shutdown/snapshot fence only. Every writer must still await its own run()
  // result: this fence does not turn a failed mutation into a durable success.
  idle() {
    return Promise.allSettled([...this.#pending].map(entry => entry.promise)).then(() => {});
  }
}
