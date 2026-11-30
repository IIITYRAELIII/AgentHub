import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { configuredRuntimeDataDir, runtimeLayout } from "../filesystem/runtime-layout.mjs";

export async function assertLegacyTerminalOutboxPayloads(databaseFile) {
  const exists = await stat(databaseFile).then(() => true, (error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (!exists) return;
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'provider_turn_terminal_outbox'").get()
      && db.prepare("SELECT 1 FROM provider_turn_terminal_outbox WHERE payload_json = '' LIMIT 1").get()) {
      throw new Error("Restore the terminal outbox payloads before rolling back to this release");
    }
  } finally {
    db.close();
  }
}

// Both modes operate on a staged runtime SQLite copy. The runtime owner owns
// backup, optional physical compaction, and replacement while the Hub is stopped.
export async function rewriteTerminalOutboxPayloadPage(runtimeRoot, { databaseFile, mode, after = null } = {}) {
  if (typeof databaseFile !== "string" || !path.isAbsolute(databaseFile)) {
    throw new TypeError("Terminal payload maintenance requires an absolute staged databaseFile");
  }
  if (mode !== "deduplicate" && mode !== "restore") {
    throw new TypeError("Terminal payload maintenance requires deduplicate or restore");
  }
  if (after !== null && (!Array.isArray(after) || after.length !== 4
    || after.slice(0, 3).some((part) => typeof part !== "string" || !part)
    || !Number.isSafeInteger(after[3]) || after[3] < 1)) {
    throw new TypeError("Invalid terminal outbox maintenance cursor");
  }
  const stagedPath = await realpath(databaseFile);
  const staged = await stat(stagedPath, { bigint: true });
  if (!staged.isFile()) throw new TypeError("Terminal payload maintenance requires a file");
  const layout = runtimeLayout(runtimeRoot);
  for (const dir of new Set([layout.dataDir, await configuredRuntimeDataDir(layout)])) {
    const live = await stat(path.join(dir, "runtime.sqlite"), { bigint: true })
      .catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (live && live.dev === staged.dev && live.ino === staged.ino) {
      throw new Error("Terminal payload maintenance requires a staged copy of runtime.sqlite");
    }
  }
  const db = new DatabaseSync(stagedPath);
  const limit = 32;
  const key = "(provider, thread_id, turn_id, terminal_revision)";
  const currentPayload = `(SELECT terminal.payload_json
    FROM provider_turn_terminals AS terminal
    WHERE terminal.provider = outbox.provider AND terminal.thread_id = outbox.thread_id
      AND terminal.turn_id = outbox.turn_id AND terminal.terminal_revision = outbox.terminal_revision)`;
  try {
    db.exec("BEGIN IMMEDIATE");
    const page = db.prepare(`
      SELECT provider, thread_id, turn_id, terminal_revision FROM provider_turn_terminal_outbox
      ${after ? `WHERE ${key} > (?, ?, ?, ?)` : ""}
      ORDER BY provider, thread_id, turn_id, terminal_revision LIMIT ?
    `).all(...(after ?? []), limit);
    const rewrite = db.prepare(`
      UPDATE provider_turn_terminal_outbox AS outbox
      SET payload_json = ${mode === "restore" ? currentPayload : "''"}
      WHERE ${key} = (?, ?, ?, ?)
        AND ${mode === "restore" ? "payload_json = ''" : `payload_json <> ''
          AND (command_state <> 'not-required' OR command_updated_at IS NOT NULL)
          AND CAST(payload_json AS BLOB) = CAST(${currentPayload} AS BLOB)`}
    `);
    let changed = 0;
    let cursor = after;
    for (const row of page) {
      cursor = [row.provider, row.thread_id, row.turn_id, row.terminal_revision];
      changed += Number(rewrite.run(...cursor).changes);
    }
    db.exec("COMMIT");
    return { mode, scanned: page.length, changed, next: page.length === limit ? cursor : null };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}
