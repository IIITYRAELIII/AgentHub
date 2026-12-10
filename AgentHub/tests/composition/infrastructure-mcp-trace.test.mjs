import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { measureStartupBeforeTrace } from "../../src/composition/command-trace-composition.mjs";
import { importCompositionWithPorts } from "../helpers/composition-ports.fixture.mjs";

test("actual infrastructure forwards the MCP recorder and keeps the early startup timings", async (t) => {
  const noop = () => {};
  class Inert {
    instanceToken = "fixture"; deviceId = "fixture"; label = ""; legacyDeviceIds = [];
    async acquire() {} async release() {} async prepare() { return {}; } async load() {} async loadGuide() {}
    hierarchy() { return []; } runMutation(fn) { return fn(); } runtimeHomeId() { return "fixture"; }
    meta() { return null; }
    async setLabel() {} async adoptDeviceIds() { return { migrated: 0 }; }
    diagnostics() { return {}; } async recoverPendingTriage() {} task() { return null; }
    updateWorkflowStatus() {} recover() {}
  }
  class GitWorkspace extends Inert {
    async reconcile() { return { repositories: [] }; }
    diagnostics() { return { repositories: [] }; }
  }
  // Execute the real infrastructure factory; direct startup ports stay inert.
  // No source parsing, actual Hub startup, process, provider, listener or SQLite.
  const modules = {
    "node:fs/promises": { access: async () => {}, mkdir: async () => {},
      readFile: async () => "[utilities]\nparticipantlogin = fixture-owner\n" },
    "../application/run-journal-service.mjs": { RunJournalService: Inert },
    "../infrastructure/process/claim-custody-runtime.mjs": { createClaimCustodyRuntime: () => ({}) },
    "../infrastructure/process/task-operation-timing.mjs": { measureTaskOperation: async (_stage, fn) => fn() },
    "../application/task-lifecycle-service.mjs": { TaskLifecycleService: Inert },
    "../application/work-log-usage-store.mjs": { createWorkLogUsageStore: async () => new Inert() },
    "../application/task-board-service.mjs": { TaskBoardService: Inert },
    "../application/task-composition-plan-service.mjs": { TaskCompositionPlanService: Inert },
    "../application/task-integration-service.mjs": { TaskIntegrationService: Inert },
    "../application/stream-handoff-service.mjs": { StreamHandoffService: Inert },
    "../infrastructure/filesystem/agent-hub-package.mjs": { AGENT_HUB_VERSION: "2.0.2" },
    "../infrastructure/filesystem/config.mjs": { samePath: (a, b) => a === b },
    "../infrastructure/filesystem/task-git-workspace.mjs": { TaskGitWorkspaceService: GitWorkspace },
    "../infrastructure/filesystem/task-integration-git.mjs": { TaskIntegrationGitService: GitWorkspace },
    "../infrastructure/media/attachment-thumbnail-service.mjs": { AttachmentThumbnailService: Inert },
    "../infrastructure/persistence/pre-turn-instruction-store.mjs": { PreTurnInstructionStore: Inert },
    "../infrastructure/persistence/rotating-log.mjs": { installRotatingConsole: noop },
    "../infrastructure/persistence/task-operation-timing-log.mjs": { createTaskOperationTimingLogRecorder: () => Object.assign(noop, { restore: async () => {} }) },
    "../infrastructure/persistence/shared-sqlite-recovery.mjs": { SharedSqliteRecoveryCoordinator: Inert },
    "../infrastructure/persistence/trusted-device-store.mjs": { TrustedDeviceStore: Inert },
    "../infrastructure/persistence/workspace-catalog-store.mjs": { WorkspaceCatalogStore: Inert },
    "../infrastructure/persistence/task-board-store.mjs": { TaskBoardStore: Inert },
    "../infrastructure/persistence/usage-sync-identity-store.mjs": { UsageSyncIdentityStore: Inert },
    "../infrastructure/persistence/usage-sync-remote-config-store.mjs": { UsageSyncRemoteConfigStore: Inert },
    "../infrastructure/process/instance-lock.mjs": { SingleInstanceGuard: Inert },
    "../application/runtime-health.mjs": { agentHubRuntimeHealth: {
      setDiagnosticSource: noop, begin: noop, startOperation: noop, completeOperation: noop, failOperation: noop,
    } },
    "../interfaces/web/local-web-auth.mjs": { ensureLocalWebSecret: async () => "synthetic" },
    "../interfaces/web/trusted-device-access.mjs": { TrustedDeviceRegistry: Inert },
    "../providers/codex/codex-rollout-context.mjs": { CodexRolloutContextSanitizer: Inert },
    "../providers/codex/codex-spark-task-classifier.mjs": { CodexSparkTaskClassifier: Inert, ensureDashBotStream: () => ({ id: "fixture" }) },
    "../providers/codex/codex-terra-voice-transcriber.mjs": { CodexTerraVoiceTranscriber: Inert, ensureDashBotTerraStream: () => ({ id: "fixture" }) },
    "../infrastructure/diagnostics/sentry-diagnostics.mjs": { sentryDiagnostics: { configure: noop, captureException: noop } },
    "./persistence-mutation-composition.mjs": { createPersistenceMutationCapabilities: ({ rawWorkspaceCatalogStore, rawTaskBoardStore }) => ({
      workspaceCatalogStore: rawWorkspaceCatalogStore, taskBoardStore: rawTaskBoardStore,
    }) },
    "../interfaces/mcp/hub-mcp-server.mjs": { HubMcpServer: Inert },
  };
  let mcpOptions, miniAppOptions;
  const spans = [];
  const reached = new Error("owned trace publication boundary");
  const trace = {
    recordBestEffort(span) { assert.equal(this, trace); spans.push(span); return true; },
  };
  let closed = 0;
  const mcpSpan = { commandId: "task:original:7:operation.progress", stage: "task-event-intake", outcome: "started" };
  const miniAppSpan = { commandId: "existing-mini-app", stage: "intake", outcome: "started" };
  modules["../runtime/work-log-usage-sync-worker-client.mjs"] = { WorkLogUsageSyncWorkerStore: class extends Inert {
    setTraceService(sink) {
      assert.equal(sink, trace);
      throw reached;
    }
  } };
  modules["../application/hub-mcp-service.mjs"] = { HubMcpService: class {
    constructor(options) {
      mcpOptions = options;
      assert.equal(typeof options.recordCommandTrace, "function");
      assert.equal(options.recordCommandTrace(mcpSpan), false, "the existing sink is not initialized yet");
    }
  } };
  modules["../interfaces/web/mini-app-server.mjs"] = { MiniAppServer: class {
    constructor(options) { miniAppOptions = options; }
    async start() {}
    configureRuntime(options) { miniAppOptions = options; }
    async close() {}
  } };
  modules["./command-trace-composition.mjs"] = {
    measureStartupBeforeTrace: (stage, fn, options) => measureStartupBeforeTrace(stage, fn, {
      ...options, logger: { info: noop },
    }),
    createCommandTraceComposition: () => ({ service: trace,
      initialize: async () => {
        assert.equal(mcpOptions.recordCommandTrace(mcpSpan), true);
        assert.equal(miniAppOptions.recordCommandTrace(miniAppSpan), true, "the existing MiniApp recorder still works");
        assert.equal(spans[0], mcpSpan, "forward the original span unchanged to the existing sink");
        assert.equal(spans[1], miniAppSpan);
      }, close: async () => { closed += 1; },
    }),
  };
  const { createHubInfrastructure } = await importCompositionWithPorts(
    new URL("../../src/composition/infrastructure-composition.mjs", import.meta.url), modules);
  const root = await mkdtemp(path.join(tmpdir(), "hub-startup-mcp-trace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(createHubInfrastructure({
    config: { dataDir: root + "/data", projectRoot: root, diagnostics: { sentry: {} },
      taskBoard: { triageEnabled: false }, miniApp: { enabled: true, quickTunnel: { enabled: false }, fileTransfer: { enabled: false } },
      allowedUserIds: new Set(), projects: [], components: {},
    }, agentHubRoot: root, runtimeCommandRoot: root, journalDatabaseFile: root + "/journal.sqlite",
    startupTraceId: "original-startup",
    instanceLockFile: root + "/instance.lock", stateFile: root + "/state.json", globalWorkLogProjectRoots: [],
  }), error => error === reached);
  assert.deepEqual(spans.slice(0, 2), [mcpSpan, miniAppSpan]);
  for (const stage of ["hub-mcp-compose", "local-web-configure", "state-directory", "command-trace-compose"]) {
    const records = spans.filter(span => span.stage === "startup-" + stage);
    assert.deepEqual(records.map(span => span.outcome), ["started", "succeeded"]);
    assert.ok(records.every(span => span.commandId === "startup:original-startup"
      && span.metadata.bufferedUntilTraceReady === true));
    assert.equal(records[0].metadata.operationSpanId, records[1].spanId);
  }
  assert.equal(closed, 1, "the owned trace fixture is drained at the sentinel boundary");
});
