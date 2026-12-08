import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";



async function guardedWorkflowApi() {
  const base = await readFile(new URL(
    "../../assets/web-app/workspace-task-workflow.js",
    import.meta.url,
  ), "utf8");
  const guard = await readFile(new URL(
    "../../assets/web-app/workspace-task-primary-guard.js",
    import.meta.url,
  ), "utf8");
  const window = {};
  vm.runInNewContext(`${base}\n${guard}`, { window });
  return window.AgentHubWorkspaceTaskWorkflow;
}



test("web shell loads the primary guard after the current release tooltip", async () => {
  const html = await readFile(new URL("../../assets/web-app/index.html", import.meta.url), "utf8");
  const workflowIndex = html.indexOf("/workspace-task-workflow.js");
  const guardIndex = html.indexOf("/workspace-task-primary-guard.js");
  assert.ok(workflowIndex >= 0);
  assert.ok(guardIndex > workflowIndex);
});

test("release guard names the protected operations in the visible tooltip", async () => {
  const workflow = await guardedWorkflowApi();
  let rendered;
  const container = {
    ownerDocument: { createElement: () => ({ textContent: "" }) },
    replaceChildren: (...children) => { rendered = children; },
  };
  assert.equal(workflow.renderTooltip(container), true);
  assert.ok(rendered.some((node) => /claim, Integrate и Accept[^\n]+HEAD, индекс и рабочие файлы/u.test(node.textContent)));
});

test("release guard preserves independent auto-review tooltip rendering", async () => {
  const workflow = await guardedWorkflowApi();
  let rendered;
  const container = {
    ownerDocument: { createElement: () => ({ textContent: "" }) },
    replaceChildren: (...children) => { rendered = children; },
  };
  assert.equal(workflow.renderAutoReviewTooltip(container), true);
  assert.deepEqual(rendered.map((node) => node.textContent), Array.from(workflow.autoReviewTooltip));
  const help = rendered.map((node) => node.textContent).join("\n");
  assert.match(help, /напрямую/u);
  assert.match(help, /того же провайдера.*моделью Astra исключаются/u);
  assert.match(help, /OpenCode с моделью OpenAI и Codex.*OpenAI/u);
  assert.match(help, /только если пользователь прямо назвал этот поток/u);
  assert.match(help, /доступность потока и выбор тим-лида не отменяют/iu);
});
