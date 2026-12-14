export const DEVELOPER_RULES_MAX_BYTES = 32 * 1024;

export class FolderRulesConflict extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function developerRuleContent(value) {
  const content = String(value ?? "");
  if (Buffer.byteLength(content, "utf8") > DEVELOPER_RULES_MAX_BYTES) {
    throw new Error(`developer rules exceed ${DEVELOPER_RULES_MAX_BYTES} UTF-8 bytes`);
  }
  return content;
}

export function requireRuleRevision(current, expectedRevision) {
  if ((current?.revision ?? 0) !== expectedRevision) {
    throw new Error("Правила изменились. Обнови данные перед сохранением.");
  }
}

export function configureWorkspaceContextRules(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS hub_context_folder_rules (
      folder_id TEXT PRIMARY KEY REFERENCES hub_workspace_folders(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      content TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS hub_context_shared_rules (
      id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      name TEXT NOT NULL,
      content TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS hub_context_rule_links (
      position INTEGER PRIMARY KEY,
      scope_type TEXT NOT NULL CHECK (scope_type IN ('folder', 'workspace', 'stream')),
      scope_id TEXT NOT NULL,
      rule_id TEXT NOT NULL REFERENCES hub_context_shared_rules(id) ON DELETE CASCADE,
      UNIQUE (scope_type, scope_id, rule_id)
    );
    CREATE INDEX IF NOT EXISTS hub_context_rule_link_scope
      ON hub_context_rule_links(scope_type, scope_id, position);
    CREATE TRIGGER IF NOT EXISTS hub_context_rules_workspace_delete AFTER DELETE ON hub_workspaces
    BEGIN DELETE FROM hub_context_rule_links WHERE scope_type='workspace' AND scope_id=OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS hub_context_rules_stream_delete AFTER DELETE ON hub_streams
    BEGIN DELETE FROM hub_context_rule_links WHERE scope_type='stream' AND scope_id=OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS hub_context_rules_folder_delete
      AFTER UPDATE OF deleted_at_ms ON hub_workspace_folders
      WHEN OLD.deleted_at_ms IS NULL AND NEW.deleted_at_ms IS NOT NULL
    BEGIN
      DELETE FROM hub_context_rule_links WHERE scope_type='folder' AND scope_id=OLD.id;
      DELETE FROM hub_context_folder_rules WHERE folder_id=OLD.id;
    END;
  `);
}

// Uses the Workspace catalog connection and transaction owner.
export class WorkspaceContextRules {
  constructor(database) {
    this.database = database;
  }

  folderRules(id) {
    const row = this.database.prepare("SELECT revision, content FROM hub_context_folder_rules WHERE folder_id=?").get(id);
    return row ? { scopeType: "folder", scopeId: id, revision: row.revision, content: row.content } : null;
  }

  updateFolderRules(id, current, content) {
    if (current?.content === content) return current.revision;
    const revision = (current?.revision ?? 0) + 1;
    this.database.prepare(`
      INSERT INTO hub_context_folder_rules(folder_id, revision, content) VALUES (?, ?, ?)
      ON CONFLICT(folder_id) DO UPDATE SET revision=excluded.revision, content=excluded.content
    `).run(id, revision, content);
    return revision;
  }

  applyFolderDraft(id, draft) {
    const invalid = () => new FolderRulesConflict("FOLDER_RULES_INVALID", "Проверьте правила папки.");
    if (!draft || typeof draft !== "object" || Array.isArray(draft)) throw invalid();
    if (Object.hasOwn(draft, "own")) {
      const current = this.folderRules(id);
      const own = draft.own;
      if (typeof own?.content !== "string" || !Number.isSafeInteger(own.expectedRevision)) throw invalid();
      if ((current?.revision ?? 0) !== own.expectedRevision) {
        throw new FolderRulesConflict("FOLDER_RULES_STALE", "Правила папки изменились в другом окне.");
      }
      if (Buffer.byteLength(own.content, "utf8") > DEVELOPER_RULES_MAX_BYTES) {
        throw new FolderRulesConflict("FOLDER_RULES_INVALID", "Текст правил должен занимать не больше 32 КиБ.");
      }
      this.updateFolderRules(id, current, own.content);
    }
    if (Object.hasOwn(draft, "links")) {
      if (!Array.isArray(draft.links)) throw invalid();
      for (const link of draft.links) {
        if (typeof link?.enabled !== "boolean" || typeof link.ruleId !== "string" || !link.ruleId) throw invalid();
        if (link.enabled && !this.sharedRule(link.ruleId)) {
          throw new FolderRulesConflict("FOLDER_RULES_STALE", "Общее правило больше недоступно.");
        }
        this.setLink("folder", id, link.ruleId, link.enabled);
      }
    }
  }

  sharedRules() {
    return this.database.prepare("SELECT id, name, revision FROM hub_context_shared_rules ORDER BY name, id").all();
  }

  sharedRule(id) {
    return this.database.prepare("SELECT id, name, content, revision FROM hub_context_shared_rules WHERE id=?").get(id);
  }

  saveSharedRule(id, { name, content, expectedRevision }) {
    const title = String(name ?? "").trim();
    if (!title || title.length > 160) throw new Error("Укажи название правила до 160 символов.");
    const value = developerRuleContent(content);
    if (!value.trim()) throw new Error("Введи текст правила.");
    const current = this.sharedRule(id);
    requireRuleRevision(current, expectedRevision);
    if (current?.name === title && current.content === value) return { id, revision: current.revision };
    const revision = (current?.revision ?? 0) + 1;
    this.database.prepare(`
      INSERT INTO hub_context_shared_rules(id, name, content, revision) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, content=excluded.content, revision=excluded.revision
    `).run(id, title, value, revision);
    return { id, revision };
  }

  linkedRules(scopeType, scopeId, { includeContent = true } = {}) {
    return this.database.prepare(`
      SELECT rule.id, rule.name${includeContent ? ", rule.content" : ""} FROM hub_context_rule_links AS link
      JOIN hub_context_shared_rules AS rule ON rule.id=link.rule_id
      WHERE link.scope_type=? AND link.scope_id=? ORDER BY link.position
    `).all(scopeType, scopeId);
  }

  setLink(scopeType, scopeId, ruleId, enabled) {
    if (typeof enabled !== "boolean") throw new Error("Укажи состояние подключения правила.");
    if (enabled) {
      if (!this.sharedRule(ruleId)) throw new Error("Правило не найдено.");
      this.database.prepare(`
        INSERT INTO hub_context_rule_links(scope_type, scope_id, rule_id) VALUES (?, ?, ?)
        ON CONFLICT(scope_type, scope_id, rule_id) DO NOTHING
      `).run(scopeType, scopeId, ruleId);
    } else {
      this.database.prepare("DELETE FROM hub_context_rule_links WHERE scope_type=? AND scope_id=? AND rule_id=?")
        .run(scopeType, scopeId, ruleId);
    }
    return { ruleId, enabled };
  }
}
