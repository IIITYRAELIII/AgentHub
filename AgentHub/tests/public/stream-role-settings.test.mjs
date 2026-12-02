import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

async function roleSettingsApi() {
  const source = await readFile(
    new URL("../../assets/web-app/stream-role-settings.js", import.meta.url),
    "utf8",
  );
  const window = {};
  vm.runInNewContext(source, { window });
  return window.AgentHubStreamRoleSettings;
}

test("Stream Task acceptance is an independent persisted boolean", async () => {
  const settings = await roleSettingsApi();

  assert.equal(settings.taskAcceptanceEnabled({ releaseManager: true }), true);
  assert.equal(settings.taskAcceptanceEnabled({ releaseManager: false }), false);
  assert.equal(settings.taskAcceptanceEnabled({ releaseRole: "releaseManager" }), false);
  assert.deepEqual(
    { ...settings.withTaskAcceptance({ provider: "codex", model: "gpt-5.6" }, true) },
    { provider: "codex", model: "gpt-5.6", releaseManager: true },
  );
  assert.deepEqual(
    { ...settings.withTaskAcceptance({ provider: "claude", releaseManager: true }, false) },
    { provider: "claude", releaseManager: false },
  );
});

test("Stream Team Lead is an independent persisted boolean", async () => {
  const settings = await roleSettingsApi();

  assert.equal(settings.teamLeadEnabled({ teamLead: true }), true);
  assert.equal(settings.teamLeadEnabled({ teamLead: false }), false);
  assert.equal(settings.teamLeadEnabled({ role: "team-lead" }), false);
  assert.deepEqual(
    { ...settings.withTeamLead({ provider: "codex", releaseManager: true }, true) },
    { provider: "codex", releaseManager: true, teamLead: true },
  );
  assert.deepEqual(
    { ...settings.withTeamLead({ provider: "claude", teamLead: true }, false) },
    { provider: "claude", teamLead: false },
  );
});

test("Stream Team Lead tooltip replaces stale paragraphs without duplication", async () => {
  const settings = await roleSettingsApi();

  let children = [{ textContent: "Stale tooltip" }];
  const container = {
    ownerDocument: {
      createElement: (tagName) => ({ tagName, textContent: "" }),
    },
    replaceChildren: (...values) => { children = values; },
  };
  assert.ok(settings.teamLeadTooltip.length > 0);
  assert.equal(settings.renderTeamLeadTooltip(container), true);
  assert.deepEqual(children.map((item) => item.textContent), [...settings.teamLeadTooltip]);
  assert.ok(children.every((item) => item.tagName === "p"));
  const help = children.map((item) => item.textContent).join("\n");
  assert.match(help, /сам только по прямому поручению пользователя/u);
  assert.match(help, /Не пересылай обычные запросы на ревью, замечания и исправления/u);
  assert.match(help, /недоступен[^\n]+замену[^\n]+открытые замечания/u);
  assert.match(help, /ограничения провайдера и модели[^\n]+только если пользователь прямо назвал поток/iu);
  assert.equal(settings.renderTeamLeadTooltip(container), true);
  assert.deepEqual(children.map((item) => item.textContent), [...settings.teamLeadTooltip]);
});
