import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { protectRuntimeDirectory } from "../filesystem/runtime-security.mjs";
import { AsyncSqliteMutationQueue } from "./async-sqlite-mutation-queue.mjs";

const utcMonth = milliseconds => new Date(milliseconds).toISOString().slice(0, 7);
const MAX_PERIOD_END = Date.UTC(9999, 0, 1);
const fieldTypes = {
  finished_at_ms: "INTEGER", workspace_id: "TEXT", stream_id: "TEXT",
  input_tokens: "INTEGER", cached_tokens: "INTEGER", output_tokens: "INTEGER", reasoning_tokens: "INTEGER",
};

function stepTokens(tokens) {
  // OpenCode 1.17.13 normalizes omitted usage and unpriced token rates to zero.
  const counts = [tokens?.input, tokens?.output, tokens?.reasoning, tokens?.cache?.read, tokens?.cache?.write];
  if (!counts.every(value => Number.isSafeInteger(value) && value >= 0)
    || !counts.some(value => value > 0) || !Number.isSafeInteger(counts.reduce((sum, value) => sum + value, 0))) {
    return [null, null, null, null];
  }
  const [input, output, reasoning, cacheRead, cacheWrite] = counts;
  return [input + cacheRead + cacheWrite, cacheRead + cacheWrite, output + reasoning, reasoning];
}

function monthBoundary(time, next = false) {
  const date = new Date(time);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + Number(next), 1);
}

