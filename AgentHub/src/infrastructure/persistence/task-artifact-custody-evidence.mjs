import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { createHash } from "node:crypto";

// Existing lifecycle rows only. A new artifact disposition is not an old Task
// receipt, a Task completion, or a settlement of retained-unknown effects.
export function taskArtifactCustodyEvidence(dataDir, taskId) {
  const db = new DatabaseSync(path.join(dataDir, "journal.sqlite"), { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON");
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    for (const table of ["hub_mcp_operations", "hub_task_turn_bindings", "hub_task_lifecycle_transitions", "hub_task_lifecycle_outcomes"]) {
      if (!tables.has(table)) throw Error("Canonical Task artifact lifecycle unavailable");
    }
    const transitions = db.prepare("SELECT * FROM hub_task_lifecycle_transitions WHERE task_id=? ORDER BY operation_id").all(taskId);
    const outcomes = db.prepare("SELECT * FROM hub_task_lifecycle_outcomes WHERE task_id=? ORDER BY operation_id").all(taskId);
    const originals = db.prepare(`SELECT * FROM hub_mcp_operations
      WHERE json_extract(task_execution_json,'$.taskId')=? OR request_id IN (
        SELECT operation_id FROM hub_task_turn_bindings WHERE task_id=?
        UNION SELECT operation_id FROM hub_task_lifecycle_transitions WHERE task_id=?
        UNION SELECT operation_id FROM hub_task_lifecycle_outcomes WHERE task_id=?)
      ORDER BY request_id`).all(taskId, taskId, taskId, taskId);
    if (transitions.some(row => ["pending_git", "cleanup"].includes(row.phase))
      || originals.some(row => !["succeeded", "failed"].includes(row.status)
        || !["succeeded", "failed"].includes(row.receipt_state)
        || JSON.parse(row.task_execution_json || "null")?.cancellation?.phase === "requested")) {
      throw Error("Task artifact original execution remains unresolved");
    }
    const retainedUnknownOriginals = originals.filter(row =>
      JSON.parse(row.task_execution_json || "null")?.cancellation?.effects === "retained_unknown").map(row => row.request_id);
    return { taskId, originalCount: originals.length, transitionCount: transitions.length,
      originalsSha256: createHash("sha256").update(JSON.stringify({ transitions, outcomes, originals })).digest("hex"),
      retainedUnknownOriginals };
  } finally { db.close(); }
}
