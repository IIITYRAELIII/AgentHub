import { interfaceLocalization } from "../../../assets/web-app/interface-language/index.mjs";

export function formatCommandApproval(params, run = null, activeProjectRoot = "", language = "ru") {
  const t = interfaceLocalization.forLocale(language).text;
  const command = params.command ?? t("telegram.approval.unspecified");
  const cwd = params.cwd ?? run?.projectRoot ?? activeProjectRoot;
  const reason = params.reason ? "\n" + t("telegram.approval.reason", { reason: params.reason }) : "";
  return t("telegram.approval.command") + "\n\n" + command + "\n\n"
    + t("telegram.status.directory", { path: cwd }) + reason;
}

export function formatFileApproval(params, language = "ru") {
  const t = interfaceLocalization.forLocale(language).text;
  const reason = params.reason ? "\n" + t("telegram.approval.reason", { reason: params.reason }) : "";
  return t("telegram.approval.files") + reason + "\n\n" + t("telegram.approval.diffHint");
}

export function formatApprovalMode({ provider, autoApprove, autoApproveOnStart, claudePermissionMode, language = "ru" }) {
  const t = interfaceLocalization.forLocale(language).text;
  if (provider !== "codex") {
    return autoApprove
      ? t("telegram.approval.claudeAuto")
      : t("telegram.approval.claudeManual", { mode: claudePermissionMode });
  }
  if (!autoApprove) return t("telegram.approval.codexManual");
  return t(autoApproveOnStart ? "telegram.approval.codexAutoDefault" : "telegram.approval.codexAutoTemporary");
}

export function approvalModeKeyboard({ autoApprove, callback, language = "ru" }) {
  const t = interfaceLocalization.forLocale(language).text;
  return {
    inline_keyboard: [[
      { text: t(autoApprove ? "telegram.approval.autoOn" : "telegram.approval.enableAuto"), callback_data: callback("approval-mode:auto") },
      { text: t(autoApprove ? "telegram.approval.restoreManual" : "telegram.approval.manualOn"), callback_data: callback("approval-mode:manual") },
    ]],
  };
}
