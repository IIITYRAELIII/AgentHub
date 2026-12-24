import { interfaceLocalization } from "../../../assets/web-app/interface-language/index.mjs";
// Handles deferred input, forwarded bundles and speech callback routes.
const ROUTE_KINDS = new Set(["forward-bundle", "pending-input", "speech"]);

function requiredFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`${name} is required`);
  return value;
}

export class TelegramInputCallbackService {
  #d;

  constructor(dependencies = {}) {
    for (const name of [
      "telegram", "sendMessageTo", "updateDeferredDesktopReceipt", "cleanupDeferredFiles",
      "saveState", "updateDeferredMessage", "scheduleNextForTask", "selectTaskFromBinding",
      "callbackContext", "showTaskMessage", "scheduleQueuedInput", "startTurn", "startDeferred", "runForTask",
      "describeAttachments", "dispatchApplicationCommand", "activeThreadTitle", "selectedTask",
      "selectedTurnTarget", "speechText", "sendTaskSwitchNotification",
    ]) requiredFunction(dependencies[name], name);
    this.#d = dependencies;
  }

  #text(key, parameters) {
    return interfaceLocalization.forLocale(this.#d.getInterfaceLanguage?.() ?? "ru").text(key, parameters);
  }

  async handle(callback, route) {
    if (!ROUTE_KINDS.has(route?.kind)) return false;
    if (route.kind === "forward-bundle") return this.#forwardBundle(callback, route);
    if (route.kind === "pending-input") return this.#pendingInput(callback, route);
    return this.#speech(callback, route);
  }

