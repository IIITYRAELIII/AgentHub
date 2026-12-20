import { existsSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isMainThread, workerData } from "node:worker_threads";
import { TaskReadStateStore } from "../../src/infrastructure/persistence/task-read-state-store.mjs";

const { HUB_SNAPSHOT_TEST_GATE, HUB_SNAPSHOT_TEST_THREAD } = process.env;
if (HUB_SNAPSHOT_TEST_GATE) {
  const request = globalThis.fetch;
  globalThis.fetch = (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      return Promise.reject(new Error("Ready-answer fixture allows only its local routes"));
    }
    return request(input, options);
  };
  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  const snapshotGate = path.join(HUB_SNAPSHOT_TEST_GATE, "armed");
  const addressedGate = path.join(HUB_SNAPSHOT_TEST_GATE, "armed-addressed");
  const entered = path.join(HUB_SNAPSHOT_TEST_GATE, "entered");
  const released = path.join(HUB_SNAPSHOT_TEST_GATE, "released");
  function waitForRelease(file) {
    const deadline = Date.now() + 25_000;
    while (!existsSync(file) && Date.now() < deadline) Atomics.wait(waitCell, 0, 0, 20);
    if (!existsSync(file)) throw new Error("Test did not release the SQLite reader");
  }
  if (!isMainThread && workerData?.kind === "snapshot") {
    const open = TaskReadStateStore.openSnapshotReadOnly;
    TaskReadStateStore.openSnapshotReadOnly = function (options) {
      writeFileSync(path.join(HUB_SNAPSHOT_TEST_GATE, "reader-starting"), "");
      waitForRelease(path.join(HUB_SNAPSHOT_TEST_GATE, "release-reader-start"));
      const store = open.call(this, options);
      writeFileSync(path.join(HUB_SNAPSHOT_TEST_GATE, "reader-opened"), "");
      return store;
    };
  }
  const read = TaskReadStateStore.prototype.readyAnswers;
  TaskReadStateStore.prototype.readyAnswers = function (provider, threadId, cursor) {
    const armed = isMainThread ? [snapshotGate, addressedGate].find(existsSync)
      : workerData?.kind === "snapshot" ? snapshotGate : workerData?.kind === "addressed" ? addressedGate : null;
    if (armed && provider === "codex" && threadId === HUB_SNAPSHOT_TEST_THREAD && existsSync(armed)) {
      renameSync(armed, entered);
      waitForRelease(released);
    }
    return read.call(this, provider, threadId, cursor);
  };
}