function wholeMonthBounds(from, to) {
  const firstWhole = from === monthBoundary(from) ? from : monthBoundary(from, true);
  return [utcMonth(firstWhole), utcMonth(monthBoundary(to))];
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
      database.exec("BEGIN IMMEDIATE");
      try {
        const present = new Set(database.prepare("PRAGMA table_info(step_estimate)").all().map(row => row.name));
        for (const [field, type] of Object.entries(fieldTypes)) {
          if (!present.has(field)) database.exec(`ALTER TABLE step_estimate ADD COLUMN ${field} ${type}`);
        }
        database.exec(`
          CREATE INDEX IF NOT EXISTS step_estimate_time ON step_estimate (credential_generation, finished_at_ms);
          COMMIT;
        `);
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      database.close();
      throw error;
    }
    return this.#database = database;
  }

  record(generation, part, finishedAt, { workspaceId = null, streamId = null } = {}) {
    if (!generation || part?.type !== "step-finish" || !/^prt_[\w-]{1,120}$/u.test(part.id ?? "")) return;
    const tokens = stepTokens(part.tokens);
    const usd = tokens[0] !== null && Number.isFinite(part.cost) && part.cost > 0 ? part.cost : null;
    const time = Number.isSafeInteger(finishedAt) && finishedAt > 0 && finishedAt < MAX_PERIOD_END ? finishedAt : null;
    const month = time === null ? null : utcMonth(time);
    return this.#queue.run(async () => {
      const database = await this.#open();
      database.prepare(`
        INSERT INTO step_estimate (credential_generation, step_id, utc_month, usd,
          finished_at_ms, workspace_id, stream_id, input_tokens, cached_tokens, output_tokens, reasoning_tokens)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(credential_generation, step_id) DO UPDATE
          SET utc_month = COALESCE(step_estimate.utc_month, excluded.utc_month),
            usd = COALESCE(step_estimate.usd, excluded.usd),
            finished_at_ms = COALESCE(step_estimate.finished_at_ms, excluded.finished_at_ms),
            workspace_id = COALESCE(step_estimate.workspace_id, excluded.workspace_id),
            stream_id = COALESCE(step_estimate.stream_id, excluded.stream_id),
            input_tokens = COALESCE(step_estimate.input_tokens, excluded.input_tokens),
            cached_tokens = COALESCE(step_estimate.cached_tokens, excluded.cached_tokens),
            output_tokens = COALESCE(step_estimate.output_tokens, excluded.output_tokens),
            reasoning_tokens = COALESCE(step_estimate.reasoning_tokens, excluded.reasoning_tokens)
        WHERE (step_estimate.utc_month IS NULL OR excluded.utc_month IS NULL
          OR step_estimate.utc_month = excluded.utc_month)
          AND (step_estimate.workspace_id IS NULL OR excluded.workspace_id IS NULL
            OR step_estimate.workspace_id = excluded.workspace_id)
          AND (step_estimate.stream_id IS NULL OR excluded.stream_id IS NULL OR step_estimate.stream_id = excluded.stream_id)
          AND (step_estimate.finished_at_ms IS NULL AND excluded.finished_at_ms IS NOT NULL
            OR step_estimate.workspace_id IS NULL AND excluded.workspace_id IS NOT NULL
            OR step_estimate.stream_id IS NULL AND excluded.stream_id IS NOT NULL
            OR step_estimate.usd IS NULL AND excluded.usd IS NOT NULL
            OR step_estimate.input_tokens IS NULL AND excluded.input_tokens IS NOT NULL)
      `).run(generation, part.id, month, usd, time, workspaceId, streamId, ...tokens);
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

  usage(generation, { from = 0, to = MAX_PERIOD_END, workspaceId, streamId } = {}) {
    return this.#queue.run(async () => {
      const database = await this.#open();
      const [firstWholeMonth, afterWholeMonths] = wholeMonthBounds(
        from === 0 ? Date.UTC(1970, 0, 1) : from, to,
      );
      const filter = [workspaceId && " AND workspace_id = ?", streamId && " AND stream_id = ?"].filter(Boolean).join("");
      const filters = [workspaceId, streamId].filter(Boolean);
      const summary = database.prepare(`
        SELECT COUNT(*) AS observed, COUNT(usd) AS priced, SUM(usd) AS usd,
          COUNT(input_tokens) AS metered, SUM(input_tokens) AS inputTokens, SUM(cached_tokens) AS cachedTokens,
          SUM(output_tokens) AS outputTokens, SUM(reasoning_tokens) AS reasoningTokens
        FROM step_estimate
        WHERE credential_generation = ? AND (
          finished_at_ms >= ? AND finished_at_ms < ?
          OR finished_at_ms IS NULL AND utc_month >= ? AND utc_month < ?
        )${filter}
      `).get(generation, from, to, firstWholeMonth, afterWholeMonths, ...filters);
      const { count: unassigned } = database.prepare(`
        SELECT COUNT(*) AS count
        FROM step_estimate WHERE credential_generation = ? AND utc_month IS NULL${filter}
      `).get(generation, ...filters);
      const { count: legacyExcluded } = database.prepare(`
        SELECT COUNT(*) AS count FROM step_estimate
        WHERE credential_generation = ? AND finished_at_ms IS NULL AND utc_month >= ? AND utc_month <= ?
          AND (${filter ? "1" : "utc_month < ? OR utc_month >= ?"})
      `).get(generation, utcMonth(from), utcMonth(to - 1), ...(filter ? [] : [firstWholeMonth, afterWholeMonths]));
      let scopeExcluded = 0;
      if (filters.length) {
        const columns = [workspaceId && "workspace_id", streamId && "stream_id"].filter(Boolean);
        const compatible = columns.map(column => `(${column} = ? OR ${column} IS NULL)`).join(" AND ");
        const unknown = columns.map(column => `${column} IS NULL`).join(" OR ");
        const excluded = database.prepare(`
          SELECT COUNT(*) AS count FROM step_estimate
          WHERE credential_generation = ? AND finished_at_ms >= ? AND finished_at_ms < ?
            AND ${compatible} AND (${unknown})
        `).get(generation, from, to, ...filters);
        scopeExcluded = excluded.count;
      }
      return { from, to, source: "opencode-observed", ...summary, unassigned, legacyExcluded, scopeExcluded };
    }, { yieldBeforeExecute: true });
  }

  async close() {
    await this.#queue.idle();
    this.#database?.close();
    this.#database = null;
  }
}
