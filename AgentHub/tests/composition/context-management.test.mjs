import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createWorkspaceCatalogMutationOwner } from "../../src/application/sqlite-mutation-owner.mjs";
import { previewHubDeveloperInstructions, resolveHubDeveloperInstructions,
  resolveOpenCodeSystemInstructions } from "../../src/composition/hub-developer-instructions-composition.mjs";
import { AUTO_REVIEW_DEVELOPER_RULES, PREDEFINED_CONTEXT_RULES, CONTEXT_LINK_RULES, SPEC_DRIVEN_DEVELOPMENT } from "../../src/domain/workspace-task-workflow.mjs";
import { PreTurnInstructionStore } from "../../src/infrastructure/persistence/pre-turn-instruction-store.mjs";
import { WorkspaceCatalogStore } from "../../src/infrastructure/persistence/workspace-catalog-store.mjs";
import { buildCodexApplicationContext } from "../../src/providers/codex/codex-settings.mjs";

test("retained rules upgrade in place and folder context follows stable catalog identities", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-context-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const guideFile = path.join(root, "guide.md");
  const globalFile = path.join(root, "global.md");
  const store = new WorkspaceCatalogStore({ databaseFile });
  const upgraded = new WorkspaceCatalogStore({ databaseFile });
  t.after(async () => {
    store.close();
    upgraded.close();
    await rm(root, { recursive: true, force: true });
  });
  await store.load();
  let requestNumber = 0;
  const folderCommand = (catalog, action, payload) => {
    const receipt = catalog.workspaceFolderCommand({ requestId: `context-test-${++requestNumber}`, action, payload });
    assert.equal(receipt.status, "succeeded", JSON.stringify(receipt.error));
    return receipt.result;
  };
  const folder = folderCommand(store, "create", { name: "Клиенты" }).folder;
  const workspace = store.createWorkspace({ name: "Проект", settings: { catalogFolder: folder.name, autoReviewEnabled: true } });
  const outside = store.createWorkspace({ name: "Отдельный" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "Анализ" });
  const neighbor = store.createStream({ workspaceId: workspace.id, name: "Разработка", settings: { provider: "opencode" } });
  const other = store.createStream({ workspaceId: outside.id, settings: { provider: "claude" } });
  const originalWorkspace = store.updateWorkspaceDeveloperRules(workspace.id, "Старые правила воркспейса");
  store.updateStreamDeveloperRules(stream.id, "Прежняя ревизия");
  const original = store.updateStreamDeveloperRules(stream.id, "Текущий текст\r\nс отступом  ");
  store.bindThread({ streamId: stream.id, provider: "codex", threadId: "first-thread" });
  store.close();

  // Represent the previous schema with the real retained catalog and rule rows.
  const legacy = new DatabaseSync(databaseFile);
  legacy.exec(`
    DROP TRIGGER hub_context_rules_workspace_delete;
    DROP TRIGGER hub_context_rules_stream_delete;
    DROP TRIGGER hub_context_rules_folder_delete;
    DROP TABLE hub_context_rule_links;
    DROP TABLE hub_context_shared_rules;
    DROP TABLE hub_context_folder_rules;
    CREATE TABLE hub_context_shared_rules (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL
    ) WITHOUT ROWID;
    INSERT INTO hub_context_shared_rules VALUES ('retained-rule', 7, 'Старое общее правило', 'Старый общий текст');
  `);
  legacy.close();
  await writeFile(guideFile, "# Guide\n\nHub overview\n\n## Tools\n\nTool instructions\n");
  await writeFile(globalFile, "Общие\r\nправила");
  const preTurnInstructions = new PreTurnInstructionStore({ guideFile, globalFile });
  await preTurnInstructions.loadGuide();
  await upgraded.load();
  const catalog = createWorkspaceCatalogMutationOwner(upgraded);
  assert.deepEqual(upgraded.streamDeveloperRules(stream.id), original);
  assert.equal(catalog.contextRulesCatalog().workspaces.find(item => item.id === workspace.id).folderId, folder.id);
  assert.deepEqual(catalog.contextRulesCatalog().rules.map(rule => rule.id),
    [...PREDEFINED_CONTEXT_RULES.map(rule => rule.id), "retained-rule"]);
  assert.deepEqual(catalog.contextSharedRule("retained-rule"), {
    id: "retained-rule", revision: 7, name: "Старое общее правило", content: "Старый общий текст",
    scope: "all", predefined: false, scopeLocked: false,
  });

  const target = (scopeType, scopeId) => ({ scopeType, scopeId });
  const folderScope = target("folder", folder.id);
  const workspaceScope = target("workspace", workspace.id);
  const streamScope = target("stream", stream.id);
  const folderContent = "Папка 🙂\r\n".repeat(400);
  await catalog.updateContextOwnRules({ ...folderScope, expectedRevision: 0, content: folderContent });
  const shared = { ruleId: "shared-multi", name: "Общее правило", content: "Общий текст" };
  await catalog.saveContextSharedRule({ ...shared, expectedRevision: 0 });
  await catalog.saveContextSharedRule({ ruleId: "leaf-only", name: "Правило потока", content: "Только поток", expectedRevision: 0 });
  for (const scope of [folderScope, workspaceScope, streamScope]) {
    await catalog.setContextRuleLink({ ...scope, ruleId: shared.ruleId, enabled: true });
  }
  await catalog.setContextRuleLink({ ...streamScope, ruleId: "leaf-only", enabled: true });
  assert.deepEqual(catalog.contextRuleTarget(streamScope).inherited.map(item => [item.id, item.links[0].id]),
    [[folder.id, shared.ruleId], [workspace.id, shared.ruleId]]);
  assert.equal(catalog.contextRuleTarget(streamScope).target.own.content, original.content);

  const scope = { workspaceCatalogStore: catalog, preTurnInstructions };
  const preview = (streamId) => previewHubDeveloperInstructions({ ...scope, streamId });
  const turnContext = "<agent_hub_context>test capability</agent_hub_context>";
  const dispatch = (provider, streamId, threadId) => resolveHubDeveloperInstructions({
    ...scope, provider, streamId, threadId, hubMcpService: { developerContext: () => turnContext },
  });
  const codex = await preview(stream.id);
  assert.equal(codex.provider, "codex");
  assert.equal(await dispatch("codex", stream.id, "first-thread"), `${codex.content}\n\n${turnContext}`);
  const application = Object.values(buildCodexApplicationContext(await dispatch("codex", stream.id, "first-thread"), "test-run"));
  assert.ok(application.length > 1);
  assert.equal(application.map(part => part.value.slice(part.value.indexOf("\n\n") + 2)).join(""),
    `${codex.content}\n\n${turnContext}`);
  assert.match(codex.content, /<global_pre_turn_instructions>\nОбщие\r\nправила/u);
  assert.ok(codex.content.includes(`<workspace_folder_instructions>\n${folderContent}\n</workspace_folder_instructions>`));
  assert.ok(codex.content.includes(`<workspace_instructions>\n${AUTO_REVIEW_DEVELOPER_RULES}\n\nСтарые правила воркспейса`));
  assert.ok(codex.content.endsWith(`<stream_instructions>\n${original.content}\n\nОбщий текст\n\nТолько поток\n</stream_instructions>`));
  assert.equal(codex.content.split(shared.content).length, 2);
  const openCode = await preview(neighbor.id);
  assert.equal(openCode.provider, "opencode");
  assert.equal(openCode.content, await resolveOpenCodeSystemInstructions({ ...scope, streamId: neighbor.id }));
  assert.match(openCode.content, /Общий текст\n<\/workspace_instructions>/u);
  const claude = await preview(other.id);
  assert.equal(claude.provider, "claude");
  assert.equal(await dispatch("claude", other.id, null), `${claude.content}\n\n${turnContext}`);
  assert.doesNotMatch(claude.content, /workspace_folder_instructions|Общий текст/u);

  await preTurnInstructions.setGuideSection({ id: "tools", enabled: false });
  for (const item of [stream, neighbor, other]) {
    const { provider, content } = await preview(item.id);
    assert.match(content, /Hub overview/u);
    assert.doesNotMatch(content, /Tool instructions/u);
    assert.equal(provider === "opencode"
      ? await resolveOpenCodeSystemInstructions({ ...scope, streamId: item.id })
      : await dispatch(provider, item.id, null),
    provider === "opencode" ? content : `${content}\n\n${turnContext}`);
  }
  await preTurnInstructions.setGuideSection({ id: "intro", enabled: false });
  const noGuide = await preview(stream.id);
  assert.doesNotMatch(noGuide.content, /agent_hub_guide/u);
  assert.match(noGuide.content, /global_pre_turn_instructions/u);
  assert.equal(await dispatch("codex", stream.id, "first-thread"), `${noGuide.content}\n\n${turnContext}`);
  await preTurnInstructions.setGuideSection({ id: "intro", enabled: true });
  await preTurnInstructions.setGuideSection({ id: "tools", enabled: true });
  assert.equal((await preview(stream.id)).content, codex.content);

  await catalog.saveContextSharedRule({ ...shared, content: "Обновлённый общий текст", expectedRevision: 1 });
  await assert.rejects(catalog.saveContextSharedRule({ ...shared, expectedRevision: 1 }), /изменились/u);
  await catalog.setContextRuleLink({ ...streamScope, ruleId: shared.ruleId, enabled: false });
  await catalog.setContextRuleLink({ ...workspaceScope, ruleId: shared.ruleId, enabled: false });
  const currentFolder = upgraded.workspaceFolderCatalog().folders.find(item => item.id === folder.id);
  const renamed = folderCommand(upgraded, "rename", { folderId: folder.id, expectedRevision: currentFolder.revision, name: "Новое имя" }).folder;
  assert.equal(renamed.id, folder.id);
  assert.match((await preview(stream.id)).content, /Обновлённый общий текст\n<\/workspace_folder_instructions>/u);
  assert.match((await preview(neighbor.id)).content, /Обновлённый общий текст\n<\/workspace_folder_instructions>/u);
  await catalog.updateStreamDeveloperRules(stream.id, "Изменено в старом редакторе");
  await assert.rejects(catalog.updateContextOwnRules({ ...streamScope, expectedRevision: original.revision, content: "Старый черновик" }), /изменились/u);
  await catalog.updateContextOwnRules({ ...workspaceScope, expectedRevision: originalWorkspace.revision, content: "Из новой вкладки" });
  assert.equal(upgraded.workspaceDeveloperRules(workspace.id).content, "Из новой вкладки");

  folderCommand(upgraded, "move", { workspaceId: workspace.id, sourceFolderId: folder.id, target: null });
  assert.doesNotMatch((await preview(stream.id)).content, /workspace_folder_instructions|Обновлённый общий текст/u);
  const removal = upgraded.previewWorkspaceFolderDeletion(folder.id);
  folderCommand(upgraded, "remove", { folderId: folder.id, previewToken: removal.token });
  const replacement = folderCommand(upgraded, "create", { name: renamed.name }).folder;
  assert.notEqual(replacement.id, folder.id);
  assert.deepEqual(catalog.contextRuleTarget(target("folder", replacement.id)).target.links, []);
  assert.equal(catalog.contextRuleTarget(target("folder", replacement.id)).target.own, null);
  assert.throws(() => catalog.contextRuleTarget(folderScope), /не найден/u);
  assert.equal(catalog.contextSharedRule(shared.ruleId).content, "Обновлённый общий текст");
  upgraded.archiveStream(neighbor.id);
  assert.equal(catalog.contextRulesCatalog().streams.find(item => item.id === neighbor.id).archived, true);
  assert.match((await preview(neighbor.id)).content, /<workspace_instructions>/u);

  upgraded.close();
  await upgraded.load();
  assert.equal(catalog.contextSharedRule(shared.ruleId).content, "Обновлённый общий текст");
  assert.match((await preview(stream.id)).content, /Из новой вкладки[\s\S]*Изменено в старом редакторе[\s\S]*Только поток/u);

  const parent = target("folder", replacement.id);
  const auto = "builtin-auto-review";
  const release = "builtin-release-workflow";
  const team = "builtin-team-lead";
  folderCommand(upgraded, "move", { workspaceId: workspace.id, sourceFolderId: null, target: { id: replacement.id, revision: replacement.revision } });
  await catalog.setContextRuleLink({ ...streamScope, ruleId: team, enabled: true });
  await catalog.setContextRuleLink({ ...parent, ruleId: auto, enabled: true });
  await catalog.setContextRuleLink({ ...parent, ruleId: release, enabled: true });
  assert.equal(upgraded.workspace(workspace.id).settings.releaseWorkflowEnabled, true);
  assert.equal(upgraded.releaseWorkflowEnabledForThread({ provider: "codex", threadId: "first-thread" }), true);
  for (const scope of [workspaceScope, streamScope]) {
    const policies = catalog.contextRuleTarget(scope).target.policies;
    assert.ok(policies.filter(rule => [auto, release].includes(rule.id)).every(rule => rule.enabled && rule.inherited && rule.locked));
    await assert.rejects(catalog.setContextRuleLink({ ...scope, ruleId: auto, enabled: false }), /другом уровне/u);
  }
  await catalog.saveContextSharedRule({ ruleId: team, expectedRevision: 1, scope: "stream", name: "Координатор", content: "Особое правило тим-лида" });
  assert.match((await preview(stream.id)).content, /Особое правило тим-лида/u);
  await assert.rejects(catalog.saveContextSharedRule({ ruleId: team, expectedRevision: 2, scope: "all", name: "Координатор", content: "Текст" }), /нельзя/u);
  await catalog.saveContextSharedRule({ ruleId: team, expectedRevision: 2, restore: true });
  assert.equal(catalog.contextSharedRule(team).name, "Role: Team lead (TL)");
  assert.doesNotMatch((await preview(stream.id)).content, /Особое правило тим-лида/u);
  assert.equal((await preview(stream.id)).content.split(AUTO_REVIEW_DEVELOPER_RULES).length, 2);

  const scopeRuleId = "custom-scoped";
  const saved = await catalog.saveContextSharedRule({ ruleId: scopeRuleId, expectedRevision: 0, name: "Область", content: "Текст с областью" });
  assert.equal(catalog.contextSharedRule(scopeRuleId).scope, "all");
  for (const scope of [parent, streamScope]) await catalog.setContextRuleLink({ ...scope, ruleId: scopeRuleId, enabled: true });
  const desired = { ruleId: scopeRuleId, expectedRevision: saved.revision, name: "Область", content: "Текст с областью", scope: "workspace" };
  const review = await catalog.saveContextSharedRule(desired);
  assert.deepEqual(review.conflicts.map(path => path.at(-1).id), [stream.id]);
  assert.equal(catalog.contextSharedRule(scopeRuleId).scope, "all");
  const outsideStream = target("stream", other.id);
  await catalog.setContextRuleLink({ ...outsideStream, ruleId: scopeRuleId, enabled: true });
  const changed = await catalog.saveContextSharedRule({ ...desired, confirmation: review.confirmation });
  assert.deepEqual(new Set(changed.conflicts.map(path => path.at(-1).id)), new Set([stream.id, other.id]));
  await catalog.saveContextSharedRule({ ...desired, confirmation: changed.confirmation });
  assert.ok(catalog.contextRuleTarget(parent).target.links.some(rule => rule.id === scopeRuleId));
  assert.ok(!catalog.contextRuleTarget(streamScope, { includeLibrary: true }).target.links.some(rule => rule.id === scopeRuleId));
  await assert.rejects(catalog.setContextRuleLink({ ...streamScope, ruleId: scopeRuleId, enabled: true }), /недоступно/u);
  assert.match((await preview(stream.id)).content, /Текст с областью/u);
  assert.doesNotMatch((await preview(other.id)).content, /Текст с областью/u);

  const atLimit = desired.content + "Я".repeat((32 * 1024 - Buffer.byteLength(desired.content)) / 2);
  const linkOnly = { ...desired, scope: "link", expectedRevision: 2, content: atLimit + "!" };
  const disconnect = await catalog.saveContextSharedRule(linkOnly);
  assert.deepEqual(disconnect.conflicts.map(path => path.at(-1).id), [parent.scopeId]);
  assert.match((await preview(stream.id)).content, /Текст с областью/u);
  await catalog.saveContextSharedRule({ ...linkOnly, confirmation: disconnect.confirmation });
  const [requirements, specification] = CONTEXT_LINK_RULES;
  assert.deepEqual([requirements.name, specification.name], ["Task Requirements", "Task Specification"]);
  const edit = { ruleId: requirements.id, expectedRevision: 1, name: "Моя инструкция", content: "Изменённый текст инструкции" };
  await assert.rejects(catalog.saveContextSharedRule({ ...edit, scope: "all" }), /нельзя/u);
  await catalog.saveContextSharedRule(edit);
  upgraded.close();
  await upgraded.load();
  assert.equal(catalog.contextSharedRule(scopeRuleId).scope, "link");
  assert.equal(catalog.contextSharedRule(scopeRuleId).content, linkOnly.content);
  assert.equal(catalog.contextSharedRule(requirements.id).content, edit.content);
  for (const scope of [parent, workspaceScope, streamScope]) {
    const result = catalog.contextRuleTarget({ ...scope, includeLibrary: true });
    for (const ruleId of [scopeRuleId, ...CONTEXT_LINK_RULES.map(rule => rule.id)]) {
      assert.ok(![...result.rules, ...result.target.policies, ...result.target.links].some(rule => rule.id === ruleId));
      await assert.rejects(catalog.setContextRuleLink({ ...scope, ruleId, enabled: true }), /недоступно/u);
    }
  }
  assert.doesNotMatch((await preview(stream.id)).content, /Текст с областью|Изменённый текст инструкции|Read the approved requirements/u);
  await catalog.saveContextSharedRule({ ruleId: requirements.id, expectedRevision: 2, restore: true });
  assert.equal(catalog.contextSharedRule(requirements.id).content, requirements.content);
  assert.equal(catalog.contextSharedRule(requirements.id).scope, "link");
  for (const scope of ["all", "workspace", "stream"]) {
    await assert.rejects(catalog.saveContextSharedRule({ ...linkOnly, expectedRevision: 3, scope }), /32768 UTF-8 bytes/u);
  }
  const retained = catalog.contextSharedRule(scopeRuleId);
  assert.equal(retained.scope, "link");
  assert.equal(retained.revision, 3);
  assert.equal(retained.content, linkOnly.content);
  await catalog.saveContextSharedRule({ ...desired, expectedRevision: 3, content: atLimit });
  assert.ok(catalog.contextRuleTarget({ ...parent, includeLibrary: true }).rules.some(rule => rule.id === scopeRuleId));
  assert.ok(!catalog.contextRuleTarget(parent).target.links.some(rule => rule.id === scopeRuleId));

  const autoRule = catalog.contextSharedRule(auto);
  const autoStreamOnly = { ...autoRule, ruleId: auto, expectedRevision: autoRule.revision, scope: "stream" };
  const autoReviewConflicts = await catalog.saveContextSharedRule(autoStreamOnly);
  assert.deepEqual(autoReviewConflicts.conflicts.map(path => path.at(-1).id), [replacement.id, workspace.id]);
  await catalog.saveContextSharedRule({ ...autoStreamOnly, confirmation: autoReviewConflicts.confirmation });
  assert.equal(upgraded.workspace(workspace.id).settings.autoReviewEnabled, false);
  await catalog.setContextRuleLink({ ...streamScope, ruleId: auto, enabled: true });
  assert.match((await preview(stream.id)).content, /Auto-review applies when enabled/u);
  assert.doesNotMatch((await preview(neighbor.id)).content, /Auto-review applies when enabled/u);

  await upgraded.updateWorkspaceSettings(workspace.id, { ...upgraded.workspace(workspace.id).settings, workingDirectory: "D:/example" });
  await catalog.setContextRuleLink({ ...parent, ruleId: release, enabled: false });
  assert.equal(upgraded.workspace(workspace.id).settings.releaseWorkflowEnabled, false);
  assert.equal(upgraded.workspace(workspace.id).settings.workingDirectory, "D:/example");
});