  async #forwardBundle(callback, route) {
    const d = this.#d;
    if (!d.forwardBundleController.bundleById(route.id)) {
      await this.#answer(callback, this.#text("telegram.input.bundleProcessed"), true);
      return true;
    }
    await this.#answer(
      callback,
      route.action === "send"
        ? this.#text("telegram.input.bundleSending")
        : route.action === "undo" ? this.#text("telegram.input.bundleUndo") : this.#text("telegram.input.bundleCancel"),
    );
    try {
      const result = route.action === "send"
        ? await d.forwardBundleController.submit(route.id)
        : route.action === "undo"
          ? await d.forwardBundleController.undo(route.id)
          : await d.forwardBundleController.cancel(route.id);
      if (result.status === "missing") return true;
    } catch (error) {
      d.logError?.(`Cannot process forward bundle ${route.id}:`, error.message);
      await d.sendMessageTo(callback.message.chat.id, this.#text("telegram.input.bundleFailed", { detail: error.message }));
    }
    return true;
  }

  async #pendingInput(callback, route) {
    const d = this.#d;
    const { action, id } = route;
    const item = d.pendingInputs.get(id);
    if (!item) {
      await this.#answer(callback, this.#text("telegram.input.savedProcessed"), true);
      return true;
    }
    const binding = {
      streamId: item.streamId ?? null,
      provider: item.provider,
      projectRoot: item.projectRoot,
      threadId: item.threadId,
      taskTitle: item.taskTitle,
    };
    await this.#answer(
      callback,
      action === "new" ? this.#text("telegram.input.creatingStream")
        : action === "queue" ? this.#text("telegram.input.queuing")
          : action === "force" ? this.#text("telegram.input.forceStarting")
            : action === "show" ? this.#text("telegram.input.openingTurn") : this.#text("telegram.input.cancelledShort"),
    );
    try {
      if (action === "cancel") {
        d.pendingInputs.delete(id);
        try {
          await d.saveState();
        } catch (error) {
          d.pendingInputs.set(id, item);
          throw error;
        }
        d.updateDeferredDesktopReceipt(item, "cancelled");
        await d.cleanupDeferredFiles(item);
        await d.updateDeferredMessage(item, this.#text("telegram.input.savedCancelled"));
        d.scheduleNextForTask(item);
        return true;
      }
      if (action === "show") {
        const selected = await d.selectTaskFromBinding(binding, d.callbackContext(callback));
        if (selected.selectionChanged) {
          await d.sendTaskSwitchNotification({ targetChatId: item.chatId, showLastMessage: false });
        }
        await d.showTaskMessage(binding, item.chatId);
        return true;
      }
      if (action === "queue") {
        d.pendingInputs.delete(id);
        d.queuedInputs.set(id, item);
        d.updateDeferredDesktopReceipt(item, "queued");
        await d.saveState();
        await d.updateDeferredMessage(
          item,
          this.#text("telegram.input.queued", { task: item.taskTitle }),
        );
        d.scheduleQueuedInput(item, 500);
        return true;
      }
      if (action === "force") {
        if (item.allowForce !== true) throw new Error("принудительный запуск для этого сообщения не разрешён");
        await d.selectTaskFromBinding(binding, d.callbackContext(callback));
        const outcome = await d.startTurn(item.input, item.temporaryFiles ?? [], {
          forceSpeechButton: item.forceSpeechButton === true,
          target: {
            ...binding,
            chatId: item.chatId,
            modelId: item.modelId,
            reasoningId: item.reasoningId,
            collaborationMode: item.collaborationMode,
            clientUserMessageId: item.clientUserMessageId,
          },
          allowRepositoryConflict: item.conflictKind === "repository",
          allowUnknownExternalActivity: item.conflictKind === "activity-unknown",
          persistentFiles: item.persistentFiles === true,
        });
        if (outcome?.deferred) throw new Error("условие безопасного запуска всё ещё не выполнено");
        const startedRun = d.runForTask(binding);
        if (startedRun && item.persistentFiles) {
          startedRun.messageAttachments = d.describeAttachments(item.temporaryFiles);
        }
        d.pendingInputs.delete(id);
        d.updateDeferredDesktopReceipt(item, "started", startedRun);
        await d.saveState();
        await d.updateDeferredMessage(item, this.#text("telegram.input.confirmed", { task: item.taskTitle }));
        d.scheduleNextForTask(item);
        return true;
      }
      if (!binding.streamId) {
        throw new Error("нельзя безопасно создать новый поток для сообщения без Stream-привязки");
      }
      await d.selectTaskFromBinding(binding, d.callbackContext(callback));
      const createResult = await d.dispatchApplicationCommand("task.create", {
        provider: binding.provider,
        sourceStreamId: binding.streamId,
      }, d.callbackContext(callback));
      const createdTask = createResult?.createdTask ?? {};
      if (!createdTask?.threadId) throw new Error("новый поток не вернул Thread-привязку");
      if (!createdTask.streamId || createdTask.streamId === binding.streamId) {
        throw new Error("новый поток не вернул отдельную Stream-привязку");
      }
      await d.selectTaskFromBinding(createdTask, d.callbackContext(callback));
      const newTaskTitle = d.activeThreadTitle();
      const selectedTarget = d.selectedTurnTarget(item.chatId);
      const newTarget = {
        ...selectedTarget,
        ...createdTask,
        provider: createdTask.provider ?? selectedTarget.provider ?? binding.provider,
        streamId: createdTask.streamId ?? selectedTarget.streamId ?? binding.streamId,
        projectRoot: createdTask.projectRoot ?? selectedTarget.projectRoot ?? item.projectRoot,
        threadId: createdTask.threadId ?? selectedTarget.threadId,
        taskTitle: createdTask.taskTitle ?? createdTask.title ?? newTaskTitle ?? selectedTarget.taskTitle,
      };
      const startedRun = await d.startDeferred({
        ...item,
        ...newTarget,
        chatId: item.chatId,
        input: item.input,
        temporaryFiles: item.temporaryFiles ?? [],
        persistentFiles: item.persistentFiles === true,
        forceSpeechButton: item.forceSpeechButton === true,
      });
      if (startedRun && item.persistentFiles) {
        startedRun.messageAttachments = d.describeAttachments(item.temporaryFiles);
      }
      d.pendingInputs.delete(id);
      d.updateDeferredDesktopReceipt(item, "started", startedRun);
      await d.selectTaskFromBinding(newTarget, d.callbackContext(callback));
      await d.saveState();
      await d.updateDeferredMessage(item, this.#text("telegram.input.newStream", { task: newTaskTitle }));
      d.scheduleNextForTask(item);
      await d.sendTaskSwitchNotification({ targetChatId: item.chatId });
    } catch (error) {
      d.logError?.(`Cannot process pending input ${id}:`, error.message);
      await d.sendMessageTo(item.chatId, this.#text("telegram.input.savedFailed", { detail: error.message }));
    }
    return true;
  }

  async #speech(callback, route) {
    const d = this.#d;
    const text = d.speechText(route.id);
    if (!text) {
      await this.#answer(callback, this.#text("telegram.input.replyUnavailable"), true);
      return true;
    }
    const speechJob = await d.backgroundJobs.enqueue("speech", {
      chatId: callback.message.chat.id,
      text,
    }, callback.message.chat.id, { dedupeKey: `callback:${callback.id}:speech` });
    if (!speechJob) {
      await this.#answer(callback, this.#text("telegram.input.speechQueueFull", { count: d.maxSpeechJobs }), true);
      return true;
    }
    await this.#answer(
      callback,
      d.backgroundJobs.speechPending
        ? this.#text("telegram.input.speechQueued", { count: d.backgroundJobs.speechPending })
        : this.#text("telegram.input.speechPreparing"),
    );
    return true;
  }

  #answer(callback, text, showAlert = false) {
    return this.#d.telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text,
      ...(showAlert ? { show_alert: true } : {}),
    });
  }
}
