import { interfaceLocalization } from "../../../assets/web-app/interface-language/index.mjs";

// Dispatches Telegram slash/menu commands into injected application operations.
const COMMANDS = Object.freeze([
  "menu", "keyboard", "start", "help", "agent", "engine", "model", "reasoning", "mode",
  "projects", "folders", "folder", "new", "status", "approvals", "restart", "streams", "tasks", "resume",
  "rename", "archive", "current", "thread", "diff", "cancel",
]);

function requiredFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`${name} is required`);
  return value;
}

export class TelegramCommandService {
  #d;

  constructor(dependencies = {}) {
    for (const name of [
      "sendMessage", "providerTitle", "sendAgentPicker", "sendModelPicker",
      "sendReasoningPicker", "sendModePicker", "sendProjectPicker", "dispatchCommand", "createCurrentTask",
      "messageContext", "activeProvider", "statusSnapshot", "scheduleInteractiveJob",
      "sendStatus", "approvalModeText", "approvalModeKeyboard", "restart", "sendTaskPicker",
      "resumeThread", "renameCurrentTask", "archiveCurrentTask", "sendArchiveMessage",
      "selectedTask", "runForTask", "refreshTaskDiff", "storedTaskDiff", "taskKey",
      "sendLongMessage", "sendRunMessage", "bindIncomingMessage", "startTurn", "prompt",
      "commandTaskTarget", "selectedTurnTarget", "selectTaskFromBinding",
    ]) requiredFunction(dependencies[name], name);
    this.#d = dependencies;
  }

  handlers() {
    return Object.fromEntries(COMMANDS.map((command) => [
      command,
      ({ message, text }) => this.handle(message, text),
    ]));
  }

  async handle(message, text) {
    const d = this.#d;
    const t = (...args) => interfaceLocalization.forLocale(d.getInterfaceLanguage?.() ?? "ru").text(...args);
    if (text === "/menu" || text === "/keyboard") {
      await d.sendMessage(t("telegram.message.menu"), { reply_markup: d.menu });
    } else if (text === "/start" || text === "/help") {
      await d.sendMessage(
        t("telegram.message.start", { agent: d.providerTitle() }) + "\n\n" + t("telegram.message.help"),
        { reply_markup: d.menu },
      );
    } else if (text === "/agent" || text === "/engine") {
      await d.sendAgentPicker();
    } else if (text === "/model") {
      await d.sendModelPicker();
    } else if (text === "/reasoning") {
      await d.sendReasoningPicker();
    } else if (text === "/mode") {
      await d.sendModePicker();
    } else if (text === "/projects" || text === "/folders" || text === "/folder") {
      await d.sendProjectPicker();
    } else if (text === "/new") {
      await d.createCurrentTask(d.messageContext(message));
      await d.sendMessage(t("telegram.message.new", { agent: d.providerTitle() }));
    } else if (text === "/status") {
      const snapshot = d.statusSnapshot(message.chat.id);
      d.scheduleInteractiveJob(t("telegram.keyboard.status"), message.chat.id, () => d.sendStatus(snapshot));
    } else if (text === "/approvals") {
      await d.sendMessage(d.approvalModeText(), { reply_markup: d.approvalModeKeyboard() });
    } else if (text === "/restart") {
      await d.restart();
    } else if (text === "/streams" || text === "/tasks" || text === "/resume") {
      d.scheduleInteractiveJob(t("telegram.job.streams"), message.chat.id, () => d.sendTaskPicker());
    } else if (text.startsWith("/resume ")) {
      const selectedThreadId = text.slice("/resume ".length).trim();
      if (!/^[0-9a-f-]+$/i.test(selectedThreadId)) {
        return d.sendMessage(t("telegram.message.badStreamId"));
      }
      await d.resumeThread(selectedThreadId, { context: d.messageContext(message) });
    } else if (text === "/rename") {
      await d.sendMessage(t("telegram.message.renameHint"));
    } else if (text.startsWith("/rename ")) {
      try {
        const target = d.selectedTurnTarget(message.chat.id);
        if (!target.threadId) throw new Error(t("telegram.message.streamRequired"));
        const result = await d.dispatchCommand(
          "task.rename",
          { title: text.slice("/rename ".length) },
          d.messageContext(message),
          { target: d.commandTaskTarget(target) },
        );
        const title = result.renamedTitle;
        await d.selectTaskFromBinding({ ...target, taskTitle: title }, d.messageContext(message));
        await d.sendMessage(t("telegram.message.renamed", { title }));
      } catch (error) {
        await d.sendMessage(t("telegram.message.renameFailed", { detail: error.message }));
      }
    } else if (text === "/archive") {
      const result = await d.archiveCurrentTask(d.messageContext(message));
      if (!result.archived) {
        if (result.reason === "active-turn") return d.sendMessage(t("telegram.message.finishFirst"));
        if (result.reason === "unsupported") return d.sendMessage(t("telegram.message.codexOnlyArchive"));
        return d.sendMessage(t("telegram.message.streamRequired"));
      }
      await d.sendArchiveMessage(result);
      await d.sendTaskPicker();
    } else if (text === "/current" || text === "/thread") {
      const snapshot = d.statusSnapshot(message.chat.id);
      d.scheduleInteractiveJob(t("telegram.job.current"), message.chat.id, () => d.sendStatus(snapshot));
    } else if (text === "/diff") {
      const target = d.selectedTurnTarget(message.chat.id);
      const run = d.runForTask(target);
      d.scheduleInteractiveJob(t("telegram.job.diff"), message.chat.id, async () => {
        const diff = run ? await d.refreshTaskDiff(run) : d.storedTaskDiff(d.taskKey(target));
        await d.sendLongMessage(diff || t("telegram.message.noDiff"), { maxParts: 8 });
      });
    } else if (text === "/cancel") {
      const target = d.selectedTurnTarget(message.chat.id);
      if (!target.threadId) return d.sendMessage(t("telegram.message.streamIdle"));
      const run = d.runForTask(target);
      const result = await d.dispatchCommand(
        "run.cancel",
        {},
        d.messageContext(message),
        { target: d.commandTaskTarget(target) },
      );
      if (run) await d.sendRunMessage(run, result.message);
      else await d.sendMessage(result.message);
    } else if (text.startsWith("/")) {
      await d.sendMessage(t("telegram.message.unknownCommand"));
    } else {
      const target = d.selectedTurnTarget(message.chat.id);
      await d.bindIncomingMessage(message, text, target);
      await d.startTurn(d.prompt(message, text), [], { target });
    }
  }
}