test("Spec-Driven Development keeps the shared rule identity, edits and explicit links on upgrade", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-spec-development-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const store = new WorkspaceCatalogStore({ databaseFile });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  await store.load();
  const workspace = store.createWorkspace({ name: "Project" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "Work" });
  const ruleId = "f07a611d-a98d-457c-8fea-75c0c407d173";
  const target = { scopeType: "workspace", scopeId: workspace.id };
  const effective = () => store.developerRulesForStream(stream.id).workspace?.content ?? "";
  assert.equal(effective(), "");
  assert.equal(store.contextSharedRule(ruleId).name, "Spec-Driven Development");
  assert.equal(store.contextSharedRule(ruleId).predefined, true);
  assert.ok(store.contextRuleTarget({ ...target, includeLibrary: true }).rules.some(rule => rule.id === ruleId));
  store.saveContextSharedRule({ ruleId, expectedRevision: 1, name: "Local name", content: "Local text" });
  store.setContextRuleLink({ ...target, ruleId, enabled: true });
  store.close();
  await store.load();
  assert.equal(store.contextRulesCatalog().rules.filter(rule => rule.id === ruleId).length, 1);
  assert.equal(store.contextSharedRule(ruleId).name, "Local name");
  assert.equal(effective(), "Local text");
  store.saveContextSharedRule({ ruleId, expectedRevision: 2, restore: true });
  assert.equal(effective(), SPEC_DRIVEN_DEVELOPMENT.content);
  for (const instruction of CONTEXT_LINK_RULES) {
    const taskInstructions = ["builtin-task-requirements", "builtin-task-specification"];
    assert.equal(effective().includes("#/context/rule/" + instruction.id), taskInstructions.includes(instruction.id));
    assert.ok(!effective().includes(instruction.content));
  }
  const edit = { ruleId, name: "Custom", content: "Stream text", expectedRevision: 3, scope: "stream" };
  const pending = store.saveContextSharedRule(edit);
  assert.equal(pending.conflicts.length, 1);
  assert.equal(effective(), SPEC_DRIVEN_DEVELOPMENT.content);
  store.saveContextSharedRule({ ...edit, confirmation: pending.confirmation });
  assert.equal(effective(), "");
  assert.ok(!store.contextRuleTarget(target).target.links.some(rule => rule.id === ruleId));
  store.setContextRuleLink({ scopeType: "stream", scopeId: stream.id, ruleId, enabled: true });
  assert.equal(store.developerRulesForStream(stream.id).stream.content, "Stream text");
});

