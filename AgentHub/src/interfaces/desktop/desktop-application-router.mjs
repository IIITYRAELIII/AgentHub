import { commandClientContext, commandTaskTarget } from "../../application/application-command-service.mjs";
import { createDesktopControlRouter, hasHubOwnerAccess } from "./desktop-control-router.mjs";

const MUTATION_ACTIONS = Object.freeze([
  "mutate-workspace-folder",
  "select-task", "send-message", "new-task", "rotate-stream", "create-stream",
  "update-setting", "rename-task", "archive-task", "cancel-run",
  "refresh-model-catalog",
  "save-provider-model-default", "provider-cli-update",
  "resolve-approval", "deferred-input", "restart-server", "restart-package", "resume-package", "retry-startup", "set-autostart",
  "update-server-configuration", "update-root-agents", "update-global-pre-turn-instructions", "compact-context", "create-device-pairing",
  "save-context-rules",
  "set-hub-guide-section",
  "revoke-device", "submit-bug-report",
  "rename-workspace", "update-workspace-settings", "move-workspace-to-folder", "rename-workspace-folder", "update-workspace-rules", "create-workspace", "archive-workspace", "restore-workspace", "delete-archived-workspace", "create-workspace-from-stream", "merge-workspaces", "rename-stream",
  "archive-stream", "update-stream-settings", "update-stream-rules", "move-stream",
  "board-task-create", "board-task-ingest", "board-task-update", "board-task-checklist", "board-task-checklist-linked-action", "board-task-attachment-add", "board-task-status", "board-task-move", "board-task-complete", "board-task-remove",
  "board-task-start", "board-task-operation-cancel", "board-task-rebase", "board-column-move", "board-column-comment",
  "board-workspace-move",
  "recover-git-guard",
  "usage-sync", "usage-sync-status", "usage-sync-now", "usage-sync-invite", "usage-sync-enroll",
  "usage-sync-device-label",
  "message-pin-set", "message-pins-clear",
  "reconcile-terminal-commands",
]);

const CONCURRENT_MUTATION_ACTIONS = Object.freeze([
  "send-message", "cancel-run", "deferred-input", "restart-server", "restart-package", "resume-package", "retry-startup", "board-task-operation-cancel",
  "refresh-model-catalog", "submit-bug-report",
  "save-provider-model-default",
  "save-context-rules",
  "usage-sync-now", "usage-sync-invite", "usage-sync-enroll", "usage-sync-device-label",
  "reconcile-terminal-commands",
  "provider-cli-update",
  "recover-git-guard",
]);

const OWNER_ACTIONS = Object.freeze([
  "read-context-rules", "preview-context-rules", "save-context-rules",
  "set-hub-guide-section",
  "restart-package",
  "resume-package",
  "update-server-configuration",
  "start-provider-login", "provider-cli-update-status", "provider-cli-update",
  "submit-provider-login-code",
  "opencode-credentials",
  "refresh-model-catalog",
  "cancel-provider-login",
  "command-trace-timeline",
  "command-trace-percentiles",
  "command-trace-stats",
  "repository-git-guards", "recover-git-guard",
]);
const DEVICE_PAIRING_SOURCES = new Set(["desktop-control", "local-mini-app", "trusted-device"]);

function requiredFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`${name} is required`);
  return value;
}

