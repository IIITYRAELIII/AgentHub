import { LifecycleOperationTimeoutError } from "./lifecycle-coordinator.mjs";

// Applies the same ordered lifecycle phases to shutdown and restart resources.
export class RuntimeLifecycleController {
  #inFlight = null;
  #retryDrain = false;

  constructor({
    beginStopping,
    stopTimers,
    stopManagedRuns,
    stopMedia,
    resources,
    logger = console,
    captureException = () => false,
    onFailure = () => {},
  } = {}) {
    if (typeof beginStopping !== "function") throw new TypeError("beginStopping is required");
    if (typeof stopTimers !== "function") throw new TypeError("stopTimers is required");
    if (!resources) throw new TypeError("resources is required");
    this.beginStopping = beginStopping;
    this.stopTimers = stopTimers;
    this.stopManagedRuns = stopManagedRuns ?? (() => {});
    this.stopMedia = stopMedia ?? (() => {});
    this.resources = resources;
    this.logger = logger;
    this.captureException = captureException;
    this.onFailure = onFailure;
  }

  async shutdown(signal) {
    if (this.#inFlight) return this.#inFlight;
    const retryDrain = this.#retryDrain;
    if (!retryDrain && !this.beginStopping()) return false;
    this.#inFlight = Promise.resolve().then(() => this.#shutdown(signal, retryDrain))
      .finally(() => { this.#inFlight = null; });
    return this.#inFlight;
  }

  async #shutdown(signal, retryDrain) {
    if (!retryDrain) {
      this.logger.log(`Stopping on ${signal}...`);
      this.stopTimers();
      this.stopManagedRuns();
      this.stopMedia();
      if (!await this.#runPhase("quiesce", { label: "Shutdown quiesce failed", timeoutMs: 60_000 })) return true;
    } else {
      this.#retryDrain = false;
      this.logger.log(`Retrying shutdown drain on ${signal}...`);
    }
    if (!await this.#runPhase("drain", {
      label: "Shutdown drain failed", ...(retryDrain ? { retry: true } : {}),
    })) return true;
    if (!await this.#runPhase("close", { label: "Shutdown close failed" })) return true;
    // Close data owners under the instance lock. Diagnostics may finish after
    // handoff and cannot keep a retired writer in possession of the lock.
    if (!await this.#runPhase("finalize", { label: "Shutdown finalize failed", beforeRelease: true })) return true;
    if (!await this.#runPhase("releaseLock", { label: "Shutdown lock release failed" })) return true;
    await this.#runPhase("finalize", { label: "Post-release finalization failed", beforeRelease: false });
    return true;
  }

  async #runPhase(phase, options) {
    let result;
    try {
      result = await this.resources[phase](options);
    } catch (error) {
      if (options.beforeRelease !== false) await this.onFailure(phase);
      try {
        this.captureException(error, {
          surface: "server",
          kind: "runtime-lifecycle",
          component: "shutdown-controller",
          action: phase,
        });
      } catch {}
      throw error;
    }
    if (result?.ok !== false) return true;
    if (options.beforeRelease === false) return false;
    // A timeout can return while a callback is still running. Never replay
    // that phase or advance to lock release without proof it was joined.
    this.#retryDrain = phase === "drain" && result.failures?.length > 0
      && result.failures.every(({ error }) => !(error instanceof LifecycleOperationTimeoutError));
    if (phase !== "releaseLock") {
      this.logger.error(`Shutdown stopped after ${phase} failure; the instance lock remains held.`);
    }
    await this.onFailure(phase, { retryable: this.#retryDrain, resource: result.failures?.[0]?.name });
    return false;
  }
}
