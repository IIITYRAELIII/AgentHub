import { interfaceLocalization } from "../../assets/web-app/interface-language/index.mjs";
import { unlink } from "node:fs/promises";
import { TelegramForwardBundleController } from "../interfaces/telegram/telegram-forward-bundle.mjs";
import { TelegramMessageController } from "../interfaces/telegram/telegram-message-controller.mjs";
import { TelegramCallbackController } from "../interfaces/telegram/telegram-callback-controller.mjs";
import { routeTelegramCallback } from "../interfaces/telegram/telegram-callback-router.mjs";
import { InteractiveJobService } from "../interfaces/telegram/interactive-job-service.mjs";
import { TelegramPollingController } from "../interfaces/telegram/telegram-polling-controller.mjs";
import { TelegramSettingsCallbackService } from "../interfaces/telegram/telegram-settings-callbacks.mjs";
import { TelegramTaskCallbackService } from "../interfaces/telegram/telegram-task-callbacks.mjs";
import { TelegramInputCallbackService } from "../interfaces/telegram/telegram-input-callbacks.mjs";
import { TelegramCommandService } from "../interfaces/telegram/telegram-command-service.mjs";

export function createTelegramControllerComposition({
  telegram,
  config,
  menuCommands,
  botMenu,
  projects,
  codexModels,
  claudeModels,
  reasoningLabels,
  collaborationModeLabels,
  claudeModelLabels,
  parseApprovalCallback,
  dispatchTelegramSetting,
  dispatchApplicationCommand,
  acknowledgeApplicationCommands,
  telegramCallbackCommandContext,
  telegramMessageCommandContext,
  commandTaskTarget,
  activeProject,
  activeProvider,
  autoApprove,
  agentPreferences,
  codexModelLabel,
  providerTitle,
  resolveTaskViewBinding,
  taskRuns,
  refreshTaskDiff,
  taskDiffs,
  taskRunKey,
  selectTaskFromBinding,
  showLastTaskMessage,
  showTaskMessage,
  sendMessage,
  sendMessageTo,
  sendLongMessage,
  sendTaskSwitchNotification,
  sendTaskAlreadySelectedNotification,
  sendThreadPicker,
  refreshTaskCatalog,
  taskCatalog,
  archiveBlockedReason,
  archiveCurrentThread,
  createCurrentTask,
  sendArchiveMessage,
  dismissCallbackMenu,
  updateDeferredDesktopReceipt,
  cleanupDeferredFiles,
  saveState,
  updateDeferredMessage,
  deferredInputController,
  scheduleQueuedInput,
  startTurn,
  startDeferred,
  desktopAttachmentDescriptors,
  activeThreadTitle,
  selectedTask,
  mediaController,
  pendingInputs,
  queuedInputs,
  backgroundJobs,
  maxSpeechJobs,
  currentUiContextToken,
  interactiveJobs,
  isStopping,
  sendAgentPicker,
  sendModelPicker,
  sendReasoningPicker,
  sendCollaborationModePicker,
  sendProjectPicker,
  currentStatusSnapshot,
  sendStatus,
  formatApprovalMode,
  approvalModeKeyboard,
  restartBot,
  resumeThread,
  renameCurrentTask,
  sendRunMessage,
  bindIncomingTaskMessage,
  telegramPrompt,
  forwardBundles,
  selectedTurnTarget,
  setChatId,
  findReplyBinding,
  activateMessageBinding,
  setUpdateOffset,
  updateOffset,
  setProcessingUpdateId,
  failedUpdateStore,
  restartReady,
  performRestart,
  taskBoard,
}) {
  const removeRuntimeFile = (file) => unlink(file).catch(() => {});
  const interactiveJobService = new InteractiveJobService({
    queue: interactiveJobs,
    stopping: isStopping,
    sendMessage: sendMessageTo,
    getInterfaceLanguage: () => config.interfaceLanguageSetting?.snapshot().language ?? "ru",
  });
  const scheduleInteractiveJob = (...args) => interactiveJobService.schedule(...args);

  const forwardBundleController = new TelegramForwardBundleController({
    getInterfaceLanguage: () => config.interfaceLanguageSetting?.snapshot().language ?? "ru",
    bundles: forwardBundles,
    selectedTarget: selectedTurnTarget,
    bindIncomingMessage: bindIncomingTaskMessage,
    sendCard: (targetChatId, text, replyMarkup) => (
      sendMessageTo(targetChatId, text, { reply_markup: replyMarkup })
    ),
    editCard: (targetChatId, messageId, text, replyMarkup) => telegram("editMessageText", {
      chat_id: targetChatId,
      message_id: messageId,
      text,
      reply_markup: replyMarkup,
    }),
    save: saveState,
    startTurn,
    enqueueImage: (payload, dedupeKey) => backgroundJobs.enqueue(
      "forward-bundle-image",
      payload,
      payload.chatId,
      { dedupeKey },
    ),
    removeFile: (file) => removeRuntimeFile(file),
  });

  const telegramSettingsCallbacks = new TelegramSettingsCallbackService({
    telegram,
    getInterfaceLanguage: () => config.interfaceLanguageSetting?.snapshot().language ?? "ru",
    dispatchSetting: dispatchTelegramSetting,
    sendMessage,
    formatApprovalMode,
    approvalModeKeyboard,
    providerTitle,
    activeProject,
    activeProvider,
    selectTaskFromBinding,
    callbackContext: telegramCallbackCommandContext,
    autoApprove,
    codexModel: () => agentPreferences.codexModel,
    codexModels,
    codexModelLabel,
    codexReasoningEffort: () => agentPreferences.codexReasoningEffort,
    codexCollaborationMode: () => agentPreferences.codexCollaborationMode,
    claudeModel: () => agentPreferences.claudeModel,
    claudeModels,
    claudeReasoningEffort: () => agentPreferences.claudeReasoningEffort,
    claudeCollaborationMode: () => agentPreferences.claudeCollaborationMode,
    projects,
    reasoningLabels,
    collaborationModeLabels,
    claudeModelLabels,
  });

  const telegramTaskCallbacks = new TelegramTaskCallbackService({
    telegram,
    getInterfaceLanguage: () => config.interfaceLanguageSetting?.snapshot().language ?? "ru",
    resolveTaskViewBinding,
    runForTask: (binding) => taskRuns.forTask(binding),
    refreshTaskDiff,
    storedTaskDiff: (key) => taskDiffs.get(key),
    taskRunKey,
    sendLongMessage,
    selectTaskFromBinding,
    callbackContext: telegramCallbackCommandContext,
    showLastTaskMessage,
    showTaskMessage,
    sendMessageTo,
    sendTaskSwitchNotification,
    sendTaskAlreadySelectedNotification,
    scheduleInteractiveJob,
    sendThreadPicker,
    taskCatalog,
    refreshTaskCatalog,
    sendMessage,
    providerTitle,
    archiveBlockedReason,
    archiveCurrentThread,
    createCurrentTask,
    sendArchiveMessage,
    dismissCallbackMenu,
    logError: (...args) => console.error(...args),
  });

  const telegramInputCallbacks = new TelegramInputCallbackService({
    telegram,
    getInterfaceLanguage: () => config.interfaceLanguageSetting?.snapshot().language ?? "ru",
    sendMessageTo,
    updateDeferredDesktopReceipt,
    cleanupDeferredFiles,
    saveState,
    updateDeferredMessage,
    scheduleNextForTask: (item) => deferredInputController.scheduleNextForTask(item),
    selectTaskFromBinding,
    callbackContext: telegramCallbackCommandContext,
    showTaskMessage,
    scheduleQueuedInput,
    startTurn,
    startDeferred,
    runForTask: (binding) => taskRuns.forTask(binding),
    describeAttachments: desktopAttachmentDescriptors,
    dispatchApplicationCommand,
    activeThreadTitle,
    selectedTask,
    selectedTurnTarget,
    speechText: (id) => mediaController.speechText(id),
    forwardBundleController: {
      bundleById: (...args) => forwardBundleController.bundleById(...args),
      submit: (...args) => forwardBundleController.submit(...args),
      undo: (...args) => forwardBundleController.undo(...args),
      cancel: (...args) => forwardBundleController.cancel(...args),
    },
    pendingInputs,
    queuedInputs,
    backgroundJobs,
    maxSpeechJobs,
    sendTaskSwitchNotification,
    logError: (...args) => console.error(...args),
  });

  const telegramCallbackController = new TelegramCallbackController({
    currentContextToken: currentUiContextToken,
    telegram,
    handlers: [telegramSettingsCallbacks, telegramTaskCallbacks, telegramInputCallbacks],
    dispatchApproval: (callback) => dispatchApplicationCommand(
      "approval.resolve",
      { callback },
      telegramCallbackCommandContext(callback),
    ),
    routeCallback: (data, contextToken) => routeTelegramCallback(
      data,
      contextToken,
      parseApprovalCallback,
    ),
  });

  const telegramCommandService = new TelegramCommandService({
    getInterfaceLanguage: () => config.interfaceLanguageSetting?.snapshot().language ?? "ru",
    sendMessage,
    providerTitle,
    sendAgentPicker,
    sendModelPicker,
    sendReasoningPicker,
    sendModePicker: sendCollaborationModePicker,
    sendProjectPicker,
    dispatchCommand: dispatchApplicationCommand,
    createCurrentTask,
    messageContext: telegramMessageCommandContext,
    activeProvider,
    statusSnapshot: currentStatusSnapshot,
    scheduleInteractiveJob,
    sendStatus,
    approvalModeText: formatApprovalMode,
    approvalModeKeyboard,
    restart: restartBot,
    sendTaskPicker: sendThreadPicker,
    resumeThread,
    renameCurrentTask,
    archiveCurrentTask: archiveCurrentThread,
    sendArchiveMessage,
    selectedTask,
    selectedTurnTarget,
    runForTask: (target) => taskRuns.forTask(target),
    refreshTaskDiff,
    storedTaskDiff: (key) => taskDiffs.get(key) ?? "",
    taskKey: taskRunKey,
    sendLongMessage,
    sendRunMessage,
    bindIncomingMessage: bindIncomingTaskMessage,
    startTurn,
    prompt: telegramPrompt,
    commandTaskTarget,
    menu: botMenu,
    selectTaskFromBinding,
  });

  const mutateTask = (operation, requestId) => {
    void requestId;
    return Promise.resolve().then(operation);
  };
  const t = (...args) => interfaceLocalization.forLocale(config.interfaceLanguageSetting?.snapshot().language ?? "ru").text(...args);
  const taskCommand = async ({ message, argument }) => {
    const value = String(argument ?? "").trim();
    const requestId = `telegram:${message.chat.id}:${message.message_id}`;
    if (value.toLowerCase() === "off") {
      await mutateTask(() => taskBoard.setCaptureEnabled(message.chat.id, false), requestId);
      await sendMessage(t("telegram.capture.off"));
      return;
    }
    if (value) {
      const task = await mutateTask(() => taskBoard.create({
        text: value,
        source: "telegram",
        sourceKey: `telegram:${message.chat.id}:${message.message_id}`,
        sourceDetails: { chatId: message.chat.id, messageId: message.message_id, userId: message.from?.id },
      }), requestId);
      await sendMessage(t("telegram.capture.created", { task: task.rawText.slice(0, 300) }));
      return;
    }
    await mutateTask(() => taskBoard.setCaptureEnabled(message.chat.id, true), requestId);
    await sendMessage(t("telegram.capture.on"));
  };
  const telegramMessageController = new TelegramMessageController({
    config,
    menuCommands,
    setChatId,
    findReplyBinding,
    activateBinding: activateMessageBinding,
    notifyTaskSwitch: sendTaskSwitchNotification,
    selectedTurnTarget,
    bindIncomingMessage: bindIncomingTaskMessage,
    enqueueMedia: (...args) => backgroundJobs.enqueue(...args),
    commandHandlers: { ...telegramCommandService.handlers(), task: taskCommand },
    captureTask: async (message, text) => {
      if (!taskBoard.captureEnabled(message.chat.id)) return false;
      const task = await mutateTask(() => taskBoard.create({
        text,
        source: "telegram",
        sourceKey: `telegram:${message.chat.id}:${message.message_id}`,
        sourceDetails: { chatId: message.chat.id, messageId: message.message_id, userId: message.from?.id },
      }), `telegram:${message.chat.id}:${message.message_id}`);
      await sendMessage(t("telegram.capture.created", { task: task.rawText.slice(0, 300) }));
      return true;
    },
    handleBundleText: (message, text) => forwardBundleController.handleText(message, text),
    handleBundleMedia: (message, options) => forwardBundleController.handleImage(message, options),
    handleText: (message, text, target) => startTurn(
      telegramPrompt(message, text),
      [],
      { target },
    ),
    sendMessage,
  });

  const telegramPollingController = new TelegramPollingController({
    telegram,
    config,
    getOffset: updateOffset,
    setOffset: setUpdateOffset,
    setProcessingUpdateId,
    handleMessage: (message) => telegramMessageController.handle(message),
    handleCallback: (callback) => telegramCallbackController.handle(callback),
    sendMessage: sendMessageTo,
    saveState,
    preserveFailedUpdate: (update, error) => failedUpdateStore.add(update, error),
    afterUpdate: async (update) => {
      await acknowledgeApplicationCommands(update);
      if (restartReady()) {
        queueMicrotask(() => void performRestart().catch((error) => {
          console.error("Telegram-triggered restart failed:", error.message);
        }));
      }
    },
    stopping: isStopping,
  });
  const pollTelegram = () => telegramPollingController.run();
  pollTelegram.quiesce = () => telegramPollingController.quiesce();
  pollTelegram.resume = () => telegramPollingController.resume();

  return {
    forwardBundleController,
    pollTelegram,
  };
}
