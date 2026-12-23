import { PREDEFINED_CONTEXT_RULES } from "../domain/workspace-task-workflow.mjs";
import { withRuleDelta } from "../domain/context-rule-task.mjs";

// Same numeric IIITYRAELIII/AgentHub owner as the source publication baseline.
const repositoryOwnerId = 95281881;

export async function isRuleMaintainer(githubAccount) {
  const session = await githubAccount?.snapshot();
  return session?.status === "connected" && session.account?.id === repositoryOwnerId;
}

function fieldDelta(label, original, saved) {
  if (original === saved) return "";
  const before = original.split("\n");
  const after = saved.split("\n");
  // Only the short packaged baseline determines the number of rows. Match unchanged
  // lines between edits so two distant changes don't copy the entire rule.
  const lengths = Array.from({ length: before.length + 1 }, () => new Uint16Array(after.length + 1));
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      lengths[i][j] = before[i] === after[j] ? 1 + lengths[i + 1][j + 1]
        : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const range = (start, end) => `${start + Number(end > start)},${end - start}`;
  const lines = [label, "```diff"];
  let i = 0, j = 0;
  while (i < before.length || j < after.length) {
    if (before[i] === after[j]) { i++; j++; continue; }
    const left = i, right = j;
    while (before[i] !== after[j]) {
      if (j === after.length || (i < before.length && lengths[i + 1][j] >= lengths[i][j + 1])) i++;
      else j++;
    }
    lines.push(`@@ -${range(left, i)} +${range(right, j)} @@`);
    for (let k = left; k < i; k++) lines.push("-" + before[k]);
    for (let k = right; k < j; k++) lines.push("+" + after[k]);
  }
  return [...lines, "```"].join("\n");
}

export function ruleChangesTask(catalog) {
  const targets = catalog.contextRulesCatalog().workspaces.filter(item => !item.archived && item.name.toLowerCase() === "agent hub");
  if (targets.length !== 1) throw new Error("Не удалось однозначно определить активный Workspace Agent HUB.");
  const changes = [];
  for (const original of PREDEFINED_CONTEXT_RULES) {
    const saved = catalog.contextSharedRule(original.id);
    const delta = [fieldDelta("Название", original.name, saved.name), fieldDelta("Текст", original.content, saved.content),
      fieldDelta("Область подключения", original.scope, saved.scope)].filter(Boolean);
    if (delta.length) changes.push([`## ${original.name} (${original.id})`, ...delta].join("\n\n"));
  }
  const ruleDelta = changes.join("\n\n").replace(/\r\n?/gu, "\n");
  const intro = "Обновить предопределённые правила\n\nПеренести сохранённые изменения во встроенные правила Agent Hub.";
  return {
    workspaceId: targets[0].id,
    ruleDelta,
    text: withRuleDelta(intro, ruleDelta).description,
  };
}
