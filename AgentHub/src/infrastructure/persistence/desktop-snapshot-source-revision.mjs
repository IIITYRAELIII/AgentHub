// Install in the existing owners' schema transactions. The counter changes
// with its inputs even when another SQLite connection commits the change.
export function configureDesktopSnapshotRevision(database, scope, sources) {
  database.exec("SAVEPOINT desktop_snapshot_revision_setup");
  try {
    database.exec(
      "CREATE TABLE IF NOT EXISTS hub_desktop_snapshot_revisions ("
      + "scope TEXT PRIMARY KEY, revision INTEGER NOT NULL) WITHOUT ROWID",
    );
    database.prepare("INSERT OR IGNORE INTO hub_desktop_snapshot_revisions VALUES (?, 0)").run(scope);
    for (const { table, includes, columns } of sources) {
      const fields = columns ?? database.prepare("PRAGMA table_info(" + table + ")").all().map(row => row.name);
      const changed = fields.map(field => "OLD.\"" + field + "\" IS NOT NEW.\"" + field + "\"").join(" OR ");
      const condition = {
        INSERT: includes && includes("NEW"),
        UPDATE: [includes && "(" + includes("OLD") + " OR " + includes("NEW") + ")", changed && "(" + changed + ")"]
          .filter(Boolean).join(" AND "),
        DELETE: includes && includes("OLD"),
      };
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        const name = "hub_desktop_revision_" + scope + "_" + table + "_" + event.toLowerCase();
        database.exec("CREATE TRIGGER IF NOT EXISTS " + name + " AFTER " + event + " ON " + table
          + (condition[event] ? " WHEN " + condition[event] : "") + " BEGIN "
          + "UPDATE hub_desktop_snapshot_revisions SET revision = revision + 1 WHERE scope = '" + scope + "'; END;");
      }
    }
    database.exec("RELEASE desktop_snapshot_revision_setup");
  } catch (error) {
    database.exec("ROLLBACK TO desktop_snapshot_revision_setup; RELEASE desktop_snapshot_revision_setup");
    throw error;
  }
}

export function desktopSnapshotRevisions(database, ...scopes) {
  try {
    const placeholders = scopes.map(() => "?").join(", ");
    const rows = database.prepare(
      "SELECT scope, revision FROM hub_desktop_snapshot_revisions WHERE scope IN (" + placeholders + ")",
    ).all(...scopes);
    return Object.fromEntries(rows.map(row => [row.scope, row.revision]));
  } catch (error) {
    // Older read-only snapshots can still use their conservative version.
    if (!/no such table: hub_desktop_snapshot_revisions$/u.test(error.message)) throw error;
    return {};
  }
}
