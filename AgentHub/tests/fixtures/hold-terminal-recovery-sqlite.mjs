import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { TaskCatalogService } from "../../src/application/task-catalog-service.mjs";
import { TurnEndDeliveryService } from "../../src/application/turn-end-delivery-service.mjs";

const root = process.env.HUB_TERMINAL_RECOVERY_TEST_GATE;
if (root) {
  // Fill the published catalog through its normal owner. Only the source of
  // these synthetic entries is substituted; snapshots use the real HTTP path.
  const changed = path.join(root, "conversation-changed");
  const refresh = TaskCatalogService.prototype.refresh;
  const stale = Object.getOwnPropertyDescriptor(TaskCatalogService.prototype, "stale");
  const workloads = new WeakMap();
  Object.defineProperty(TaskCatalogService.prototype, "stale", {
    ...stale,
    get() { return (existsSync(changed) && workloads.get(this)?.changed !== true) || stale.get.call(this); },
  });
  TaskCatalogService.prototype.refresh = function (...args) {
    if (!workloads.has(this)) {
      const original = this.build;
      const workload = { changed: false };
      workloads.set(this, workload);
      this.build = async (context) => {
        const entries = await original.call(this, context);
        workload.changed = existsSync(changed);
        return [...entries, ...Array.from({ length: 300 }, (_, index) => ({
          provider: "codex",
          threadId: `snapshot-workload-${index}`,
          turnId: `snapshot-workload-turn-${index}`,
          projectRoot: process.env.HUB_TERMINAL_RECOVERY_TEST_PROJECT,
          title: workload.changed && index === 0 ? "Changed catalog entry" : `Conversation ${index}`,
          activityUnknown: true,
        }))];
      };
    }
    return refresh.apply(this, args);
  };
  const request = globalThis.fetch;
  globalThis.fetch = (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      return Promise.reject(new Error("Terminal recovery fixture allows only its local routes"));
    }
    return request(input, options);
  };
  // Let the real HTTP listener come up before its startup recovery runs.
  const recover = TurnEndDeliveryService.prototype.retryPendingProjections;
  TurnEndDeliveryService.prototype.retryPendingProjections = async function (options) {
    if (options?.recoverProjecting) {
      while (!existsSync(path.join(root, "armed")) && !existsSync(path.join(root, "released"))) await wait(10);
    }
    return recover.call(this, options);
  };
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const armed = path.join(root, "armed");
  const released = path.join(root, "released");
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    const kind = sql.includes("AS outbox INDEXED BY provider_turn_terminal_outbox_projection_retry_idx") ? "outbox"
      : sql.includes("FROM stale_ready_answer s CROSS JOIN provider_turn_terminals t") && sql.includes("AS prefix") ? "stale"
      : sql.includes("SELECT record_json, changed_revision FROM journal_records") ? "journal-readback" : "";
    const entered = path.join(root, `entered-${kind}`);
    const journal = kind === "journal-readback";
    const gate = journal ? path.join(root, "journal-released") : released;
    if (kind && existsSync(journal ? path.join(root, "journal-armed") : armed) && !existsSync(entered)) {
      writeFileSync(entered, "");
      const deadline = Date.now() + 25_000;
      while (!existsSync(gate) && Date.now() < deadline) Atomics.wait(cell, 0, 0, 20);
      if (!existsSync(gate)) throw new Error("Test did not release terminal recovery");
      writeFileSync(path.join(root, `finished-${kind}`), "");
    }
    return prepare.call(this, sql);
  };
}

