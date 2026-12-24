import { interfaceLocalization } from "../../../assets/web-app/interface-language/index.mjs";
import { rateLimitResetCreditSummary } from "../../infrastructure/persistence/rate-limit-history.mjs";
import { taskViewCallbackData } from "./task-view-callback.mjs";

function escapeTelegramHtml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function formatResetRemaining(resetsAtSeconds, nowMs = Date.now(), language = "ru") {
  const t = interfaceLocalization.forLocale(language).text;
  const resetsAtMs = Number(resetsAtSeconds) * 1000;
  if (!Number.isFinite(resetsAtMs)) return "";
  const diffMs = resetsAtMs - nowMs;
  if (diffMs <= 0) return t("telegram.limits.now");

  const totalMinutes = Math.ceil(diffMs / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days) parts.push(t("telegram.limits.day", { count: days }));
  if (hours) parts.push(t("telegram.limits.hour", { count: hours }));
  if (!days && minutes) parts.push(t("telegram.limits.minute", { count: minutes }));
  return parts.join(" ") || t("telegram.limits.lessThanMinute");
}

function percent(value, language) {
  if (language === "ru") return value.toFixed(1) + "%";
  return interfaceLocalization.forLocale(language).formatNumber(value / 100, {
    style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1,
  });
}

function formatWindow(window, nowMs, language) {
  const t = interfaceLocalization.forLocale(language).text;
  const used = Number(window?.usedPercent ?? 0);
  const remaining = Math.max(0, 100 - used);
  const reset = window?.resetsAt ? formatResetRemaining(window.resetsAt, nowMs, language) : t("common.unknown");
  return `${percent(remaining, language)} - ${reset}`;
}

function codexLimitName(bucket) {
  const name = bucket.limitName || bucket.limitId || "CODEX";
  const id = String(bucket.limitId ?? name).toLowerCase();
  if (id === "codex") return "CODEX";
  if (id === "spark" || String(name).toLowerCase().includes("spark")) return "Spark";
  return name;
}

function formatResetCreditDeadline(value, nowMs, language) {
  if (!value) return "";
  const expiresAt = new Date(value);
  if (Number.isNaN(expiresAt.getTime())) return "";
  const now = new Date(nowMs);
  const includeYear = expiresAt.getFullYear() !== now.getFullYear();
  const formatted = expiresAt.toLocaleDateString(language, {
    day: "numeric",
    month: "short",
    ...(includeYear ? { year: "numeric" } : {}),
  });
  return language === "ru" && includeYear ? formatted.replace(/\s+г\.$/u, "") : formatted;
}

export function formatCodexRateLimits(result, nowMs = Date.now(), language = "ru") {
  const t = interfaceLocalization.forLocale(language).text;
  const buckets = result.rateLimitsByLimitId
    ? Object.values(result.rateLimitsByLimitId)
    : result.rateLimits
      ? [result.rateLimits]
      : [];
  if (!buckets.length) return t("telegram.limits.codexUnavailable");

  buckets.sort((left, right) => (left.limitId === "codex" ? -1 : right.limitId === "codex" ? 1 : 0));
  const lines = [];
  for (const bucket of buckets) {
    const window = bucket.primary;
    if (window) lines.push(`${codexLimitName(bucket)} - ${formatWindow(window, nowMs, language)}`);
    else lines.push(codexLimitName(bucket));
    if (bucket.rateLimitReachedType) lines.push(t("telegram.limits.reached", { type: bucket.rateLimitReachedType }));
  }
  const resetCredits = rateLimitResetCreditSummary(result, nowMs);
  if (resetCredits.availableCount != null) {
    lines.push(t("telegram.limits.resetCredits", { count: resetCredits.availableCount }));
    const deadline = formatResetCreditDeadline(resetCredits.nearestExpiresAt, nowMs, language);
    if (deadline) lines.push(t("telegram.limits.resetUntil", { date: deadline }));
  }
  return lines.join("\n");
}

export function parseClaudeResetTime(value, nowMs = Date.now()) {
  const match = String(value ?? "").match(/^([A-Z][a-z]{2}) (\d{1,2}), (\d{1,2}):(\d{2})(am|pm)/);
  if (!match) return null;
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(match[1]);
  if (month < 0) return null;
  let hour = Number(match[3]) % 12;
  if (match[5] === "pm") hour += 12;
  const now = new Date(nowMs);
  let reset = new Date(now.getFullYear(), month, Number(match[2]), hour, Number(match[4]));
  if (reset.getTime() < now.getTime() - 86400000) {
    reset = new Date(now.getFullYear() + 1, month, Number(match[2]), hour, Number(match[4]));
  }
  return Math.floor(reset.getTime() / 1000);
}

function formatClaudeWindow(limit, nowMs, language) {
  const t = interfaceLocalization.forLocale(language).text;
  const remaining = Math.max(0, 100 - limit.usedPercent);
  const resetAt = parseClaudeResetTime(limit.resetsText, nowMs);
  return `${percent(remaining, language)} - ${resetAt ? formatResetRemaining(resetAt, nowMs, language) : t("common.unknown")}`;
}