test("legacy unmarked defaults refresh once, retaining links and later manual changes", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-role-names-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const store = new WorkspaceCatalogStore({ databaseFile });
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const manager = "builtin-release-manager";
  const lead = "builtin-team-lead";
  await store.load();
  const workspace = store.createWorkspace({ name: "Проект" });
  const stream = store.createStream({ workspaceId: workspace.id, name: "Релиз" });
  const scope = { scopeType: "stream", scopeId: stream.id };
  store.setContextRuleLink({ ...scope, ruleId: manager, enabled: true });
  store.close();

  const legacy = new DatabaseSync(databaseFile);
  legacy.exec(`
    ALTER TABLE hub_context_shared_rules DROP COLUMN manually_modified;
    UPDATE hub_context_shared_rules SET name='Релиз-менеджер', revision=4, content='Свой текст'
      WHERE id='builtin-release-manager';
    UPDATE hub_context_shared_rules SET name='Координатор', revision=3 WHERE id='builtin-team-lead';
  `);
  legacy.close();

  await store.load();
  const migrated = store.contextSharedRule(manager);
  assert.equal(migrated.name, "Role: Release manager (RM)");
  assert.equal(migrated.content, PREDEFINED_CONTEXT_RULES.find(rule => rule.id === manager).content);
  assert.equal(migrated.revision, 5);
  assert.equal(store.contextSharedRule(lead).name, "Role: Team lead (TL)");
  assert.equal(store.contextSharedRule(lead).revision, 4);
  assert.equal(store.contextRuleTarget(scope).target.policies.find(rule => rule.id === manager).enabled, true);

  store.saveContextSharedRule({ ruleId: manager, expectedRevision: 5, name: "Релиз-менеджер", content: migrated.content });
  store.close();
  await store.load();
  assert.equal(store.contextSharedRule(manager).name, "Релиз-менеджер");
  assert.equal(store.contextSharedRule(lead).revision, 4);
});

