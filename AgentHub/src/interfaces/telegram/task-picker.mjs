import { interfaceLocalization } from "../../../assets/web-app/interface-language/index.mjs";
import {
  taskCatalogCallback,
} from "./task-catalog-presentation.mjs";
import { catalogEntryIsSelected } from "../../domain/task-catalog-identity.mjs";
import { taskDisplayTitle } from "../../domain/task-display-title.mjs";
import {
  taskExecutionRunningEmoji,
  taskExecutionRuntimeShortLabel,
} from "../../domain/task-execution-owner.mjs";

export function taskPickerButtonText(entry, selectedTask, {
  showProject = false,
} = {}) {
  const selected = selectedTask && catalogEntryIsSelected(entry, selectedTask) ? "✓ " : "";
  const running = entry.running
    ? `${taskExecutionRunningEmoji(entry.executionOwner, "⏳")} `
    : entry.activityUnknown ? "❔ " : "";
  const runtime = entry.running ? `${taskExecutionRuntimeShortLabel(entry.executionOwner)} · ` : "";
  const provider = entry.provider === "codex" ? "Codex" : "Claude";
  const project = showProject ? `${entry.projectName} · ` : "";
  return `${selected}${running}${runtime}${provider} · ${project}${taskDisplayTitle(entry)}`.slice(0, 90);
}

export function buildTaskPicker({
  catalog,
  selectedTask,
  page = 0,
  pageSize = 8,
  showProject = false,
  providerTitle,
  projectName,
  newTaskCallback,
  archiveCallback = null,
  language = "ru",
}) {
  const t = interfaceLocalization.forLocale(language).text;
  const pageCount = Math.max(1, Math.ceil(catalog.length / pageSize));
  const safePage = Math.max(0, Math.min(Number(page) || 0, pageCount - 1));
  const visible = catalog.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const keyboard = visible.map((entry) => [{
    text: taskPickerButtonText(entry, selectedTask, { showProject }),
    callback_data: taskCatalogCallback(entry),
  }]);
  if (pageCount > 1) {
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "←", callback_data: `tasks-page:${safePage - 1}` });
    navigation.push({ text: `${safePage + 1}/${pageCount}`, callback_data: `tasks-page:${safePage}` });
    if (safePage + 1 < pageCount) navigation.push({ text: "→", callback_data: `tasks-page:${safePage + 1}` });
    keyboard.push(navigation);
  }
  keyboard.push([{
    text: t("telegram.taskPicker.new", { agent: providerTitle, project: projectName }),
    callback_data: newTaskCallback,
  }]);
  if (archiveCallback) {
    keyboard.push([{
      text: t("telegram.taskPicker.archive"),
      callback_data: archiveCallback,
    }]);
  }
  const runningCount = catalog.filter((entry) => entry.running).length;
  return {
    text: catalog.length
      ? t("telegram.taskPicker.list", { total: catalog.length, running: runningCount })
      : t("telegram.taskPicker.empty"),
    replyMarkup: { inline_keyboard: keyboard },
    page: safePage,
    pageCount,
  };
}

export class TelegramTaskPickerService {
  constructor({
    refreshCatalog,
    selectedTask,
    pageSize,
    showProject,
    providerTitle,
    projectName,
    newTaskCallback,
    archiveCallback,
    getInterfaceLanguage = () => "ru",
    editMessage,
    sendMessage,
  }) {
    Object.assign(this, {
      refreshCatalog,
      selectedTask,
      pageSize,
      showProject,
      providerTitle,
      projectName,
      newTaskCallback,
      archiveCallback,
      getInterfaceLanguage,
      editMessage,
      sendMessage,
    });
  }

  async send({ editMessage = null, page = 0 } = {}) {
    const view = buildTaskPicker({
      catalog: await this.refreshCatalog(),
      selectedTask: this.selectedTask(),
      page,
      pageSize: this.pageSize,
      showProject: this.showProject(),
      providerTitle: this.providerTitle(),
      projectName: this.projectName(),
      newTaskCallback: this.newTaskCallback(),
      archiveCallback: this.archiveCallback(),
      language: this.getInterfaceLanguage(),
    });
    if (editMessage) await this.editMessage(editMessage, view);
    else await this.sendMessage(view);
    return view;
  }
}
