import { interfaceLocalization } from "../../../assets/web-app/interface-language/index.mjs";
import { samePath } from "../../infrastructure/filesystem/config.mjs";
import { modelCallbackAction } from "./callback-context.mjs";

export class TelegramSettingsMenu {
  constructor({
    projects,
    codexModels,
    claudeModels,
    claudeModelLabels,
    reasoningEfforts,
    reasoningLabels,
    claudeReasoningEfforts,
    claudeReasoningLabels,
    collaborationModes,
    collaborationModeLabels,
    callbackData,
    sendMessage,
    getInterfaceLanguage = () => "ru",
  }) {
    this.projects = projects;
    this.codexModels = codexModels;
    this.claudeModels = claudeModels;
    this.claudeModelLabels = claudeModelLabels;
    this.reasoningEfforts = reasoningEfforts;
    this.reasoningLabels = reasoningLabels;
    this.claudeReasoningEfforts = claudeReasoningEfforts ?? reasoningEfforts;
    this.claudeReasoningLabels = claudeReasoningLabels ?? reasoningLabels;
    this.collaborationModes = collaborationModes;
    this.collaborationModeLabels = collaborationModeLabels;
    this.callbackData = callbackData;
    this.sendMessage = sendMessage;
    this.getInterfaceLanguage = getInterfaceLanguage;
  }

  text(key, parameters) {
    return interfaceLocalization.forLocale(this.getInterfaceLanguage()).text(key, parameters);
  }

  async projectsPicker({ activeProjectRoot }) {
    const project = this.projects.find((item) => samePath(item.path, activeProjectRoot))
      ?? this.projects[0];
    const keyboard = this.projects.map((item, index) => [{
      text: `${samePath(item.path, activeProjectRoot) ? "✓ " : ""}${item.name}`,
      callback_data: this.callbackData(`p:${index}`),
    }]);
    await this.sendMessage(
      this.text("telegram.picker.project", { project: project.name, path: activeProjectRoot }),
      { reply_markup: { inline_keyboard: keyboard } },
    );
  }

  async agentPicker({ provider }) {
    const keyboard = [
      [{ text: `${provider === "claude" ? "✓ " : ""}Claude Code`, callback_data: this.callbackData("engine:claude") }],
      [{ text: `${provider === "codex" ? "✓ " : ""}Codex`, callback_data: this.callbackData("engine:codex") }],
    ];
    await this.sendMessage(
      this.text("telegram.picker.agent", { agent: provider === "codex" ? "Codex" : "Claude Code" }),
      { reply_markup: { inline_keyboard: keyboard } },
    );
  }

  async modelPicker({ provider, codexModel, claudeModel, codexModelLabel }) {
    if (provider === "codex") {
      const keyboard = this.codexModels.map((model) => [{
        text: `${model.value === codexModel ? "? " : ""}${model.label}`,
        callback_data: this.callbackData(modelCallbackAction("codex", model.value)),
      }]);
      await this.sendMessage(
        this.text("telegram.picker.codexModel", { model: codexModelLabel }),
        { reply_markup: { inline_keyboard: keyboard } },
      );
      return;
    }
    const keyboard = this.claudeModels.map((value) => [{
      text: `${value === claudeModel ? "✓ " : ""}${this.claudeModelLabels[value]}`,
      callback_data: this.callbackData(modelCallbackAction("claude", value)),
    }]);
    await this.sendMessage(
      this.text("telegram.picker.claudeModel", { model: this.claudeModelLabels[claudeModel] }),
      { reply_markup: { inline_keyboard: keyboard } },
    );
  }

  async reasoningPicker({ provider, value }) {
    const prefix = provider === "codex" ? "codex-reasoning" : "claude-reasoning";
    const efforts = provider === "codex" ? this.reasoningEfforts : this.claudeReasoningEfforts;
    const labels = provider === "codex" ? this.reasoningLabels : this.claudeReasoningLabels;
    const keyboard = efforts.map((item) => [{
      text: `${item === value ? "✓ " : ""}${labels[item]}`,
      callback_data: this.callbackData(`${prefix}:${item}`),
    }]);
    const key = provider === "codex" ? "telegram.picker.codexReasoning" : "telegram.picker.claudeReasoning";
    await this.sendMessage(
      this.text(key, { value: labels[value] }),
      { reply_markup: { inline_keyboard: keyboard } },
    );
  }

  async collaborationModePicker({ provider, value }) {
    const prefix = provider === "codex" ? "codex-mode" : "claude-mode";
    const keyboard = [this.collaborationModes.map((item) => ({
      text: `${item === value ? "✓ " : ""}${this.collaborationModeLabels[item]}`,
      callback_data: this.callbackData(`${prefix}:${item}`),
    }))];
    const key = provider === "codex" ? "telegram.picker.codexMode" : "telegram.picker.claudeMode";
    await this.sendMessage(
      this.text(key, { value: this.collaborationModeLabels[value] }),
      { reply_markup: { inline_keyboard: keyboard } },
    );
  }
}
