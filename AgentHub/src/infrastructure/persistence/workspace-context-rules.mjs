import { commandFingerprint } from "../../domain/command-fingerprint.mjs";
import { CONTEXT_POLICY_RULES, PREDEFINED_CONTEXT_RULES, contextRuleAllowsScope } from "../../domain/workspace-task-workflow.mjs";

export const DEVELOPER_RULES_MAX_BYTES = 32 * 1024;

const policyById = new Map(CONTEXT_POLICY_RULES.map(policy => [policy.id, policy]));
const defaultsById = new Map(PREDEFINED_CONTEXT_RULES.map(rule => [rule.id, rule]));
// Keep the existing SQLite scope constraint and foreign keys intact on upgrade.
const projectedScope = "CASE WHEN link_only THEN 'link' ELSE scope END AS scope";
const policyPlaceholders = CONTEXT_POLICY_RULES.map(() => "?").join(", ");

export function folderContextPolicyEnabled(database, folderName, ruleId) {
  return Boolean(folderName && database.prepare(`
    SELECT 1 FROM hub_workspace_folders AS folder
    JOIN hub_context_rule_links AS link ON link.scope_id=folder.id AND link.scope_type='folder'
    WHERE folder.name=? AND folder.deleted_at_ms IS NULL AND link.rule_id=?
  `).get(folderName, ruleId));
}

export function workspaceReleaseWorkflowEnabled(database, settings) {
  return settings?.releaseWorkflowEnabled === true
    || folderContextPolicyEnabled(database, settings?.catalogFolder, "builtin-release-workflow");
}

function projectRule(rule) {
  if (!rule) return rule;
  const policy = defaultsById.get(rule.id);
  return { ...rule, predefined: Boolean(policy), scopeLocked: policy?.scopeLocked === true };
}

