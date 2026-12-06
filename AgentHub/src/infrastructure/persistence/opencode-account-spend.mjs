import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { protectRuntimeDirectory } from "../filesystem/runtime-security.mjs";
import { AsyncSqliteMutationQueue } from "./async-sqlite-mutation-queue.mjs";

const utcMonth = milliseconds => new Date(milliseconds).toISOString().slice(0, 7);

function stepCost({ tokens, cost }) {
  // OpenCode 1.17.13 normalizes omitted usage and unpriced token rates to zero.
  const counts = [tokens?.input, tokens?.output, tokens?.reasoning, tokens?.cache?.read, tokens?.cache?.write];
  if (!counts.every(value => Number.isSafeInteger(value) && value >= 0)
    || !counts.some(value => value > 0) || !Number.isFinite(cost) || cost <= 0) return null;
  return cost;
}

export class OpenCodeAccountSpend {
  #queue = new AsyncSqliteMutationQueue();
  #database = null;

  constructor(directory, { now = Date.now } = {}) {
    this.directory = directory;
    this.now = now;
  }

  async #open() {
    if (this.#database) return this.#database;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await protectRuntimeDirectory(this.directory);
    const database = new DatabaseSync(path.join(this.directory, "account-spend.sqlite"));
    try {
      database.exec(`
        CREATE TABLE IF NOT EXISTS step_estimate (
          credential_generation TEXT NOT NULL,
          step_id TEXT NOT NULL,
          utc_month TEXT,
          usd REAL,
          PRIMARY KEY (credential_generation, step_id)
        );
        CREATE INDEX IF NOT EXISTS step_estimate_month
          ON step_estimate (credential_generation, utc_month, usd);
      `);
    } catch (error) {
      database.close();
      throw error;
    }
    return this.#database = database;
  }

  record(generation, part, finishedAt) {
    if (!generation || part?.type !== "step-finish" || !/^prt_[\w-]{1,120}$/u.test(part.id ?? "")) return;
    const usd = stepCost(part);
    const month = Number.isSafeInteger(finishedAt) && finishedAt > 0 && finishedAt <= 8_640_000_000_000_000
      ? utcMonth(finishedAt) : null;
    return this.#queue.run(async () => {
      const database = await this.#open();
      database.prepare(`
        INSERT INTO step_estimate (credential_generation, step_id, utc_month, usd)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(credential_generation, step_id) DO UPDATE
          SET utc_month = excluded.utc_month, usd = excluded.usd
        WHERE step_estimate.utc_month IS NULL AND excluded.utc_month IS NOT NULL
      `).run(generation, part.id, month, usd);
    }, { yieldBeforeExecute: true });
  }

  estimate(generation) {
    return this.#queue.run(async () => {
      const database = await this.#open();
      const month = utcMonth(this.now());
      const summary = database.prepare(`
        SELECT COUNT(*) AS observed, COUNT(usd) AS priced, SUM(usd) AS usd
        FROM step_estimate WHERE credential_generation = ? AND utc_month = ?
      `);
      const { count: unassigned } = database.prepare(`
        SELECT COUNT(*) AS count FROM step_estimate
        WHERE credential_generation = ? AND utc_month IS NULL
      `).get(generation);
      return { month, source: "opencode-observed", ...summary.get(generation, month), unassigned };
    }, { yieldBeforeExecute: true });
  }

  async close() {
    await this.#queue.idle();
    this.#database?.close();
    this.#database = null;
  }
}
