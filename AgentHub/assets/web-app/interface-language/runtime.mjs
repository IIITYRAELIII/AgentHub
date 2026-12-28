export function createInterfaceLocalization(dictionaries) {
  const languageNames = Object.freeze({
    ru: "Русский",
    en: "English",
    es: "Español",
    fr: "Français",
    de: "Deutsch",
    "zh-Hans": "简体中文",
  });
  const languages = Object.freeze(Object.keys(languageNames));
  const translators = new Map();
  const isPreference = value => value === "system" || languages.includes(value);
  const preference = value => isPreference(value) ? value : "ru";
  const automaticLocale = value => {
    try {
      const language = new Intl.Locale(value);
      if (language.language === "zh") {
        const simplified = language.script ? language.script === "Hans"
          : !language.region || ["CN", "SG", "MY"].includes(language.region);
        return simplified ? "zh-Hans" : "en";
      }
      return Object.hasOwn(languageNames, language.language) ? language.language : "en";
    } catch {
      return "en";
    }
  };

  const activityCopyKeys = new Map([
    ["Выполненные действия", "chat.streamList.completedActions"],
    ["Вызовы инструментов", "chat.activity.toolCalls"],
    ["Рассуждения", "chat.providerTimeline.reasoning"],
    ["Ожидаем обновления от Codex…", "chat.activity.codexWaiting"],
    ["Codex принял ход. Ожидаем обновления…", "chat.activity.codexAccepted"],
    ["Анализирую поток…", "chat.activity.codexAnalyzing"],
    ["Этап анализа завершён; ход продолжается.", "chat.activity.codexAnalysisComplete"],
    ["Codex прислал обновление.", "chat.activity.codexUpdated"],
    ["Команда выполнена", "chat.activity.commandCompleted"],
    ["Команда завершилась с ошибкой", "chat.activity.commandFailed"],
    ["Выполняется команда", "chat.activity.commandRunning"],
    ["Команда ожидает терминальный ввод", "chat.activity.commandWaitingForInput"],
    ["Уточнение принято.", "chat.activity.followUpAccepted"],
    ["Изменения файлов применены", "chat.activity.filesCompleted"],
    ["Изменяются файлы…", "chat.activity.filesRunning"],
    ["Файлы изменены", "chat.activity.filesCompleted"],
    ["Изменяются файлы", "chat.activity.filesRunning"],
    ["Изменение файлов не выполнено", "chat.activity.filesFailed"],
    ["Инструмент завершён", "chat.activity.toolCompleted"],
    ["Используется инструмент", "chat.activity.toolRunning"],
    ["Поиск завершён", "chat.activity.searchCompleted"],
    ["Выполняется поиск…", "chat.activity.searchRunning"],
    ["Поиск в интернете", "chat.activity.searchRunning"],
    ["Изображение изучено", "chat.activity.imageCompleted"],
    ["Изучается изображение…", "chat.activity.imageRunning"],
    ["План подготовлен.", "chat.activity.planCompleted"],
    ["Составляю план…", "chat.activity.planRunning"],
    ["Этап завершён.", "chat.activity.stageCompleted"],
    ["Ожидается ответ пользователя…", "chat.activity.waitingUser"],
    ["🔐 Ожидается подтверждение разрешений.", "chat.activity.waitingApproval"],
    ["Поток завершён.", "chat.activity.streamCompleted"],
    ["Поток остановлен или неактивен.", "chat.activity.streamInactive"],
    ["Ожидаю подтверждения завершения хода провайдером…", "chat.activity.waitingCompletion"],
    ["Контекст свёрнут", "chat.activity.contextCompleted"],
    ["Сворачивается контекст", "chat.activity.contextRunning"],
    ["Claude сворачивает контекст…", "chat.activity.claudeCompacting"],
    ["Субагент начал работу", "chat.activity.subagentStarted"],
    ["Субагент взаимодействует", "chat.activity.subagentInteracting"],
    ["Запускается субагент", "chat.activity.subagentSpawnRunning"],
    ["Субагент запущен", "chat.activity.subagentSpawned"],
    ["Запуск субагента не удался", "chat.activity.subagentSpawnFailed"],
    ["Отправляется сообщение субагенту", "chat.activity.subagentSending"],
    ["Сообщение субагенту отправлено", "chat.activity.subagentSent"],
    ["Сообщение субагенту не отправлено", "chat.activity.subagentSendFailed"],
    ["Возобновляется субагент", "chat.activity.subagentResuming"],
    ["Субагент возобновлён", "chat.activity.subagentResumed"],
    ["Субагент не возобновлён", "chat.activity.subagentResumeFailed"],
    ["Ожидание субагентов", "chat.activity.subagentsWaiting"],
    ["Ожидание субагентов завершено", "chat.activity.subagentsWaitDone"],
    ["Ожидание субагентов завершилось с ошибкой", "chat.activity.subagentsWaitFailed"],
    ["Останавливается субагент", "chat.activity.subagentClosing"],
    ["Субагент остановлен", "chat.activity.subagentClosed"],
    ["Субагент не остановлен", "chat.activity.subagentCloseFailed"],
    ["Субагент завершил работу", "chat.activity.subagentFinished"],
    ["Субагенты завершили работу", "chat.activity.subagentsFinished"],
    ["Субагент завершился с ошибкой", "chat.activity.subagentFailed"],
    ["Субагенты остановлены", "chat.activity.subagentsClosed"],
  ]);

  function activityText(value, text) {
    const key = activityCopyKeys.get(value);
    if (key) return text(key);
    const claudeTool = /^Claude использует инструмент (.+)…$/u.exec(value);
    if (claudeTool) return text("chat.activity.claudeTool", { tool: claudeTool[1] });
    const claudeThinking = /^🧠 Claude размышляет \(~(\d+) токенов\)…$/u.exec(value);
    if (claudeThinking) return text("chat.activity.claudeThinking", { count: Number(claudeThinking[1]) });
    // Retained native progress stores the icon and the Russian status together.
    const marked = /^([✓⚙] )(.+)$/u.exec(value);
    if (!marked) return value;
    const [, mark, label] = marked;
    const statusKey = activityCopyKeys.get(label);
    if (statusKey) return mark + text(statusKey);
    const command = /^Выполняется команда: (.*)$/u.exec(label);
    if (command) return mark + text("chat.activity.commandWithDetail", { command: command[1] });
    const tool = /^Инструмент (.*?) (завершён|выполняется…)$/u.exec(label);
    if (tool) return mark + text(tool[2] === "завершён"
      ? "chat.activity.namedToolCompleted" : "chat.activity.namedToolRunning", { tool: tool[1] });
    return value;
  }

  function localeFor(setting, systemLocale) {
    return setting === "system" ? automaticLocale(systemLocale) : preference(setting);
  }

  function forLocale(locale) {
    const language = automaticLocale(locale);
    if (translators.has(language)) return translators.get(language);
    const dictionary = dictionaries[language];
    const english = dictionaries.en;
    const plurals = new Intl.PluralRules(language);
    const number = new Intl.NumberFormat(language);
    const dates = new Map();
    const translator = Object.freeze({
      language,
      text(key, parameters = {}) {
        const entry = Object.hasOwn(dictionary, key) ? dictionary[key] : english[key];
        if (typeof entry !== "string" && (!entry || !Object.hasOwn(entry, "other"))) return key;
        const template = typeof entry === "string" ? entry : entry[plurals.select(parameters.count)] ?? entry.other;
        return template.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/gu, (token, name) => {
          if (!Object.hasOwn(parameters, name)) return token;
          const value = parameters[name];
          return typeof value === "number" ? number.format(value) : String(value ?? "");
        });
      },
      activityText(value) {
        return language === "ru" ? value : activityText(value, translator.text);
      },
      formatNumber(value, options) {
        return options ? new Intl.NumberFormat(language, options).format(value) : number.format(value);
      },
      formatDate(value, options) {
        const date = new Date(value);
        if (!Number.isFinite(date.getTime())) return "—";
        const key = JSON.stringify(options ?? {});
        if (!dates.has(key)) dates.set(key, new Intl.DateTimeFormat(language, options));
        return dates.get(key).format(date);
      },
    });
    translators.set(language, translator);
    return translator;
  }

  return Object.freeze({ languages, languageNames, isPreference, preference, localeFor, forLocale });
}
