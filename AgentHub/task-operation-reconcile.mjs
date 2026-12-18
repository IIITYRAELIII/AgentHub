import path from "node:path";
import { readFile } from "node:fs/promises";

import { TaskBoardService } from "./src/application/task-board-service.mjs";
import { TaskLifecycleService } from "./src/application/task-lifecycle-service.mjs";
import { TaskOperationReconciliationService } from "./src/application/task-operation-reconciliation-service.mjs";
import { TaskCompositionPlanService } from "./src/application/task-composition-plan-service.mjs";
import { TaskIntegrationService } from "./src/application/task-integration-service.mjs";
import { createPersistenceMutationCapabilities } from "./src/composition/persistence-mutation-composition.mjs";
import { loadConfig } from "./src/infrastructure/filesystem/config.mjs";
import { TaskIntegrationGitService } from "./src/infrastructure/filesystem/task-integration-git.mjs";
import { TaskGitWorkspaceService } from "./src/infrastructure/filesystem/task-git-workspace.mjs";
import { integrationVariableAdvisory } from "./src/infrastructure/filesystem/integration-variable-advisory.mjs";
import { readPublicationState } from "./src/infrastructure/persistence/publication-state.mjs";
import { openTaskOperationReconciliationStores } from "./src/interfaces/cli/task-operation-reconciliation-runtime.mjs";

function options(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (!name.startsWith("--")) throw new Error(`Unexpected argument: ${name}`);
    if (name === "--confirm-system-restart") {
      result.confirm = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${name}`);
    result[name.slice(2)] = value;
    index += 1;
  }
  return result;
}

const input = options(process.argv.slice(2));
if (input["read-arguments"]) {
  const { openTaskAwaitCutoverRuntime } = await import("./task-await-cutover.mjs");
  const command = JSON.parse(await readFile(path.resolve(input["read-arguments"]), "utf8"));
  if (command.context_token != null) throw new Error("Readback arguments must not contain a context capability");
  const runtime = await openTaskAwaitCutoverRuntime();
  try {
    const token = runtime.service.contextToken({ provider: input.provider, threadId: input.thread, streamId: input.stream });
    const result = await runtime.service.call("hub_task_operation_get", { ...command, context_token: token });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally { runtime.close(); }
} else if (input["cancel-arguments"] || input["reconcile-arguments"] || (input.operation && input.provider)) {
  const { openTaskAwaitCutoverRuntime } = await import("./task-await-cutover.mjs");
  const { createClaimCustodyRuntime } = await import("./src/infrastructure/process/claim-custody-runtime.mjs");
  const reconcile = !input["cancel-arguments"];
  const argumentsFile = input[reconcile ? "reconcile-arguments" : "cancel-arguments"];
  const command = argumentsFile ? JSON.parse(await readFile(path.resolve(argumentsFile), "utf8"))
    : { operation_request_id: input.operation };
  if (command.context_token != null) throw new Error("Operation arguments must not contain a context capability");
  const runtime = await openTaskAwaitCutoverRuntime();
  try {
    runtime.service.taskOperationInterruption.runtime = createClaimCustodyRuntime({ dataDir: runtime.config.dataDir });
    const token = runtime.service.contextToken({ provider: input.provider, threadId: input.thread, streamId: input.stream });
    const result = await runtime.service.call(reconcile ? "hub_task_operation_reconcile" : "hub_task_operation_cancel", { ...command, context_token: token });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally { runtime.close(); }
} else {
const config = await loadConfig();
const databaseFile = path.join(config.dataDir, "journal.sqlite");
const {
  workspaceCatalogStore: rawWorkspaceCatalogStore,
  taskBoardStore: rawTaskBoardStore,
} = await openTaskOperationReconciliationStores({ databaseFile });
try {
  const { workspaceCatalogStore, taskBoardStore } = createPersistenceMutationCapabilities({
    rawWorkspaceCatalogStore,
    rawTaskBoardStore,
  });
  const taskBoard = new TaskBoardService({
    store: taskBoardStore,
    workspaceCatalog: workspaceCatalogStore,
    classify: null,
    autoPlaceConfidence: config.taskBoard.autoPlaceConfidence,
    recordEvent: (event) => workspaceCatalogStore.recordWorkspaceEvent(event),
  });
  const taskGitWorkspaces = new TaskGitWorkspaceService({ dataDir: config.dataDir });
  const releaseGitWorkspaces = new TaskIntegrationGitService({ dataDir: config.dataDir,
    readAcceptedAwaitOutcome: id => taskBoardStore.lifecycleOutcome(id) });
  const releasePlanner = new TaskCompositionPlanService({ taskBoard, taskGitWorkspaces });
  const releasePreflight = new TaskIntegrationService({
    releasePlanner,
    taskGitWorkspaces,
    releaseGitWorkspaces,
    readPublicationState,
  });
  const taskLifecycle = new TaskLifecycleService({
    integrationVariableAdvisory,
    taskBoard,
    workspaceCatalog: workspaceCatalogStore,
    taskGitWorkspaces,
    releasePreflight,
  });
  const reconciliation = new TaskOperationReconciliationService({
    workspaceCatalog: workspaceCatalogStore,
    taskBoard,
    taskLifecycle,
  });
  const result = await reconciliation.reconcileUnknownWorkflow({
    workspaceId: input.workspace,
    taskId: input.task,
    operationRequestId: input.operation,
    projectRoot: input.repository,
    guardId: input.guard,
    proofKind: "system-restart-after-guard",
    proofSummary: input.summary,
    expectedTaskRevision: input["expected-task-revision"],
    expectedWorkflowStatus: input["expected-workflow-status"],
    selectedBundlePath: input["selected-proof-bundle-path"],
    selectedBundleSha256: input["selected-proof-bundle-sha256"],
    selectedProofCommit: input["selected-proof-commit"],
    selectedPreviewRequestId: input["selected-preview-request-id"],
    expectedSelectedPreviewHash: input["expected-selected-preview-hash"],
    selectedPublishedResolution: input["selected-published-resolution"]
      ? JSON.parse(await readFile(path.resolve(input["selected-published-resolution"]), "utf8")) : null,
    selectedAbsorptionHandoff: input["selected-absorption-handoff"]
      ? JSON.parse(await readFile(path.resolve(input["selected-absorption-handoff"]), "utf8")) : null,
    cutoverSourceCommit: input["cutover-source-commit"],
    cutoverProjectorSha256: input["cutover-projector-sha256"],
    cutoverSourceTaskId: input["cutover-source-task"],
    cutoverSourceTaskRevision: input["cutover-source-task-revision"],
    confirmed: input.confirm === true,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.resolved) process.exitCode = 2;
} finally {
  rawTaskBoardStore.close();
  rawWorkspaceCatalogStore.close();
}

}
