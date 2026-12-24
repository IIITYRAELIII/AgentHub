import {
  approvalModeKeyboard as presentApprovalModeKeyboard,
  formatApprovalMode as presentApprovalMode,
  formatCommandApproval as presentCommandApproval,
  formatFileApproval as presentFileApproval,
} from "../interfaces/telegram/approval-presentation.mjs";
import { createTaskViewComposition } from "./task-view-composition.mjs";

export function createTaskInteractionWiring({
  taskView,
  approvalController,
  activeProvider,
  autoApprove,
  autoApproveOnStart,
  claudePermissionMode,
  activeProjectRoot,
  uiCallback,
  getInterfaceLanguage = () => "ru",
}) {
  const taskViewController = createTaskViewComposition(taskView);

  return {
    showTaskMessage: (binding, targetChatId, { count = 1 } = {}) => (
      taskViewController.show(binding, targetChatId, { count })
    ),
    showLastTaskMessage: (binding, targetChatId, { count = 1 } = {}) => (
      taskViewController.showLast(binding, targetChatId, { count })
    ),
    resolveTaskViewBinding: (identity, targetChatId, sourceMessageId) => (
      taskViewController.resolveBinding(identity, targetChatId, sourceMessageId)
    ),
    readCachedHistory: (binding, options = {}) => taskViewController.readHistory(binding, {
      cachedOnly: true,
      ...options,
    }),
    refreshHistory: (binding, options = {}) => taskViewController.readHistory(binding, options),
    requestApproval: (rpcId, kind, params, text, run = null) => (
      approvalController.request(rpcId, kind, params, text, run)
    ),
    requestMcpElicitation: (rpcId, params, run = null) => (
      approvalController.requestMcp(rpcId, params, run)
    ),
    requestUserInput: (rpcId, params, run = null) => (
      approvalController.requestUserInput(rpcId, params, run)
    ),
    formatCommandApproval: (params, run = null) => (
      presentCommandApproval(params, run, activeProjectRoot(), getInterfaceLanguage())
    ),
    formatFileApproval: (params) => presentFileApproval(params, getInterfaceLanguage()),
    formatApprovalMode: () => presentApprovalMode({
      provider: activeProvider(),
      autoApprove: autoApprove(),
      autoApproveOnStart,
      claudePermissionMode,
      language: getInterfaceLanguage(),
    }),
    approvalModeKeyboard: () => presentApprovalModeKeyboard({
      autoApprove: autoApprove(),
      callback: uiCallback,
      language: getInterfaceLanguage(),
    }),
  };
}
