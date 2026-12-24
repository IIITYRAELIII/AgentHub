import path from "node:path";
import { interfaceLocalization } from "../../assets/web-app/interface-language/index.mjs";

import { CODEX_REASONING_EFFORTS } from "../providers/codex/codex-settings.mjs";
import { orderCodexModels } from "../domain/codex-model-order.mjs";
import {
  CLAUDE_MODEL_ALIASES,
  CLAUDE_MODEL_LABELS,
  claudeModelLabel,
  CLAUDE_REASONING_EFFORTS,
  CLAUDE_REASONING_LABELS,
  isRetiredCodexModel,
} from "../domain/agent-runtime-settings.mjs";

const AGENT_ICONS = ["👾", "🦉", "🐙", "🕶️", "🚀", "⚡", "💻", "🔮", "🛰️", "🔥", "✨"];

export function createHubStaticSettings(config, agentHubRoot) {
  const claudeModels = [...CLAUDE_MODEL_ALIASES];
  const claudeModelLabels = CLAUDE_MODEL_LABELS;
  const codexModels = orderCodexModels(config.codexModels);
  if (!config.codexModels.length) codexModels.push({ value: "gpt-5.6-terra", label: "GPT-5.6 Terra" });
  const normalizeCodexModel = (value) => {
    const requested = String(value ?? "").toLowerCase();
    const codexModelAliases = new Map(codexModels.flatMap((model) => ([
      [String(model.value).toLowerCase(), model.value],
      [String(model.label).toLowerCase(), model.value],
    ])));
    // A saved provider ID may precede this startup's asynchronous discovery.
    // Preserve it verbatim; only the live picker grants new selections.
    return codexModelAliases.get(requested)
      ?? ((/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(requested))
        ? requested : codexModels[0]?.value ?? config.codexModels[0]?.value);
  };
  const codexModelLabel = (value) => (
    codexModels.find((model) => model.value === value)?.label ?? value
  );
  // Picker availability cannot authorize replacing an explicit retired default.
  // Retain that ID so the provider owner refuses dispatch until a user chooses.
  const defaultCodexModel = isRetiredCodexModel(config.codexModel)
    || codexModels.some((model) => model.value === config.codexModel)
    ? config.codexModel : codexModels[0]?.value ?? config.codexModels[0]?.value;
  const defaultCodexReasoningEffort = CODEX_REASONING_EFFORTS.includes(config.codexReasoningEffort)
    ? config.codexReasoningEffort
    : "high";
  const agentIcon = AGENT_ICONS[Math.floor(Math.random() * AGENT_ICONS.length)];
  const currentLanguage = () => config.interfaceLanguageSetting?.snapshot().language ?? "ru";
  const botCommands = [
    "menu", "agent", "model", "reasoning", "mode", "projects", "new", "streams", "resume", "rename",
    "archive", "status", "approvals", "restart", "diff", "cancel", "help",
  ].map(command => ({
    command,
    get description() {
      return interfaceLocalization.forLocale(currentLanguage()).text(`telegram.command.${command}`);
    },
  }));
  const keyboardLayout = [
    [[agentIcon, "agent"], ["🎛", "model"], ...(config.showProjectButton ? [["📁", "project"]] : [])],
    [["🧠", "reasoning"], ["🛠", "mode"]],
    [["📋", "streams"], ["ℹ️", "status"], ["🔐", "approvals"]],
    [["⛔", "cancel"], ["❓", "help"], ["🔄", "restart"]],
  ];
  const keyboardText = (translator, icon, key) => `${icon} ${translator.text(`telegram.keyboard.${key}`)}`;
  const botMenu = {
    get keyboard() {
      const translator = interfaceLocalization.forLocale(currentLanguage());
      return keyboardLayout.map(row => row.map(([icon, key]) => ({ text: keyboardText(translator, icon, key) })));
    },
    resize_keyboard: true,
    is_persistent: true,
  };
  const menuCommands = new Map([
    ...AGENT_ICONS.map((icon) => [`${icon} Агент`, "/agent"]),
    ["🧑‍💻 Агент", "/agent"], ["🤖 Движок", "/agent"],
    ["🎛 Модель", "/model"], ["🧠 Мощь дум", "/reasoning"],
    ["🧠 Сила дум", "/reasoning"], ["🛠 Plan/Work", "/mode"],
    ["📁 Папка", "/projects"], ["📁 Проект", "/projects"],
    ["🆕 Новая", "/new"], ["🆕 Новая задача", "/new"],
    ["📥 Задача", "/task"],
    ["📋 Потоки", "/streams"], ["📋 Задачи", "/tasks"], ["🎯 Текущая", "/current"],
    ["🧵 Поток", "/thread"], ["🧵 Поток Codex", "/thread"],
    ["ℹ️ Статус", "/status"], ["📝 Изменения", "/diff"],
    ["🔐 Доступ", "/approvals"], ["🔐 Подтверждения", "/approvals"],
    ["🔄 Перезапустить", "/restart"], ["🔄 Рестарт", "/restart"],
    ["⛔ Стоп", "/cancel"], ["⛔ Остановить", "/cancel"],
    ["❓ Помощь", "/help"],
    ...interfaceLocalization.languages.flatMap(language => {
      const translator = interfaceLocalization.forLocale(language);
      const project = ["📁", "project"];
      const keys = [...keyboardLayout.flat(), project];
      return [
        ...keys.map(([icon, key]) => [
          keyboardText(translator, icon, key), key === "project" ? "/projects" : `/${key}`,
        ]),
        ...AGENT_ICONS.map(icon => [keyboardText(translator, icon, "agent"), "/agent"]),
      ];
    }),
  ]);

  return {
    globalWorkLogProjectRoots: [
      ...config.projects.map((project) => project.path),
    ],
    journalDatabaseFile: path.join(config.dataDir, "journal.sqlite"),
    legacyWorkLogLedgerFile: path.join(config.dataDir, "work-log-usage.json"),
    legacyWorkLogFile: path.join(config.projectRoot, "WORK_LOG.md"),
    claudeModels,
    claudeModelLabels,
    claudeModelLabel,
    claudeReasoningEfforts: CLAUDE_REASONING_EFFORTS,
    claudeReasoningLabels: CLAUDE_REASONING_LABELS,
    codexModels,
    normalizeCodexModel,
    codexModelLabel,
    defaultCodexModel,
    defaultCodexReasoningEffort,
    projects: config.projects,
    defaultProjectRoot: config.projectRoot,
    stateFile: config.stateFile,
    stateBackupFile: `${config.stateFile}.bak`,
    deliveryOutboxDirectory: config.deliveryOutboxDir,
    backgroundJobsDirectory: path.join(config.dataDir, "background-jobs"),
    failedUpdatesDirectory: path.join(config.dataDir, "failed-updates"),
    instanceLockFile: path.join(config.dataDir, "bot.lock"),
    pinnedTaskTitlesFile: path.join(config.dataDir, "pinned-task-titles.json"),
    taskSyncFile: path.join(config.dataDir, "task-sync.json"),
    taskDiffsFile: path.join(config.dataDir, "task-diffs.json"),
    exchangeRatesFile: path.join(config.dataDir, "exchange-rates.json"),
    statusHeaderDirectory: path.join(agentHubRoot, "assets", "status"),
    telegramLimit: 3900,
    threadListLimit: 10,
    taskPickerPageSize: 8,
    maxDeferredInputs: 500,
    maxBackgroundMediaJobs: 20,
    maxBackgroundSpeechJobs: 10,
    maxInteractiveJobs: 10,
    botCommands,
    botMenu,
    menuCommands,
  };
}
