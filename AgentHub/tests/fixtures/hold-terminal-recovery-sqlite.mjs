import { existsSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = process.env.HUB_TERMINAL_RECOVERY_TEST_GATE;
if (root) {
  const request = globalThis.fetch;
  globalThis.fetch = (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      return Promise.reject(new Error("Terminal recovery fixture allows only its local routes"));
    }
    return request(input, options);
  };
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const armed = path.join(root, "armed");
  const released = path.join(root, "released");
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    if (sql.includes("AS outbox INDEXED BY provider_turn_terminal_outbox_projection_retry_idx") && existsSync(armed)) {
      renameSync(armed, path.join(root, "entered"));
      const deadline = Date.now() + 25_000;
      while (!existsSync(released) && Date.now() < deadline) Atomics.wait(cell, 0, 0, 20);
      if (!existsSync(released)) throw new Error("Test did not release terminal recovery");
      writeFileSync(path.join(root, "finished"), "");
    }
    return prepare.call(this, sql);
  };
}

