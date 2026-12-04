import { setTimeout as delay } from "node:timers/promises";

// One byte reservation lane for the two automatic publishers. Interactive
// controls never enter it. Charge attempts before fetch, including failed ones.
export class BackgroundUploadBudget {
  #next = 0;
  #tail = Promise.resolve();
  constructor({ bytesPerSecond = 64 * 1024, clock = () => performance.now(), sleep = delay } = {}) {
    if (!Number.isSafeInteger(bytesPerSecond) || bytesPerSecond < 1024 || bytesPerSecond > 1024 * 1024) {
      throw new TypeError("backgroundUploadBytesPerSecond must be 1024..1048576");
    }
    this.rate = bytesPerSecond;
    this.clock = clock;
    this.sleep = sleep;
  }
  reserve(bytes, signal) {
    const run = this.#tail.catch(() => {}).then(async () => {
      signal?.throwIfAborted();
      const waitMs = Math.max(0, this.#next - this.clock());
      if (waitMs) await this.sleep(waitMs, undefined, { signal });
      signal?.throwIfAborted();
      this.#next = Math.max(this.#next, this.clock()) + bytes * 1000 / this.rate;
      return waitMs;
    });
    this.#tail = run;
    return run;
  }
}