export function formatClaudeRateLimits(limits, nowMs = Date.now(), language = "ru") {
  const t = interfaceLocalization.forLocale(language).text;
  if (!limits.length) return t("telegram.limits.claudeUnavailable");

  const sharedLimits = limits.filter((item) => !item.model);
  const sharedLimit = sharedLimits.find((item) => item.kind === "week (all models)")
    ?? sharedLimits.at(-1);
  const sessionLimit = sharedLimits.find((item) => item.kind === "session");
  const lines = sharedLimit
    ? [`CLAUDE - ${formatClaudeWindow(sharedLimit, nowMs, language)}`]
    : ["CLAUDE"];
  if (sessionLimit && sessionLimit !== sharedLimit) {
    lines.push(`${t("telegram.limits.session")} - ${formatClaudeWindow(sessionLimit, nowMs, language)}`);
  }
  for (const limit of limits.filter((item) => item.model)) {
    const modelLimit = limit.resetsText || !sharedLimit
      ? limit
      : { ...limit, resetsText: sharedLimit.resetsText };
    lines.push(`${limit.model} - ${formatClaudeWindow(modelLimit, nowMs, language)}`);
  }
  return lines.join("\n");
}

export function formatStatusMessage({
  provider,
  busy,
  runningTasks = [],
  model,
  reasoning,
  mode,
  task,
  project,
  limits,
  showTaskButtons = false,
  language = "ru",
}) {
  const t = interfaceLocalization.forLocale(language).text;
  const running = Array.isArray(runningTasks)
    ? runningTasks
    : Array.from({ length: Number(runningTasks) || 0 }, () => "");
  const taskHeading = showTaskButtons
    ? `\n\n<b>${t("telegram.status.recentStreams", { count: running.length })}</b>`
    : "";
  const projectLine = project ? `\n${t("telegram.status.directory", { path: escapeTelegramHtml(project) })}` : "";
  return `${escapeTelegramHtml(provider)}: ${escapeTelegramHtml(model)} - ${escapeTelegramHtml(reasoning)}\n` +
    `${escapeTelegramHtml(mode)} | ${t(busy ? "telegram.status.busy" : "telegram.status.ready")}\n\n` +
    `${t("telegram.status.stream", { task: escapeTelegramHtml(task) })}${projectLine}\n\n` +
    `${t("telegram.status.limits")}\n${escapeTelegramHtml(limits)}${taskHeading}`;
}

export function formatProgressHeading({
  done = false,
  provider,
  model,
  reasoning,
  runtime = null,
  task,
  project = null,
}) {
  const projectSuffix = project ? ` ${project}` : "";
  const runtimeLine = runtime ? `\n⚙ ${runtime}` : "";
  const modelText = String(model ?? "").trim();
  const reasoningText = String(reasoning ?? "").trim();
  const details = modelText
    ? ` · ${modelText}${reasoningText ? ` - ${reasoningText}` : ""}`
    : reasoningText ? ` · ${reasoningText}` : "";
  return `${done ? "✅" : "⏳"} ${provider}${details}${projectSuffix}\n` +
    `🧵 ${task}${runtimeLine}`;
}

export function statusHeaderFileName(provider) {
  return String(provider).toLowerCase() === "codex"
    ? "codex-header.png"
    : "claude-header.png";
}

export function formatRestartCompleteMessage({
  provider,
  task,
  runningTasks = 0,
  language = "ru",
}) {
  const t = interfaceLocalization.forLocale(language).text;
  const count = Math.max(0, Number(runningTasks) || 0);
  return `✅ <b>${t("telegram.restart.done")}</b>\n\n` +
    `${t("telegram.status.agent", { agent: escapeTelegramHtml(provider) })}\n` +
    `${t("telegram.status.stream", { task: escapeTelegramHtml(task || t("telegram.status.noSelectedRestart")) })}\n` +
    t("telegram.restart.restored", { count });
}

export function formatArchiveMessage({ archivedTask, activeTask, language = "ru" }) {
  const t = interfaceLocalization.forLocale(language).text;
  const archived = t("telegram.notice.archived", { task: archivedTask });
  const active = activeTask
    ? t("telegram.notice.active", { task: activeTask })
    : t("telegram.notice.noActive");
  return `${archived}\n${active}`;
}

export function formatTaskSwitchMessage({ task, project, showProject, model, reasoning, language = "ru" }) {
  const heading = interfaceLocalization.forLocale(language).text("telegram.notice.switched");
  const taskText = escapeTelegramHtml(task);
  const settingsText = model && reasoning
    ? `\n${escapeTelegramHtml(model)} - ${escapeTelegramHtml(reasoning)}`
    : "";
  if (!showProject) return `${heading}\n\n<b>${taskText}</b>${settingsText}`;
  return `${heading}\n\n<b>${escapeTelegramHtml(project)}</b>\n<i>${taskText}</i>${settingsText}`;
}

export function formatTaskAlreadySelectedMessage({ task, project, showProject, model, reasoning, language = "ru" }) {
  const heading = interfaceLocalization.forLocale(language).text("telegram.notice.alreadySelected");
  const taskText = escapeTelegramHtml(task);
  const settingsText = model && reasoning
    ? `\n${escapeTelegramHtml(model)} - ${escapeTelegramHtml(reasoning)}`
    : "";
  if (!showProject) return `${heading}\n\n<b>${taskText}</b>${settingsText}`;
  return `${heading}\n\n<b>${escapeTelegramHtml(project)}</b>\n<i>${taskText}</i>${settingsText}`;
}

export function showLastMessageReplyMarkup(binding = null, language = "ru") {
  return {
    inline_keyboard: [[{
      text: interfaceLocalization.forLocale(language).text("telegram.notice.showMessage"),
      callback_data: taskViewCallbackData({ action: "show", ...binding }) ?? "show-message",
    }]],
  };
}