export class FolderRulesConflict extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function developerRuleContent(value, scope = "all") {
  const content = String(value ?? "");
  if (scope !== "link" && Buffer.byteLength(content, "utf8") > DEVELOPER_RULES_MAX_BYTES) {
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
  const columns = database.prepare("PRAGMA table_info(hub_context_shared_rules)").all().map(column => column.name);
  if (!columns.includes("scope")) {
    database.exec("ALTER TABLE hub_context_shared_rules ADD COLUMN scope TEXT NOT NULL DEFAULT 'all' CHECK (scope IN ('all', 'workspace', 'stream'))");
  }
  if (!columns.includes("link_only")) {
    database.exec("ALTER TABLE hub_context_shared_rules ADD COLUMN link_only INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.includes("manually_modified")) {
    // All pre-flag defaults adopt the installed version, regardless of their old revision.
    database.exec("ALTER TABLE hub_context_shared_rules ADD COLUMN manually_modified INTEGER NOT NULL DEFAULT 0");
  }
  const provision = database.prepare(`
    INSERT INTO hub_context_shared_rules(id, revision, name, content, scope, link_only) VALUES (?, 1, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET revision=revision+1, name=excluded.name, content=excluded.content,
      scope=excluded.scope, link_only=excluded.link_only
    WHERE manually_modified=0 AND (name<>excluded.name OR content<>excluded.content
      OR scope<>excluded.scope OR link_only<>excluded.link_only)
  `);
  for (const rule of PREDEFINED_CONTEXT_RULES) {
    provision.run(rule.id, rule.name, rule.content, rule.scope === "link" ? "all" : rule.scope, Number(rule.scope === "link"));
  }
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
        const rule = this.sharedRule(link.ruleId);
        if (link.enabled && (!rule || !contextRuleAllowsScope(rule.scope, "folder"))) {
          throw new FolderRulesConflict("FOLDER_RULES_STALE", "Общее правило больше недоступно.");
        }
        this.setLink("folder", id, link.ruleId, link.enabled);
      }
    }
  }

  sharedRules() {
    const rows = this.database.prepare(`SELECT id, name, revision, ${projectedScope} FROM hub_context_shared_rules ORDER BY name, id`).all();
    const byId = new Map(rows.map(row => [row.id, row]));
    return [...PREDEFINED_CONTEXT_RULES.map(rule => byId.get(rule.id)), ...rows.filter(row => !defaultsById.has(row.id))].map(projectRule);
  }

  sharedRule(id) {
    return projectRule(this.database.prepare(`SELECT id, name, content, revision, ${projectedScope} FROM hub_context_shared_rules WHERE id=?`).get(id));
  }

  predefinedRules({ includeContent = false } = {}) {
    return new Map(this.database.prepare(`
      SELECT id, name, revision, scope${includeContent ? ", content" : ""}
      FROM hub_context_shared_rules WHERE id IN (${policyPlaceholders})
    `).all(...policyById.keys()).map(rule => [rule.id, projectRule(rule)]));
  }

  saveSharedRule(id, { name, content, scope, restore, expectedRevision, confirmation }, directPolicies = []) {
    const current = this.sharedRule(id);
    const policy = defaultsById.get(id);
    requireRuleRevision(current, expectedRevision);
    if (restore && !policy) throw new Error("Стандартное правило не найдено.");
    const title = String(restore ? policy.name : name ?? "").trim();
    if (!title || title.length > 160) throw new Error("Укажи название правила до 160 символов.");
    const nextScope = restore ? policy.scope : scope ?? current?.scope ?? "all";
    if (!["all", "workspace", "stream", "link"].includes(nextScope) || (policy?.scopeLocked && nextScope !== policy.scope)
        || (nextScope === "link" && policy?.setting)) {
      throw new Error("Эту область подключения нельзя выбрать.");
    }
    const value = developerRuleContent(restore ? policy.content : content, nextScope);
    if (!value.trim()) throw new Error("Введи текст правила.");
    const links = current?.scope === nextScope || nextScope === "all" ? [] : [
      ...this.database.prepare(`
        SELECT scope_type AS scopeType, scope_id AS id FROM hub_context_rule_links
        WHERE rule_id=? ORDER BY scope_type, scope_id
      `).all(id),
      ...directPolicies,
    ].filter(link => !contextRuleAllowsScope(nextScope, link.scopeType));
    if (links.length) {
      const token = commandFingerprint({ id, expectedRevision, title, value, nextScope, links });
      if (confirmation !== token) return { conflicts: links, confirmation: token };
      for (const link of links) {
        if (link.scopeType !== "folder" && policy?.setting) this.setPolicySetting(link.scopeType, link.id, policy.setting, false);
        else this.setLink(link.scopeType, link.id, id, false);
      }
    }
    if (current?.name === title && current.content === value && current.scope === nextScope) {
      // A manual edit can match the packaged text without opting back into updates.
      if (restore) {
        this.database.prepare(`
          UPDATE hub_context_shared_rules SET manually_modified=0, revision=revision+1
          WHERE id=? AND manually_modified=1
        `).run(id);
        return { id, revision: this.sharedRule(id).revision };
      }
      return { id, revision: current.revision };
    }
    const revision = (current?.revision ?? 0) + 1;
    this.database.prepare(`
      INSERT INTO hub_context_shared_rules(id, name, content, revision, scope, link_only, manually_modified)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, content=excluded.content, revision=excluded.revision,
        scope=excluded.scope, link_only=excluded.link_only, manually_modified=excluded.manually_modified
    `).run(id, title, value, revision, nextScope === "link" ? "all" : nextScope, Number(nextScope === "link"),
      Number(Boolean(policy) && !restore));
    return { id, revision };
  }

  linkedRules(scopeType, scopeId, { includeContent = true } = {}) {
    const rows = this.database.prepare(`
      SELECT rule.id, rule.name${includeContent ? ", rule.content" : ""} FROM hub_context_rule_links AS link
      JOIN hub_context_shared_rules AS rule ON rule.id=link.rule_id
      WHERE link.scope_type=? AND link.scope_id=? AND rule.link_only=0 ORDER BY link.position
    `).all(scopeType, scopeId);
    // Inherited switches may be absent from the child's assignable library.
    return includeContent ? rows : rows.map(rule => defaultsById.has(rule.id) ? projectRule(rule) : rule);
  }

  setPolicySetting(scopeType, id, setting, enabled) {
    const table = scopeType === "workspace" ? "hub_workspaces" : "hub_streams";
    this.database.prepare(`UPDATE ${table} SET settings_json=json_set(
      CASE WHEN json_valid(settings_json) THEN settings_json ELSE '{}' END, ?, json(?)) WHERE id=?`)
      .run(`$.${setting}`, enabled ? "true" : "false", id);
  }

  setLink(scopeType, scopeId, ruleId, enabled) {
    if (typeof enabled !== "boolean") throw new Error("Укажи состояние подключения правила.");
    if (enabled) {
      const rule = this.sharedRule(ruleId);
      if (!rule) throw new Error("Правило не найдено.");
      if (!contextRuleAllowsScope(rule.scope, scopeType)) throw new Error("Правило недоступно для этого объекта.");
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
