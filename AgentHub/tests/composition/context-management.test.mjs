import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createWorkspaceCatalogMutationOwner } from "../../src/application/sqlite-mutation-owner.mjs";
import { previewHubDeveloperInstructions, resolveHubDeveloperInstructions,
  resolveOpenCodeSystemInstructions } from "../../src/composition/hub-developer-instructions-composition.mjs";
import { AUTO_REVIEW_DEVELOPER_RULES } from "../../src/domain/workspace-task-workflow.mjs";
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
  assert.deepEqual(catalog.contextRulesCatalog().rules, []);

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
});