export function createDesktopApplicationRouter({
  handlers,
  commands,
  receiptFile,
  receiptOptions = {},
  reconcileMutation,
  commandTrace = null,
}) {
  if (!handlers || typeof handlers !== "object") throw new TypeError("desktop handlers are required");
  requiredFunction(commands?.dispatch, "commands.dispatch");
  requiredFunction(commands?.settingTarget, "commands.settingTarget");
  for (const name of [
    "snapshot", "runtimeHealth", "taskHistory", "rateLimitHistory", "usageHistory", "search", "workspaceMessageSearch", "markTaskRead",
    "openTask", "openTurn", "workspaceMessageOpen", "sendMessage", "taskDiff", "deferredInput",
    "statusDetails", "speakLastAnswer", "restartServer", "setAutostart",
    "updateServerConfiguration", "readPreTurnInstructions", "updateGlobalPreTurnInstructions",
    "readRootAgents", "updateRootAgents", "compactContext", "openAttachment", "browseDirectory",
    "submitBugReport", "reportDiagnostic", "trustedDevices", "createDevicePairing", "revokeDevice",
    "boardTaskCreate", "boardTaskIngest", "boardTaskUpdate", "boardTaskChecklist", "boardTaskChecklistLinkedAction", "boardTaskAttachmentAdd", "boardTaskStatus", "boardTaskMove", "boardTaskComplete", "boardTaskRemove",
    "boardTaskStart", "boardColumnMove", "boardColumnComment",
    "boardWorkspaceMove",
    "usageSync", "usageSyncStatus", "usageSyncNow", "usageSyncInvite", "usageSyncEnroll", "usageSyncDeviceLabel",
    "messagePinSet", "messagePinsClear",
  ]) requiredFunction(handlers[name], name);

  const dispatch = (type, params, context, target) => commands.dispatch(
    type,
    params,
    commandClientContext(context, "desktop"),
    target === undefined ? undefined : { target },
  );
  return createDesktopControlRouter({
    handlers: {
      snapshot: handlers.snapshot,
      "refresh-model-catalog": handlers.refreshModelCatalog,
      "save-provider-model-default": handlers.saveProviderModelDefault,
      "provider-cli-update-status": handlers.providerCliUpdateStatus,
      "provider-cli-update": handlers.providerCliUpdate,
      "provider-model-default-outcome": handlers.providerModelDefaultOutcome,
      "runtime-health": ({ includeInstallerWaitScope, ...params }, context) => handlers.runtimeHealth({
        ...params,
        ...(includeInstallerWaitScope === true && context?.source === "desktop-control" ? { includeInstallerWaitScope: true } : {}),
      }),
      "manual-lock-inventory": (params, context) => {
        if (context?.source !== "desktop-control") throw new Error("Lock inventory requires authenticated Desktop IPC");
        return handlers.manualLockInventory(params, context);
      },
      "repository-git-guards": handlers.repositoryGitGuards,
      "recover-git-guard": handlers.recoverGitGuard,
      "manual-cancel-prepared-start": (params, context) => {
        if (context?.source !== "desktop-control") throw new Error("Start cancellation requires authenticated Desktop IPC");
        return handlers.cancelDesktopPreparedStart(params);
      },
      "manual-cancel-dependency-wait": (params, context) => {
        if (context?.source !== "desktop-control") throw new Error("Dependency cancellation requires authenticated Desktop IPC");
        return handlers.cancelDesktopDependencyWait(params);
      },
      "reconcile-terminal-commands": (_params, context) => {
        if (context?.source !== "desktop-control") {
          throw new Error("Terminal command recovery requires authenticated Desktop IPC");
        }
        return handlers.reconcileTerminalCommands();
      },
      "runtime-maintenance-checkpoint": (params, context) => {
        if (context?.source !== "desktop-control") throw new Error("Runtime checkpoint requires authenticated Desktop IPC");
        return handlers.runtimeMaintenanceCheckpoint(params);
      },
      "installer-wait-cutover": (params, context) => {
        if (context?.source !== "desktop-control") throw new Error("Installer wait requires authenticated Desktop IPC");
        return handlers.claimInstallerWaitCutover(params);
      },
      "installer-wait-wake": (params, context) => {
        if (context?.source !== "desktop-control") throw new Error("Installer wait requires authenticated Desktop IPC");
        return handlers.wakeRefusedInstallerWait(params);
      },
      "retry-startup": (params) => {
        if (!handlers.retryStartup) throw new Error("Повтор запуска недоступен в этой версии");
        return handlers.retryStartup(params);
      },
      "task-history": handlers.taskHistory,
      "rate-limit-history": handlers.rateLimitHistory,
      "usage-history": handlers.usageHistory,
      search: handlers.search,
      "workspace-message-search": handlers.workspaceMessageSearch,
      "mark-task-read": handlers.markTaskRead,
      "open-task": handlers.openTask,
      "open-turn": handlers.openTurn,
      "workspace-message-open": handlers.workspaceMessageOpen,
      "select-task": (params, context) => dispatch("task.select", params, context, commandTaskTarget(params)),
      "send-message": handlers.sendMessage,
      "new-task": (params, context) => dispatch("task.create", params, context),
      "rotate-stream": (params, context) => dispatch("stream.rotate", params, context, commandTaskTarget(params)),
      "update-setting": (params, context) => dispatch("settings.update", params, context, commands.settingTarget(params)),
      "rename-task": (params, context) => dispatch("task.rename", params, context, commandTaskTarget(params)),
      "archive-task": (params, context) => dispatch("task.archive", params, context, commandTaskTarget(params)),
      "task-diff": handlers.taskDiff,
      "cancel-run": (params, context) => dispatch("run.cancel", params, context, commandTaskTarget(params)),
      "resolve-approval": (params, context) => dispatch("approval.resolve", params, context),
      "deferred-input": handlers.deferredInput,
      "status-details": handlers.statusDetails,
      "speak-last-answer": handlers.speakLastAnswer,
      "restart-server": handlers.restartServer,
      "restart-package": (params) => {
        if (!handlers.restartPackage) throw new Error("Package restart is unavailable in this runtime");
        return handlers.restartPackage(params);
      },
      "resume-package": (params) => {
        if (!handlers.resumePackage) throw new Error("Package continuation is unavailable in this runtime");
        return handlers.resumePackage(params);
      },
      "set-autostart": handlers.setAutostart,
      "update-server-configuration": handlers.updateServerConfiguration,
      "start-provider-login": (params, context) => {
        if (!handlers.startProviderLogin) throw new Error("Вход в аккаунт недоступен в этой версии");
        return handlers.startProviderLogin(params, { remote: context?.source === "trusted-device" });
      },
      // API keys cross local control only and never enter durable receipts.
      "opencode-credentials": (params, context) => {
        if (!handlers.openCodeCredentials) throw new Error("OpenCode выключен");
        return handlers.openCodeCredentials(params, context);
      },
      "opencode-install": (_params, context) => {
        if (!hasHubOwnerAccess(context)) throw new Error("Установка OpenCode требует доступа владельца Hub");
        return handlers.startOpenCodeInstallation();
      },
      // GitHub browser OAuth uses authenticated Hub control and no durable receipts.
      "connect-github-account": (params) => {
        if (!handlers.connectGitHub) throw new Error("Подключение GitHub недоступно");
        return handlers.connectGitHub(params);
      },
      "poll-github-account-login": (params) => handlers.pollGitHubLogin(params),
      "cancel-github-account-login": (params) => handlers.cancelGitHubLogin(params),
      "github-browser-session": (params) => handlers.githubBrowserSession(params),
      "disconnect-github-account": () => {
        if (!handlers.disconnectGitHub) throw new Error("Подключение GitHub недоступно");
        return handlers.disconnectGitHub();
      },
      // Not a durable mutation: the manual code must not enter command receipts.
      "submit-provider-login-code": (params) => {
        if (!handlers.submitProviderLoginCode) throw new Error("Вход в аккаунт недоступен в этой версии");
        return handlers.submitProviderLoginCode(params);
      },
      "cancel-provider-login": (params) => {
        if (!handlers.cancelProviderLogin) throw new Error("Вход в аккаунт недоступен в этой версии");
        return handlers.cancelProviderLogin(params);
      },
      "read-pre-turn-instructions": async (params, context) => ({
        ...await handlers.readPreTurnInstructions(params),
        canEditGuide: hasHubOwnerAccess(context),
      }),
      "set-hub-guide-section": handlers.setHubGuideSection,
      "read-question-answers": handlers.readQuestionAnswers,
      "read-context-rules": handlers.readContextRules,
      "preview-context-rules": handlers.previewContextRules,
      "save-context-rules": handlers.saveContextRules,
      "update-global-pre-turn-instructions": handlers.updateGlobalPreTurnInstructions,
      "read-root-agents": handlers.readRootAgents,
      "update-root-agents": handlers.updateRootAgents,
      "compact-context": handlers.compactContext,
      "open-attachment": handlers.openAttachment,
      "attachment-upload": handlers.uploadAttachment,
      "voice-dictation-start": handlers.voiceDictationStart,
      "voice-dictation-chunk": handlers.voiceDictationChunk,
      "voice-dictation-finish": handlers.voiceDictationFinish,
      "voice-dictation-package": handlers.voiceDictationPackage,
      "browse-directory": handlers.browseDirectory,
      "submit-bug-report": handlers.submitBugReport,
      "report-diagnostic": handlers.reportDiagnostic,
      "trusted-devices": handlers.trustedDevices,
      "create-device-pairing": (params, context) => {
        if (!DEVICE_PAIRING_SOURCES.has(String(context?.source ?? ""))) {
          throw new Error("Добавление устройства доступно только локальному Hub или доверенному устройству");
        }
        return handlers.createDevicePairing(params, context);
      },
      "revoke-device": handlers.revokeDevice,
      "message-pin-set": handlers.messagePinSet,
      "message-pins-clear": handlers.messagePinsClear,
      "rename-workspace": (params, context) => dispatch("workspace.rename", params, context),
      "update-workspace-settings": (params, context) => dispatch("workspace.settings.update", params, context),
      "move-workspace-to-folder": (params, context) => dispatch("workspace.folder.move", params, context),
      "workspace-folder-catalog": (params, context) => dispatch("workspace.folder.catalog", params, context),
      "workspace-folder-preview": (params, context) => dispatch("workspace.folder.preview", params, context),
      "workspace-folder-result": (params, context) => dispatch("workspace.folder.result", params, context),
      "mutate-workspace-folder": (params, context) => {
        if (Object.hasOwn(params.payload ?? {}, "rules") && !hasHubOwnerAccess(context)) {
          throw new Error("Команда доступна владельцу Agent Hub");
        }
        return dispatch("workspace.folder.command", params, context);
      },
      "rename-workspace-folder": (params, context) => dispatch("workspace.folder.rename", params, context),
      "update-workspace-rules": (params, context) => dispatch("workspace.developer-rules.update", params, context),
      "create-workspace": (params, context) => dispatch("workspace.create", params, context),
      "archive-workspace": (params, context) => dispatch("workspace.archive", params, context),
      "restore-workspace": (params, context) => dispatch("workspace.restore", params, context),
      "delete-archived-workspace": (params, context) => dispatch("workspace.delete-archived", params, context),
      "create-workspace-from-stream": (params, context) => dispatch("workspace.create-from-stream", params, context),
      "merge-workspaces": (params, context) => dispatch("workspace.merge", params, context),
      "create-stream": (params, context) => dispatch("stream.create", params, context),
      "rename-stream": (params, context) => dispatch("stream.rename", params, context),
      "archive-stream": (params, context) => dispatch("stream.archive", params, context),
      "update-stream-settings": (params, context) => dispatch("stream.settings.update", params, context),
      "update-stream-rules": (params, context) => dispatch("stream.developer-rules.update", params, context),
      "move-stream": (params, context) => dispatch("stream.move", params, context),
      "board-task-create": handlers.boardTaskCreate,
      "board-task-ingest": handlers.boardTaskIngest,
      "board-task-update": handlers.boardTaskUpdate,
      "board-task-read": handlers.boardTaskRead,
      "board-task-operation-cancel": handlers.boardTaskOperationCancel,
      "board-task-rebase": handlers.boardTaskRebase,
      "board-task-diff": handlers.boardTaskDiff,
      "board-task-checklist": handlers.boardTaskChecklist,
      "board-task-checklist-linked-action": handlers.boardTaskChecklistLinkedAction,
      "board-task-attachment-add": handlers.boardTaskAttachmentAdd,
      "board-task-status": handlers.boardTaskStatus,
      "board-task-move": handlers.boardTaskMove,
      "board-task-complete": handlers.boardTaskComplete,
      "board-task-remove": handlers.boardTaskRemove,
      "board-task-start": handlers.boardTaskStart,
      "board-column-move": handlers.boardColumnMove,
      "board-column-comment": handlers.boardColumnComment,
      "board-workspace-move": handlers.boardWorkspaceMove,
      "usage-sync": handlers.usageSync,
      "usage-sync-status": handlers.usageSyncStatus,
      "usage-sync-now": handlers.usageSyncNow,
      "usage-sync-invite": handlers.usageSyncInvite,
      "usage-sync-enroll": handlers.usageSyncEnroll,
      "usage-sync-device-label": handlers.usageSyncDeviceLabel,
      "command-trace-timeline": handlers.commandTraceTimeline,
      "command-trace-percentiles": handlers.commandTracePercentiles,
      "command-trace-stats": handlers.commandTraceStats,
    },
    mutationActions: MUTATION_ACTIONS,
    concurrentMutationActions: CONCURRENT_MUTATION_ACTIONS,
    ownerActions: OWNER_ACTIONS,
    localOnlyActions: ["attachment-upload"],
    miniAppLimits: {
      source: "telegram-mini-app",
      limit: 10,
      maxAnswerChars: 75_000,
      maxResponseBytes: 850_000,
    },
    desktopMaxResponseBytes: 3_500_000,
    receiptFile,
    receiptOptions,
    reconcileMutation,
    commandTrace,
  });
}
