import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { preparedThumbnailPython } from "../runtime/required-python-dependencies.mjs";

import { RunJournalService } from "../application/run-journal-service.mjs";
import { journalProjectFromWorkingDirectory } from "../domain/journal-project-routing.mjs";
import { createClaimCustodyRuntime } from "../infrastructure/process/claim-custody-runtime.mjs";
import { HubMcpService } from "../application/hub-mcp-service.mjs";
import { CodexEmbeddedBrowser } from "../providers/codex/codex-embedded-browser.mjs";
import { createBrowserMcpLocalEntry } from "../infrastructure/process/browser-mcp-local-entry.mjs";
import { chromiumAppSession } from "../infrastructure/process/open-chromium-app.mjs";
import { chromiumWindowClient } from "../infrastructure/process/chromium-window-owner.mjs";
import { measureTaskOperation } from "../infrastructure/process/task-operation-timing.mjs";
import { TaskLifecycleService } from "../application/task-lifecycle-service.mjs";
import { integrationVariableAdvisory } from "../infrastructure/filesystem/integration-variable-advisory.mjs";
import { McpAdmissionCoordinator } from "../application/mcp-admission-coordinator.mjs";
import { TurnEndNotificationRegistry } from "../application/turn-end-notifications.mjs";
import { createWorkLogUsageStore } from "../application/work-log-usage-store.mjs";
import { TerminalProjectionReader } from "../infrastructure/persistence/terminal-projection-reader.mjs";
import { TaskBoardService } from "../application/task-board-service.mjs";
import { TaskCompositionPlanService } from "../application/task-composition-plan-service.mjs";
import { TaskIntegrationService } from "../application/task-integration-service.mjs";
import { DASHBOT_STREAM_META_KEY } from "../domain/task-board-task.mjs";
import { StreamHandoffService } from "../application/stream-handoff-service.mjs";
import { AGENT_HUB_VERSION } from "../infrastructure/filesystem/agent-hub-package.mjs";
import { samePath } from "../infrastructure/filesystem/config.mjs";
import { FileTransferService } from "../infrastructure/filesystem/file-transfer-service.mjs";
import { TaskGitWorkspaceService } from "../infrastructure/filesystem/task-git-workspace.mjs";
import { TaskIntegrationGitService } from "../infrastructure/filesystem/task-integration-git.mjs";
import { AttachmentThumbnailService } from "../infrastructure/media/attachment-thumbnail-service.mjs";
import { runtimeLayout, runtimeReleaseDirectory } from "../infrastructure/filesystem/runtime-layout.mjs";
import { UsdRubRateStore } from "../infrastructure/network/exchange-rate.mjs";
import { migrateMessageBindings } from "../infrastructure/persistence/message-bindings.mjs";
import { RateLimitHistoryStore } from "../infrastructure/persistence/rate-limit-history.mjs";
import { ProviderTurnTelemetryStore } from "../infrastructure/persistence/provider-turn-telemetry-store.mjs";
import { FileTransferStore } from "../infrastructure/persistence/file-transfer-store.mjs";
import { PreTurnInstructionStore } from "../infrastructure/persistence/pre-turn-instruction-store.mjs";
import { installRotatingConsole } from "../infrastructure/persistence/rotating-log.mjs";
import { createTaskOperationTimingLogRecorder } from "../infrastructure/persistence/task-operation-timing-log.mjs";
import { RuntimeStateStore } from "../infrastructure/persistence/runtime-state-store.mjs";
import { SharedSqliteRecoveryCoordinator } from "../infrastructure/persistence/shared-sqlite-recovery.mjs";
import { TaskReadStateStore } from "../infrastructure/persistence/task-read-state-store.mjs";
import { TrustedDeviceStore } from "../infrastructure/persistence/trusted-device-store.mjs";
import { WorkspaceCatalogStore } from "../infrastructure/persistence/workspace-catalog-store.mjs";
import { TaskBoardStore } from "../infrastructure/persistence/task-board-store.mjs";
import { WorkLogUsageRepository } from "../infrastructure/persistence/work-log-usage-repository.mjs";
import { WorkLogUsageSyncWorkerStore } from "../runtime/work-log-usage-sync-worker-client.mjs";
import { UsageSyncIdentityStore } from "../infrastructure/persistence/usage-sync-identity-store.mjs";
import { UsageSyncRemoteConfigStore } from "../infrastructure/persistence/usage-sync-remote-config-store.mjs";
import { defaultUsageSyncServerUrl } from "../domain/default-usage-sync-server.mjs";
import { SingleInstanceGuard } from "../infrastructure/process/instance-lock.mjs";
import { captureProcess } from "../infrastructure/process/process-capture.mjs";
import { RuntimeCommandServer } from "../infrastructure/process/runtime-command.mjs";
import { copyWindowsFileObject, revealWindowsFile } from "../infrastructure/process/windows-file-clipboard.mjs";
import { MiniAppServer } from "../interfaces/web/mini-app-server.mjs";
import { HubMcpServer } from "../interfaces/mcp/hub-mcp-server.mjs";
import { agentHubRuntimeHealth } from "../application/runtime-health.mjs";
import { AGENT_HUB_STARTUP_OPERATIONS } from "../application/agent-hub-startup-coordinator.mjs";
import { ensureLocalWebSecret } from "../interfaces/web/local-web-auth.mjs";
import { TrustedDeviceRegistry } from "../interfaces/web/trusted-device-access.mjs";
import { CodexRolloutContextSanitizer } from "../providers/codex/codex-rollout-context.mjs";
import { CodexSparkTaskClassifier, ensureDashBotStream } from "../providers/codex/codex-spark-task-classifier.mjs";
import { CodexTerraVoiceTranscriber, ensureDashBotTerraStream } from "../providers/codex/codex-terra-voice-transcriber.mjs";
import { RuntimeNotificationController } from "../runtime/runtime-notification-controller.mjs";
import { sentryDiagnostics } from "../infrastructure/diagnostics/sentry-diagnostics.mjs";
import { readPublicationState } from "../infrastructure/persistence/publication-state.mjs";
import { createCommandTraceComposition, measureStartupBeforeTrace } from "./command-trace-composition.mjs";
import { createPersistenceMutationCapabilities } from "./persistence-mutation-composition.mjs";
import { GitHubAccountService } from "../application/github-account-service.mjs";
import { prepareGitHubAgentTools } from "../infrastructure/process/github-agent-tools.mjs";
import { withoutGithubAccountEnvironment } from "../infrastructure/filesystem/github-git-profile.mjs";

