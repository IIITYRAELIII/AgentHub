import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";


async function workflowApi() {
  const source = await readFile(
    new URL("../../assets/web-app/workspace-task-workflow.js", import.meta.url),
    "utf8",
  );
  const window = {};
  vm.runInNewContext(source, { window });
  return window.AgentHubWorkspaceTaskWorkflow;
}


test("Task workflow renders every rule as a visible tooltip paragraph", async () => {
  const workflow = await workflowApi();
  let children = [{ textContent: "Stale tooltip" }];
  const container = {
    ownerDocument: {
      createElement: (tagName) => ({ tagName, textContent: "" }),
    },
    replaceChildren: (...values) => { children = values; },
  };
  assert.ok(workflow.tooltip.length > 0);
  assert.equal(workflow.renderTooltip(container), true);
  assert.deepEqual(children.map((item) => item.textContent), [...workflow.tooltip]);
  assert.ok(children.every((item) => item.tagName === "p"));
  const help = children.map(item => item.textContent).join("\n");
  assert.match(help, /Integrate[^.]+dev[^.]+Test/u);
  assert.match(help, /Accept[^.]+PreRelease[^.]+Await/u);
  assert.match(help, /WIP\/.*data\/task-artifacts\/.*README\.md/u);
  assert.match(help, /закрыть вручную через Close в любое время/u);
  assert.match(help, /закрывает вошедшие в релиз задачи после выпуска/u);
  assert.match(help, /При любом Close Hub удаляет рабочую папку целиком и ветку задачи/u);
  assert.match(help, /Если Workspace требует публикацию, сначала подтверди её и сверь опубликованные файлы с проверенной установленной версией\. Затем переведи вошедшие задачи в Done и закрой их\./u);
  assert.match(help, /один репозиторий[^\n]+git worktree/u);
  assert.match(help, /закреплённого SHA PreRelease[^.]+worktree/u);
  assert.equal(workflow.renderTooltip(container), true);
  assert.deepEqual(children.map((item) => item.textContent), [...workflow.tooltip]);
});