test("default refresh follows manual edits and explicit restore independently of connections", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-rule-refresh-"));
  const databaseFile = path.join(root, "journal.sqlite");
  const store = new WorkspaceCatalogStore({ databaseFile });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  await store.load();
  const workspace = store.createWorkspace({ name: "Project" });
  const target = { scopeType: "workspace", scopeId: workspace.id };
  const id = SPEC_DRIVEN_DEVELOPMENT.id;
  const get = () => store.contextSharedRule(id);
  const save = patch => store.saveContextSharedRule({ ruleId: id, expectedRevision: get().revision,
    name: get().name, content: get().content, ...patch });
  const reopen = async () => { store.close(); await store.load(); };
  const oldPackage = async () => {
    store.close();
    const db = new DatabaseSync(databaseFile);
    try {
      db.prepare("UPDATE hub_context_shared_rules SET content=?, scope='workspace' WHERE id=?")
        .run("Earlier package", id);
    } finally { db.close(); }
    await store.load();
  };
  store.saveContextSharedRule({ ruleId: "custom", name: "Custom", content: "Own text", expectedRevision: 0 });
  store.setContextRuleLink({ ...target, ruleId: id, enabled: true });
  save({});
  await oldPackage();
  assert.equal(get().content, SPEC_DRIVEN_DEVELOPMENT.content);
  assert.equal(get().scope, "all");
  assert.equal(get().revision, 2);
  assert.equal(store.contextRuleTarget(target).target.links.some(rule => rule.id === id), true);
  assert.throws(() => store.saveContextSharedRule({ ruleId: id, expectedRevision: 1, restore: true }), /изменились/u);
  for (const patch of [{ name: "Personal" }, { content: "My text" }, { scope: "workspace" }]) {
    save(patch);
    const edited = get();
    store.setContextRuleLink({ ...target, ruleId: id, enabled: false });
    store.setContextRuleLink({ ...target, ruleId: id, enabled: true });
    await reopen();
    assert.deepEqual(get(), edited);
    save({ restore: true });
    await oldPackage();
    assert.equal(get().revision, edited.revision + 2);
    assert.equal(get().content, SPEC_DRIVEN_DEVELOPMENT.content);
  }
  save({ content: "Personal" });
  save({ content: SPEC_DRIVEN_DEVELOPMENT.content });
  const before = get().revision;
  save({ restore: true });
  assert.equal(get().revision, before + 1);
  await oldPackage();
  assert.equal(get().content, SPEC_DRIVEN_DEVELOPMENT.content);
  assert.equal(store.contextSharedRule("custom").content, "Own text");
  assert.equal(store.contextSharedRule("custom").revision, 1);
});