const execFileAsync = promisify(execFile);
const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u;

function runtimeAssetBundleProvider(runtimeRoot) {
  const layout = runtimeLayout(runtimeRoot);
  return async () => {
    const pointer = JSON.parse(await readFile(layout.currentFile, "utf8"));
    const id = String(pointer.current ?? "").trim();
    const releaseRoot = runtimeReleaseDirectory(runtimeRoot, id);
    return {
      id,
      assetsDirectory: path.join(releaseRoot, "assets", "web-app"),
      workLogCssFile: path.join(releaseRoot, "work-log.css"),
    };
  };
}

export async function recoverTaskBoardStartup(taskBoard) {
  try {
    return await taskBoard.recoverPendingTriage();
  } catch (error) {
    throw new Error("Task triage startup recovery failed", { cause: error });
  }
}

function gitConfigValue(text, sectionName, keyName) {
  let section = "";
  for (const rawLine of String(text ?? "").split(/\r?\n/u)) {
    const line = rawLine.trim();
    const sectionMatch = /^\[([^\]]+)\]$/u.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1].trim().toLowerCase();
      continue;
    }
    const assignment = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/u.exec(line);
    if (!assignment || section !== sectionName) continue;
    if (assignment[1].trim().toLowerCase() === keyName) return assignment[2].trim();
  }
  return "";
}

function normalizeGithubLogin(value) {
  const login = String(value ?? "").trim();
  return GITHUB_LOGIN_PATTERN.test(login) ? login : "";
}

async function usageSyncDeviceLabelFromGitConfig(utilitiesRoot) {
  try {
    const config = await readFile(path.join(utilitiesRoot, ".git", "config"), "utf8");
    return normalizeGithubLogin(gitConfigValue(config, "utilities", "participantlogin"));
  } catch {
    return "";
  }
}

