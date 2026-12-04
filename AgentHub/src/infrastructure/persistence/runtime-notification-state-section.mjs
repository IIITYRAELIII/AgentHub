import { createHash } from "node:crypto";

export const runtimeNotificationSectionKey = "turn-end-notifications/completions-v1";
export const runtimeNotificationSectionPattern = `${runtimeNotificationSectionKey}/*`;

export function encodeRuntimeSnapshot(snapshot, previousEncoding) {
  const notifications = snapshot?.turnEndNotifications;
  const completions = notifications?.completions;
  if (!Array.isArray(completions) || !completions.length) {
    return { content: JSON.stringify(snapshot), notificationSection: null };
  }
  const notificationSection = JSON.stringify(completions);
  const notificationKey = previousEncoding?.notificationSection === notificationSection
    ? previousEncoding.notificationKey
    : `${runtimeNotificationSectionKey}/${createHash("sha256").update(notificationSection).digest("hex")}`;
  const content = JSON.stringify({
    ...snapshot,
    turnEndNotifications: { ...notifications, completions: notificationKey },
  });
  return { content, notificationSection, notificationKey };
}

export function readRuntimeSnapshotRow(database) {
  const rows = database.prepare(`
    SELECT main.value_json, section.key AS notification_key, section.value_json AS notification_section
    FROM runtime_state AS main
    LEFT JOIN runtime_state AS section ON section.key GLOB ?
    WHERE main.key = 'main'
    LIMIT 2
  `).all(runtimeNotificationSectionPattern);
  if (rows.length > 1) throw new Error("Runtime snapshot has multiple notification sections");
  return rows[0];
}

function notificationReference(state) {
  const key = state?.turnEndNotifications?.completions;
  return typeof key === "string" && key.startsWith(`${runtimeNotificationSectionKey}/`) ? key : null;
}

export function restoreRuntimeNotificationSection(state, row) {
  const key = notificationReference(state);
  if (!key) return state;
  if (row?.notification_key !== key || typeof row.notification_section !== "string") {
    throw new Error("Runtime notification section is missing or belongs to another snapshot");
  }
  const section = row.notification_section;
  const completions = JSON.parse(section);
  if (!Array.isArray(completions)) throw new Error("Runtime notification section is invalid");
  state.turnEndNotifications.completions = completions;
  return state;
}

function hasRuntimeStateTable(database) {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'runtime_state'").get());
}

export function hasRuntimeNotificationSection(database) {
  return hasRuntimeStateTable(database)
    && Boolean(database.prepare("SELECT 1 FROM runtime_state WHERE key GLOB ?").get(runtimeNotificationSectionPattern));
}

// Called only by the stopped runtime's installation owner before selecting
// a reader that predates this section. A capable reader accepts either form.
export function restoreInlineRuntimeNotifications(database) {
  if (!hasRuntimeStateTable(database)) return;
  database.exec("BEGIN IMMEDIATE");
  try {
    const row = readRuntimeSnapshotRow(database);
    if (!row && hasRuntimeNotificationSection(database)) {
      throw new Error("Runtime snapshot is missing while restoring its notification section");
    }
    if (row) {
      const state = JSON.parse(row.value_json);
      if (notificationReference(state)) {
        restoreRuntimeNotificationSection(state, row);
        database.prepare("UPDATE runtime_state SET value_json = ? WHERE key = 'main'").run(JSON.stringify(state));
      }
      if (row.notification_section != null) {
        database.prepare("DELETE FROM runtime_state WHERE key GLOB ?").run(runtimeNotificationSectionPattern);
      }
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
