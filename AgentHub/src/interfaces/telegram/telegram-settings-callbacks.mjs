// Handles settings-only callback routes after transport-level parsing.
import { interfaceLocalization } from "../../../assets/web-app/interface-language/index.mjs";
import { modelCallbackAction } from "./callback-context.mjs";

const ROUTE_KINDS = new Set([
  "approval-mode",
  "project",
  "engine",
  "codex-model",
  "codex-reasoning",
  "codex-mode",
  "claude-reasoning",
  "claude-mode",
  "claude-model",
]);

function requiredFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`${name} is required`);
  return value;
}

export class TelegramSettingsCallbackService {
  #d;

  constructor(dependencies = {}) {
    for (const name of [
      "telegram", "dispatchSetting", "sendMessage", "formatApprovalMode",
      "approvalModeKeyboard", "providerTitle", "activeProject", "activeProvider",
      "selectTaskFromBinding", "callbackContext",
      "autoApprove", "codexModel", "codexModelLabel", "codexReasoningEffort",
      "codexCollaborationMode", "claudeModel", "claudeReasoningEffort",
      "claudeCollaborationMode",
    ]) requiredFunction(dependencies[name], name);
    this.#d = dependencies;
  }

  async handle(callback, route) {
    if (!ROUTE_KINDS.has(route?.kind)) return false;
    const d = this.#d;
    const t = interfaceLocalization.forLocale(d.getInterfaceLanguage?.() ?? "ru").text;
    if (route.kind === "approval-mode") {
      await d.dispatchSetting(callback, "approvalMode", route.mode);
      await d.telegram("answerCallbackQuery", {
        callback_query_id: callback.id,
        text: d.autoApprove() ? t("telegram.settings.autoOn") : t("telegram.settings.manualOn"),
      });
      await d.telegram("editMessageText", {
        chat_id: callback.message.chat.id,
        message_id: callback.message.message_id,
        text: d.formatApprovalMode(),
        reply_markup: d.approvalModeKeyboard(),
      });
      return true;
    }
    if (route.kind === "project") {
      try {
        const project = d.projects[route.index];
        if (!project) throw new Error("unknown project");
        const result = await d.dispatchSetting(callback, "project", project.path);
        if (result.setting.changed) await this.#syncTaskSelection(callback, result);
        await d.telegram("answerCallbackQuery", {
          callback_query_id: callback.id,
          text: result.setting.changed ? t("telegram.settings.folderChanged") : t("telegram.settings.folderSame"),
        });
        await this.#closeMenu(callback);
        if (result.setting.changed) {
          await d.sendMessage(t("telegram.settings.folderSelected", { name: project.name, path: project.path, agent: d.providerTitle() }));
        }
      } catch (error) {
        await d.telegram("answerCallbackQuery", {
          callback_query_id: callback.id,
          text: t("telegram.settings.projectFailed"),
          show_alert: true,
        });
        await d.sendMessage(t("telegram.settings.folderError", { detail: error.message }));
      }
      return true;
    }
    if (route.kind === "engine") {
      try {
        const result = await d.dispatchSetting(callback, "provider", route.provider);
        if (result.setting.changed) await this.#syncTaskSelection(callback, result);
        await d.telegram("answerCallbackQuery", {
          callback_query_id: callback.id,
          text: result.setting.changed ? t("telegram.settings.agentChanged") : t("telegram.settings.agentSame"),
        });
        await this.#closeMenu(callback);
        if (result.setting.changed) {
          await d.sendMessage(t("telegram.settings.agentSelected", { agent: d.providerTitle(), project: d.activeProject().name }));
        }
      } catch (error) {
        await d.telegram("answerCallbackQuery", {
          callback_query_id: callback.id,
          text: t("telegram.settings.agentFailed"),
          show_alert: true,
        });
        await d.sendMessage(t("telegram.settings.agentError", { detail: error.message }));
      }
      return true;
    }
    if (route.kind === "codex-model") {
      const model = await this.#resolveModel(callback, route, "codex", t);
      if (!model) return true;
      await this.#model(callback, model, t, {
        provider: "Codex",
        success: t("telegram.settings.codexModelChanged"),
        unchanged: t("telegram.settings.codexModelSame"),
        failed: t("telegram.settings.codexModelFailed"),
        message: () => t("telegram.settings.codexModel", { model: d.codexModelLabel(d.codexModel()) }),
      });
      return true;
    }
    if (route.kind === "claude-model") {
      const model = await this.#resolveModel(callback, route, "claude", t);
      if (!model) return true;
      await this.#model(callback, model, t, {
        provider: "Claude Code",
        success: t("telegram.settings.claudeModelChanged"),
        unchanged: t("telegram.settings.claudeModelSame"),
        failed: t("telegram.settings.claudeModelFailed"),
        message: () => t("telegram.settings.claudeModel", { model: d.claudeModelLabels[d.claudeModel()] }),
      });
      return true;
    }
    const isReasoning = route.kind.endsWith("-reasoning");
    const provider = route.kind.startsWith("codex-") ? "Codex" : "Claude Code";
    const setting = isReasoning ? "reasoning" : "mode";
    try {
      const result = await d.dispatchSetting(callback, setting, route.value);
      await d.telegram("answerCallbackQuery", {
        callback_query_id: callback.id,
        text: result.setting.changed
          ? isReasoning ? t("telegram.settings.reasoningChanged") : t("telegram.settings.modeChanged", { agent: provider === "Codex" ? "Codex" : "Claude" })
          : isReasoning ? t("telegram.settings.reasoningSame") : t("telegram.settings.modeSame"),
      });
      await this.#closeMenu(callback);
      if (result.setting.changed) {
        const value = isReasoning
          ? d.reasoningLabels[provider === "Codex" ? d.codexReasoningEffort() : d.claudeReasoningEffort()]
          : d.collaborationModeLabels[provider === "Codex" ? d.codexCollaborationMode() : d.claudeCollaborationMode()];
        await d.sendMessage(t(isReasoning ? "telegram.settings.reasoningSet" : "telegram.settings.modeSet", { agent: provider, value }));
      }
    } catch (error) {
      await d.telegram("answerCallbackQuery", {
        callback_query_id: callback.id,
        text: isReasoning ? t("telegram.settings.reasoningFailed") : t("telegram.settings.modeFailed"),
        show_alert: true,
      });
      await d.sendMessage(t(isReasoning ? "telegram.settings.reasoningError" : "telegram.settings.modeError", { agent: provider, detail: error.message }));
    }
    return true;
  }

  async #model(callback, model, t, labels) {
    const d = this.#d;
    try {
      const result = await d.dispatchSetting(callback, "model", model);
      await d.telegram("answerCallbackQuery", {
        callback_query_id: callback.id,
        text: result.setting.changed ? labels.success : labels.unchanged,
      });
      await this.#closeMenu(callback);
      if (result.setting.changed) await d.sendMessage(labels.message());
    } catch (error) {
      await d.telegram("answerCallbackQuery", {
        callback_query_id: callback.id,
        text: labels.failed,
        show_alert: true,
      });
      await d.sendMessage(t("telegram.settings.modelError", { agent: labels.provider, detail: error.message }));
    }
  }

  async #resolveModel(callback, route, provider, t) {
    if (!route.modelDigest) return route.model;
    const values = provider === "codex"
      ? this.#d.codexModels?.map((model) => model.value)
      : this.#d.claudeModels;
    const action = `${provider === "codex" ? "cm" : "am"}:${route.modelDigest}`;
    const matches = [...(values ?? [])].filter((value) => modelCallbackAction(provider, value) === action);
    if (matches.length === 1) return matches[0];
    await this.#d.telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: t("telegram.settings.menuExpired"),
      show_alert: true,
    });
    return null;
  }

  async #syncTaskSelection(callback, result) {
    const selected = result?.selected;
    if (!selected?.provider || !selected?.projectRoot) {
      throw new Error("новый поток не содержит точной привязки");
    }
    await this.#d.selectTaskFromBinding({
      ...selected,
      taskTitle: selected.title,
    }, this.#d.callbackContext(callback));
  }

  #closeMenu(callback) {
    return this.#d.telegram("editMessageReplyMarkup", {
      chat_id: callback.message.chat.id,
      message_id: callback.message.message_id,
      reply_markup: { inline_keyboard: [] },
    });
  }
}