function jsonObjectFromCommandOutput(value) {
  const text = String(value ?? "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function usageSyncDeviceLabelFromTeamProfile(utilitiesRoot) {
  const script = path.join(utilitiesRoot, "AI_INFRA_SETUP", "team_profile.py");
  try {
    const { stdout } = await execFileAsync(
      process.env.PYTHON || "python",
      [script, "changelog-author"],
      {
        cwd: utilitiesRoot,
        timeout: 5_000,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      },
    );
    return normalizeGithubLogin(jsonObjectFromCommandOutput(stdout)?.github_login);
  } catch {
    return "";
  }
}

export async function usageSyncDeviceLabel(agentHubRoot) {
  const utilitiesRoot = path.dirname(agentHubRoot);
  return await usageSyncDeviceLabelFromGitConfig(utilitiesRoot)
    || await usageSyncDeviceLabelFromTeamProfile(utilitiesRoot);
}

async function usageSyncIdentity(config, agentHubRoot) {
  const store = new UsageSyncIdentityStore({
    file: path.join(config.dataDir, "usage-sync-identity.json"),
    dataDir: path.resolve(config.dataDir),
  });
  await store.load();
  const label = await usageSyncDeviceLabel(agentHubRoot);
  if (label && label !== store.label) await store.setLabel(label);
  return store;
}

function usageSyncRuntimeHomeIds(identityStore) {
  return {
    codex: identityStore.runtimeHomeId(process.env.CODEX_HOME || path.join(homedir(), ".codex")),
    claude: identityStore.runtimeHomeId(process.env.CLAUDE_CONFIG_DIR || homedir()),
  };
}

export async function createHubInfrastructure({
  config,
  agentHubRoot,
  runtimeCommandRoot, localWebSecret,
  serverInstanceId, serverReleaseId, startupTraceId,
  journalDatabaseFile,
  legacyWorkLogLedgerFile,
  legacyWorkLogFile,
  globalWorkLogProjectRoots,
  stateFile,
  stateBackupFile,
  instanceLockFile,
  exchangeRatesFile,
  handleDesktopControl,
  forgetDesktopControl,
  findProject,
  authorizeRuntimeCommand,
  reconcileRuntimeCommand,
  handleRuntimeCommand,
  stopProcessTree,
}) {
  const defaultDataDirectory = path.join(agentHubRoot, "data");
  const logDirectory = samePath(config.dataDir, defaultDataDirectory)
    ? agentHubRoot
    : config.dataDir;
  await mkdir(logDirectory, { recursive: true });
  installRotatingConsole({
    stdoutFile: path.join(logDirectory, "agent-hub.log"),
    stderrFile: path.join(logDirectory, "agent-hub-error.log"),
    maxBytes: config.logMaxBytes,
    maxFiles: config.logMaxFiles,
    mirror: process.stdout.isTTY || process.stderr.isTTY,
  });
  const startupRecords = [];
  const startupStep = async (stage, operation, options) => {
    const measured = await measureStartupBeforeTrace(stage, operation, { ...options, startupTraceId });
    startupRecords.push(measured.record);
    return measured.value;
  };
  sentryDiagnostics.configure({
    ...config.diagnostics.sentry,
    release: config.diagnostics.sentry.release || `agent-hub@${AGENT_HUB_VERSION}`,
  });
  const instanceGuard = new SingleInstanceGuard({ dataDir: config.dataDir, lockFile: instanceLockFile, runtimeWriterProtocol: 1 });
  await startupStep("instance-lock", () => instanceGuard.acquire());
  let githubAccount;
  const browserSessions = new CodexEmbeddedBrowser({ dataDir: config.dataDir,
    localEntry: config.miniApp.enabled ? createBrowserMcpLocalEntry(chromiumAppSession({
      host: config.miniApp.host, port: config.miniApp.port, readSecret: async () => (await readFile(path.join(runtimeCommandRoot, "local-web.secret"), "utf8")).trim(),
    })) : null });
  const sqliteRecoveryCoordinator = new SharedSqliteRecoveryCoordinator({
    databaseFile: journalDatabaseFile,
    instanceId: instanceGuard.instanceToken,
    captureException: (error, context) => sentryDiagnostics.captureException(error, context),
  });
  let sqliteRecovery;
  let commandTrace;
  let miniAppServer = null;
  let publicMiniAppServer = null;
  try {
    // A child Hub owns its configured data root, not its launching agent's
    // account. Consume our public include only; other Git inputs retain guards.
    const environment = withoutGithubAccountEnvironment(process.env);
    for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
    Object.assign(process.env, environment);
    githubAccount = new GitHubAccountService({ directory: path.join(config.dataDir, "github-account"), browser: browserSessions });
    // The same HTTP owner serves its startup shell/health while infrastructure
    // safety is pending. It opens no journal and accepts no business intake.
    agentHubRuntimeHealth.begin({
      operations: AGENT_HUB_STARTUP_OPERATIONS, operationId: startupTraceId,
      startedAtMs: Math.round(Date.now() - process.uptime() * 1_000),
    });
    agentHubRuntimeHealth.startOperation("database");
    if (config.miniApp.enabled) {
      miniAppServer = new MiniAppServer({ ...config.miniApp, startupOnly: true,
        interfaceLanguageSetting: config.interfaceLanguageSetting,
        telegramRuntime: config.components.telegram === true,
        localAccessSecret: localWebSecret,
        localAccessSecretFile: path.join(runtimeCommandRoot, "local-web.secret"),
        openLocalWindow: process.platform === "win32" ? async () => {
          const panelAvailable = async () => {
            const response = await fetch("http://127.0.0.1:47831/", {
              redirect: "error", signal: AbortSignal.timeout(500),
            }).catch(() => null);
            return response?.ok && (await response.text().catch(() => "")).includes('name="panel-token"');
          };
          if (await panelAvailable()) return;
          const child = spawn(runtimeLayout(runtimeCommandRoot).launcherFile, ["--local-window-web"],
            { cwd: runtimeCommandRoot, windowsHide: true, stdio: "ignore" });
          await once(child, "spawn");
          child.unref();
          for (let attempt = 0; attempt < 30; attempt += 1) {
            if (await panelAvailable()) return;
            await new Promise(resolve => setTimeout(resolve, 200));
          }
          throw new Error("The independent emergency panel did not start");
        } : null,
        assetBundleProvider: runtimeAssetBundleProvider(runtimeCommandRoot),
      });
      if (config.miniApp.quickTunnel.enabled) {
        publicMiniAppServer = new MiniAppServer({ host: config.miniApp.host,
          interfaceLanguageSetting: config.interfaceLanguageSetting,
          port: config.miniApp.quickTunnel.publicPort, startupOnly: true, requireTelegramAuth: true,
          telegramRuntime: config.components.telegram === true });
      }
      for (const server of [miniAppServer, publicMiniAppServer].filter(Boolean)) {
        try { await startupStep("web-listener", () => server.start()); }
        catch (error) {
          // Web is already a non-critical capability. Its ordinary startup
          // owner reports any remaining bind failure after infrastructure.
          sentryDiagnostics.captureException(error, { surface: "server", kind: "startup",
            component: "infrastructure-composition", action: "web-listener" });
        }
      }
    }
    try {
      await githubAccount.initialize();
      await prepareGitHubAgentTools(githubAccount.vault.directory);
      // One Hub process owns one data root. This public process locator is consumed
      // by internal Git and provider spawn; it contains no credential or identity.
      process.env.AGENT_HUB_GITHUB_DIRECTORY = githubAccount.vault.directory;
      sqliteRecovery = await startupStep("sqlite-recovery",
        (recordPhase) => sqliteRecoveryCoordinator.prepare({ recordPhase }), { providePhaseRecorder: true });
      agentHubRuntimeHealth.completeOperation("database");
    } catch (error) {
      agentHubRuntimeHealth.failOperation("database", error);
      throw error;
    }
    agentHubRuntimeHealth.startOperation("infrastructure");
  const localTrustedDeviceStore = new TrustedDeviceStore({
    filePath: path.join(config.dataDir, "trusted-devices.json"),
    // Signatures without the verifier origin are rejected unless an operator
    // explicitly keeps a not yet rebuilt Android client working.
    allowLegacySessions: process.env.AGENT_HUB_LEGACY_DEVICE_SESSIONS === "1",
  });
  await startupStep("trusted-devices", () => localTrustedDeviceStore.load());
  const trustedDeviceStore = new TrustedDeviceRegistry(localTrustedDeviceStore);
  const codexRolloutContextSanitizer = new CodexRolloutContextSanitizer({
    ...config.codexRolloutContext,
  });
  const rawWorkspaceCatalogStore = await startupStep("workspace-store-open", () => new WorkspaceCatalogStore({
    databaseFile: journalDatabaseFile,
  }));
  const rawTaskBoardStore = await startupStep("task-board-open", () => new TaskBoardStore({ databaseFile: journalDatabaseFile }));
  await startupStep("workspace-catalog-load", recordPhase => rawWorkspaceCatalogStore.load({
    onTiming: ({ executionMs, persistenceMs, queueWaitMs, contentionWaitMs, attempts, outcome }) => recordPhase({
      phase: "catalog-sqlite-mutation",
      outcome: outcome === "ok" ? "succeeded" : "failed",
      durationMs: executionMs,
      persistenceMs, queueWaitMs, contentionWaitMs, attempts,
    }),
  }), { providePhaseRecorder: true });
  const preTurnInstructions = new PreTurnInstructionStore({
    guideFile: path.join(agentHubRoot, "AGENT_HUB_GUIDE.md"),
    globalFile: path.join(config.dataDir, "global-pre-turn-instructions.md"),
  });
  await startupStep("pre-turn-guide", () => preTurnInstructions.loadGuide());
  const dashBotStream = config.taskBoard.triageEnabled
    ? await startupStep("dashbot-stream", () => rawWorkspaceCatalogStore.runMutation(() => ensureDashBotStream(rawWorkspaceCatalogStore, {
      model: config.taskBoard.triageModel,
      projectRoot: config.projectRoot,
    })))
    : null;
  const existingDashBotStreamId = dashBotStream?.id ?? rawWorkspaceCatalogStore.meta(DASHBOT_STREAM_META_KEY);
  const dashBotTerraStream = await startupStep("dashbot-terra-stream", () => rawWorkspaceCatalogStore.runMutation(() => ensureDashBotTerraStream(rawWorkspaceCatalogStore, {
    firstStreamId: existingDashBotStreamId ?? null,
    projectRoot: config.projectRoot,
  })));
  const { workspaceCatalogStore, taskBoardStore } = createPersistenceMutationCapabilities({
    rawWorkspaceCatalogStore,
    rawTaskBoardStore,
  });
  const taskVoiceTranscriber = new CodexTerraVoiceTranscriber({
    requestedExecutable: config.codexExecutable,
    executableArgs: config.codexExecutableArgs,
    projectRoot: config.projectRoot,
    pythonExe: config.pythonExe,
    transcribeScript: path.join(agentHubRoot, "transcribe.py"),
    whisperModel: config.whisperModel,
    whisperModelDir: config.whisperModelDir,
    whisperDevice: config.whisperDevice,
    stopProcess: (worker) => stopProcessTree(worker.pid),
    workspaceCatalog: workspaceCatalogStore,
    streamId: dashBotTerraStream.id,
  });
  const taskClassifier = dashBotStream
    ? new CodexSparkTaskClassifier({
      requestedExecutable: config.codexExecutable,
      executableArgs: config.codexExecutableArgs,
      projectRoot: config.projectRoot,
      model: dashBotStream.settings.model,
      stopProcess: (worker) => stopProcessTree(worker.pid),
      workspaceCatalog: workspaceCatalogStore,
      streamId: dashBotStream.id,
      commandTrace: (span) => commandTrace?.service?.recordBestEffort?.(span),
    })
    : null;
  const taskBoard = new TaskBoardService({
    store: taskBoardStore,
    workspaceCatalog: workspaceCatalogStore,
    desktopDatabaseFile: journalDatabaseFile,
    classify: taskClassifier ? (input) => taskClassifier.classify(input) : null,
    autoPlaceConfidence: config.taskBoard.autoPlaceConfidence,
    recordEvent: (event) => workspaceCatalogStore.recordWorkspaceEvent(event),
  });
  const workLogUsageIdentityStore = await usageSyncIdentity(config, agentHubRoot);
  const workLogUsageRemoteConfigStore = new UsageSyncRemoteConfigStore({
    file: path.join(config.dataDir, "usage-sync-remote.json"),
    defaultServerUrl: defaultUsageSyncServerUrl(),
    configuredServerUrl: config.usageSyncServerUrl,
  });
  const workLogUsageSyncDeviceId = workLogUsageIdentityStore.deviceId;
  const workLogUsageRuntimeHomeIds = usageSyncRuntimeHomeIds(workLogUsageIdentityStore);
  const workLogUsageSyncStore = new WorkLogUsageSyncWorkerStore({
    databaseFile: journalDatabaseFile,
    legacyFile: path.join(config.dataDir, "work-log-usage-sync.json"),
    deviceId: workLogUsageSyncDeviceId,
    defaultRuntimeHomeIds: workLogUsageRuntimeHomeIds,
  });
  const adoptedUsageSyncEvents = await startupStep("usage-sync-device-adoption", () => workLogUsageSyncStore
    .adoptDeviceIds(workLogUsageIdentityStore.legacyDeviceIds));
  if (adoptedUsageSyncEvents.migrated) {
    console.log(
      `Adopted ${adoptedUsageSyncEvents.migrated} usage sync event(s) onto device ${workLogUsageSyncDeviceId}`,
    );
  }
  const terminalProjectionReader = new TerminalProjectionReader(journalDatabaseFile);
  const workLogUsageStore = await startupStep("usage-store-open", () => createWorkLogUsageStore({
    repositoryFactory: (options) => new WorkLogUsageRepository({ ...options, terminalProjectionReader }),
    ledgerFile: legacyWorkLogLedgerFile,
    databaseFile: journalDatabaseFile,
    defaultProjectRoot: config.projectRoot,
    usageSyncStore: workLogUsageSyncStore,
    usageSyncDeviceId: workLogUsageSyncDeviceId,
    usageSyncDeviceLabel: workLogUsageIdentityStore.label,
    usageSyncRuntimeHomeIds: workLogUsageRuntimeHomeIds,
    usageSyncIdentity: workLogUsageIdentityStore,
    includeNestedProjects: true,
    workspaceCatalogStore,
  }));
  agentHubRuntimeHealth.setDiagnosticSource("usageSync", () => workLogUsageSyncStore.diagnostics());
  agentHubRuntimeHealth.setDiagnosticSource("journal", () => workLogUsageStore.diagnostics());
  const streamHandoff = new StreamHandoffService({
    workspaceCatalog: workspaceCatalogStore,
    workLog: workLogUsageStore,
  });
  const attachmentDirectory = path.join(runtimeCommandRoot, "attachments");
  const attachmentThumbnails = new AttachmentThumbnailService({
    attachmentRoot: attachmentDirectory,
    pythonExe: config.pythonExe,
    resolvePreparedPython: () => preparedThumbnailPython(runtimeCommandRoot, agentHubRoot),
  });
  const hubMcpSecret = await ensureLocalWebSecret(path.join(runtimeCommandRoot, "hub-mcp.secret"));
  const fileTransferPolicy = config.miniApp.fileTransfer;
  const fileTransferStore = fileTransferPolicy.enabled
    ? new FileTransferStore({ dataDir: config.dataDir, policy: fileTransferPolicy, instanceId: serverInstanceId })
    : null;
  const fileTransferService = fileTransferStore
    ? new FileTransferService({
      dataDir: config.dataDir,
      roots: [config.projectRoot, ...config.projects.map((project) => project.path)],
      store: fileTransferStore,
      policy: fileTransferPolicy,
      keyring: { currentKid: "transfer-v1", keys: { "transfer-v1": Buffer.from(hubMcpSecret) } },
    })
    : null;
  if (fileTransferService) {
    await startupStep("file-transfer-initialize", () => fileTransferService.initialize());
    fileTransferService.startOperationalGc();
  }
  const recordTaskTiming = createTaskOperationTimingLogRecorder({
    logFile: path.join(logDirectory, "agent-hub.log"), maxBytes: config.logMaxBytes,
    maxFiles: config.logMaxFiles, mirror: process.stdout.isTTY || process.stderr.isTTY,
  });
  // Historical progress is diagnostic. A retiring writer may still be
  // rotating the file; live operation progress is available independently.
  void recordTaskTiming.restore();
  const taskGitWorkspaces = new TaskGitWorkspaceService({ dataDir: config.dataDir,
    runtimeRoot: runtimeCommandRoot,
    recordTiming: recordTaskTiming,
    readClaimCustodyNamespace: taskId => workspaceCatalogStore.claimCustodyNamespaceForTask(taskId) });
  const releaseGitWorkspaces = new TaskIntegrationGitService({ dataDir: config.dataDir,
    readPreparationAuthority: root => workspaceCatalogStore.preparationIsolationAuthority(root),
    readPreparationOriginal: id => workspaceCatalogStore.mcpOperation(id),
    readAcceptedAwaitOutcome: id => taskBoardStore.lifecycleOutcome(id) });
  const registeredReleaseProjectRoots = workspaceCatalogStore.hierarchy()
    .filter((workspace) => workspace.settings?.releaseWorkflowEnabled === true)
    .map((workspace) => ({
      workspaceId: workspace.id,
      projectRoot: String(workspace.settings?.workingDirectory ?? "").trim() || config.projectRoot,
      registrationSource: String(workspace.settings?.workingDirectory ?? "").trim()
        ? "workspace_setting"
        : "runtime_default",
    }))
    .filter((workspace) => workspace.projectRoot);
  const releaseReconciliation = await startupStep("release-git-reconciliation", () =>
    releaseGitWorkspaces.reconcile({ projectRoots: registeredReleaseProjectRoots }));
  const taskGitReconciliation = await startupStep("task-git-reconciliation", () =>
    taskGitWorkspaces.reconcile({ projectRoots: registeredReleaseProjectRoots }));
  agentHubRuntimeHealth.setDiagnosticSource("taskGit", () => taskGitReconciliation);
  agentHubRuntimeHealth.setDiagnosticSource("releaseGit", () => releaseGitWorkspaces.diagnostics());
  for (const repository of releaseReconciliation.repositories.filter((item) => item.status !== "ready")) {
    console.warn(`Release repository requires manual reconciliation: ${repository.reason}`);
  }
  for (const repository of taskGitReconciliation.repositories.filter((item) => item.status === "blocked")) {
    console.warn(`Task Git repository requires manual reconciliation: ${repository.reason}`);
  }
  const taskReleasePlanner = new TaskCompositionPlanService({ taskBoard, taskGitWorkspaces, measureOperation: measureTaskOperation });
  const workspaceReleasePreflight = new TaskIntegrationService({
    measureOperation: measureTaskOperation,
    releasePlanner: taskReleasePlanner,
    taskGitWorkspaces,
    releaseGitWorkspaces,
    readPublicationState,
  });
  const taskLifecycle = new TaskLifecycleService({
    integrationVariableAdvisory,
    taskBoard,
    workspaceCatalog: workspaceCatalogStore,
    taskGitWorkspaces,
    releasePreflight: workspaceReleasePreflight,
  });
  const safeStartupTiming = { failureCodeOnly: true };
  const hubMcpService = await startupStep("hub-mcp-compose", () => new HubMcpService({
    browserSessions,
    chromiumApp: process.platform === "win32" && config.miniApp.enabled
      ? chromiumWindowClient(runtimeCommandRoot) : null,
    claimCustodyRuntime: createClaimCustodyRuntime({ dataDir: config.dataDir }),
    withLaunchMessageCommand: (id, operation) => runtimeStateStore.withMessageCommand(id, operation),
    measureOperation: measureTaskOperation,
    recordCommandTrace: (span) => commandTrace?.service?.recordBestEffort?.(span) ?? false,
    workspaceCatalog: workspaceCatalogStore,
    taskBoard,
    taskLifecycle,
    workLog: workLogUsageStore,
    attachmentDirectory,
    secret: hubMcpSecret,
    releasePreflight: workspaceReleasePreflight,
    taskGitWorkspaces,
    releaseGitWorkspaces,
  }), safeStartupTiming);
  agentHubRuntimeHealth.setDiagnosticSource("sqliteContention", () => (
    hubMcpService.databaseContentionDiagnostics()
  ));
  const mcpAdmissionCoordinator = new McpAdmissionCoordinator();
  const hubMcpServer = new HubMcpServer({
    service: hubMcpService,
    secret: hubMcpSecret,
    mcpAdmissionCoordinator,
    captureUnexpectedException: (error, context) => sentryDiagnostics.captureUnexpectedException(error, context),
  });
  let backgroundJournalProjection;
  function ensureBackgroundJournal() {
    const ids = workspaceCatalogStore.backgroundVisibility().threadIds;
    if (!ids.length) return null;
    const key = JSON.stringify(ids);
    if (backgroundJournalProjection?.key === key) return backgroundJournalProjection.promise;
    const promise = workLogUsageStore.project(null, {
      projectRoot: config.projectRoot,
      projectionProjectRoots: globalWorkLogProjectRoots,
    }).catch(error => {
      if (backgroundJournalProjection?.promise === promise) backgroundJournalProjection = null;
      throw error;
    });
    backgroundJournalProjection = { key, promise };
    return promise;
  }
  const serverOptions = {
    botToken: config.token,
    allowedUserIds: config.allowedUserIds,
    ownerUserId: config.allowedUserIds.values().next().value
      ?? (config.components.androidApp && !config.components.telegram ? "local" : ""),
    telegramRuntime: config.components.telegram === true,
    deviceStore: trustedDeviceStore,
    controlHandler: handleDesktopControl,
    onControlResultDelivered: ({ id }) => forgetDesktopControl(id),
    attachmentDirectory,
    attachmentThumbnails,
    assetBundleProvider: runtimeAssetBundleProvider(runtimeCommandRoot),
    journalDatabaseFile,
    journalProjectionService: {
      ensureAccountUsageProjectionCurrent: async (options = {}) => {
        const background = await ensureBackgroundJournal();
        const usage = await workLogUsageStore.ensureAccountUsageProjectionCurrent({
          projectRoot: config.projectRoot,
          projectionProjectRoots: globalWorkLogProjectRoots,
          ...options,
        });
        return background?.projected && !usage.projected ? { ...usage, projected: true } : usage;
      },
    },
    usageSyncRemoteConfigStore: workLogUsageRemoteConfigStore,
    fileTransferPolicy,
    fileTransferService,
    recordCommandTrace: (span) => commandTrace?.service?.recordBestEffort?.(span) ?? false,
    reportUnexpectedError: (error, context) => sentryDiagnostics.captureUnexpectedException(error, context),
  };
  if (miniAppServer) {
    await startupStep("local-web-configure", () => miniAppServer.configureRuntime({
      ...config.miniApp,
      ...serverOptions,
      localAccessSecret: localWebSecret,
      localAccessSecretFile: path.join(runtimeCommandRoot, "local-web.secret"),
      copyWorkspaceFile: copyWindowsFileObject,
      revealWorkspaceFile: revealWindowsFile,
    }), safeStartupTiming);
  }
  if (publicMiniAppServer) {
    await startupStep("public-web-configure", () => publicMiniAppServer.configureRuntime({
      ...serverOptions,
      host: config.miniApp.host,
      port: config.miniApp.quickTunnel.publicPort,
      requireTelegramAuth: true,
    }), safeStartupTiming);
  }
  await startupStep("state-directory", () => mkdir(path.dirname(stateFile), { recursive: true }), safeStartupTiming);
  commandTrace = await startupStep("command-trace-compose", () => createCommandTraceComposition({ dataDir: config.dataDir,
    instanceId: serverInstanceId, releaseId: serverReleaseId,
    readHealth: () => agentHubRuntimeHealth.snapshot() }), safeStartupTiming);
  await startupStep("command-trace-initialize", () => commandTrace.initialize());
  await startupStep("task-board-recovery", () => recoverTaskBoardStartup(taskBoard));
  for (const record of startupRecords) record(commandTrace.service);
  workLogUsageSyncStore.setTraceService(commandTrace.service);
  workLogUsageStore.setTraceService(commandTrace.service);
  const usdRubRateStore = new UsdRubRateStore({ cacheFile: exchangeRatesFile });
  await usdRubRateStore.load().catch((error) => {
    console.warn(`Cannot load cached exchange rate: ${error.message}`);
  });
  void usdRubRateStore.refresh().then((rate) => {
    if (rate.skipped) return;
    console.log(`USD/RUB rate refreshed from CBR: ${rate.usdRub}`);
  }).catch((error) => {
    console.warn(`Cannot refresh USD/RUB rate from CBR; cached value remains active: ${error.message}`);
  });

  const runtimeStateStore = new RuntimeStateStore({
    dataDir: config.dataDir,
    legacyFile: stateFile,
    legacyBackupFile: stateBackupFile,
    commandTrace: commandTrace.service,
  });
  const taskReadStateStore = new TaskReadStateStore({ dataDir: config.dataDir,
    snapshotCatalogDatabaseFile: journalDatabaseFile,
    lookupInterstreamOrigin: id => workspaceCatalogStore.interstreamOriginForClientMessage(id) });
  await taskReadStateStore.initialize();
  const bindingsMigration = await migrateMessageBindings(config.dataDir);
  if (bindingsMigration.imported || bindingsMigration.archived.length) {
    console.log(
      `Telegram bindings migrated to runtime.sqlite: ${bindingsMigration.count}; archived legacy paths: ${bindingsMigration.archived.length}`,
    );
  }
  const turnEndNotifications = new TurnEndNotificationRegistry();
  const runtimeNotificationController = new RuntimeNotificationController({
    config,
    moduleRoot: agentHubRoot,
    runProcess: captureProcess,
    stopProcess: (worker) => stopProcessTree(worker.pid),
  });
  const runJournal = new RunJournalService({
    usageStore: workLogUsageStore,
    workspaceCatalogStore,
    findProject,
    resolveJournalProject: (directory, { streamId } = {}) => {
      const stream = streamId ? workspaceCatalogStore.stream(streamId) : null;
      const workspace = stream ? workspaceCatalogStore.workspace(stream.workspaceId) : null;
      return journalProjectFromWorkingDirectory(directory, {
        managedCheckoutRoot: path.join(config.dataDir, "task-worktrees"),
        configuredProject: findProject,
        workspaceDirectory: workspace?.settings?.workingDirectory,
        registeredDirectories: () => [
          ...globalWorkLogProjectRoots, ...rawWorkspaceCatalogStore.journalWorkingDirectories(),
        ],
      });
    },
    defaultProjectRoot: config.projectRoot,
    projectionProjectRoots: globalWorkLogProjectRoots,
    legacyLedgerFile: legacyWorkLogLedgerFile,
    legacyWorkLogFile,
  });
  const runtimeCommandServer = new RuntimeCommandServer({
    runtimeRoot: runtimeCommandRoot,
    legacyTemporaryRoot: path.join(config.projectRoot, ".agent-hub", "runtime"),
    authorize: authorizeRuntimeCommand,
    reconcile: reconcileRuntimeCommand,
    handler: handleRuntimeCommand,
    captureException: (error, context) => sentryDiagnostics.captureException(error, context),
    captureUnexpectedException: (error, context) => sentryDiagnostics.captureUnexpectedException(error, context),
  });
  const rateLimitHistoryStore = new RateLimitHistoryStore({
    databaseFile: journalDatabaseFile,
    rawFile: path.join(config.dataDir, "rate-limits-raw.jsonl"),
    csvFile: path.join(config.dataDir, "rate-limits.csv"),
  });
  const providerTurnTelemetryStore = new ProviderTurnTelemetryStore({
    databaseFile: journalDatabaseFile,
  });
  await providerTurnTelemetryStore.initialize();
  const retiredRateLimitExports = await rateLimitHistoryStore.retireCompatibilityExports();
  if (retiredRateLimitExports.retired) {
    console.log(
      `Retired ${retiredRateLimitExports.removed.length} legacy rate-limit export file(s)`,
    );
  }

  return {
    trustedDeviceStore,
    githubAccount,
    codexRolloutContextSanitizer,
    workLogUsageStore,
    terminalProjectionReader,
    workLogUsageIdentityStore,
    workLogUsageRemoteConfigStore,
    workspaceCatalogStore,
    taskReleasePlanner,
    workspaceReleasePreflight,
    streamHandoff,
    preTurnInstructions,
    taskBoard,
    taskLifecycle,
    taskGitWorkspaces,
    releaseGitWorkspaces,
    taskVoiceTranscriber,
    hubMcpService,
    hubMcpServer,
    mcpAdmissionCoordinator,
    miniAppServer,
    publicMiniAppServer,
    attachmentDirectory,
    attachmentThumbnails,
    usdRubRateStore,
    instanceGuard,
    runtimeStateStore,
    taskReadStateStore,
    turnEndNotifications,
    runtimeNotificationController,
    runJournal,
    runtimeCommandServer,
    rateLimitHistoryStore,
    providerTurnTelemetryStore,
    fileTransferService,
    commandTrace,
    commandTraceService: commandTrace.service,
    sqliteRecovery,
    acknowledgeSqliteRecovery: () => sqliteRecoveryCoordinator.acknowledge(sqliteRecovery),
  };
  } catch (error) {
    sentryDiagnostics.captureException(error, {
      surface: "server",
      kind: "startup",
      component: "infrastructure-composition",
      action: "initialize",
    });
    await commandTrace?.close?.().catch(() => {});
    const closed = await Promise.allSettled([miniAppServer, publicMiniAppServer]
      .filter(Boolean).map(server => Promise.resolve().then(() => server.close())));
    const closeErrors = closed.filter(result => result.status === "rejected").map(result => result.reason);
    if (closeErrors.length) {
      // An unjoined listener cannot release the existing instance owner.
      throw new AggregateError([error, ...closeErrors], "Cannot drain startup web listeners", { cause: error });
    }
    await instanceGuard.release();
    throw error;
  }
}
