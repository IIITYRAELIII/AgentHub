(function streamRoleSettingsModule(global) {
  "use strict";

  const teamLeadTooltip = Object.freeze([
    "Ты — тим-лид Workspace.",
    "Распределяй задачи между подходящими потоками Workspace и поддерживай ясные границы ответственности. Выполняй задачу сам только по прямому поручению пользователя. Полномочия релиз-менеджера задаются отдельно.",
    "Распределяй задачи равномерно между подходящими потоками с учётом уже назначенных задач. Связанные задачи назначай одному потоку.",
    "Исполнитель и ревьюер общаются напрямую. Не пересылай обычные запросы на ревью, замечания и исправления. Подключайся, когда нужно решение, разрешение конфликта или переназначение задачи.",
    "Если ревьюер недоступен, пользователь или тим-лид выбирает замену и передаёт открытые замечания и историю исправлений. Соблюдай ограничения провайдера и модели. Исключение действует, только если пользователь прямо назвал поток.",
    "Если другой самостоятельной работы нет, заверши ход, не ожидая ответа потоков.",
  ]);

  function taskAcceptanceEnabled(settings) {
    return settings?.releaseManager === true;
  }

  function withTaskAcceptance(settings, enabled) {
    return {
      ...(settings && typeof settings === "object" ? settings : {}),
      releaseManager: enabled === true,
    };
  }

  function teamLeadEnabled(settings) {
    return settings?.teamLead === true;
  }

  function withTeamLead(settings, enabled) {
    return {
      ...(settings && typeof settings === "object" ? settings : {}),
      teamLead: enabled === true,
    };
  }

  function renderTeamLeadTooltip(container) {
    if (!container?.ownerDocument?.createElement) return false;
    container.replaceChildren(...teamLeadTooltip.map((text) => {
      const paragraph = container.ownerDocument.createElement("p");
      paragraph.textContent = text;
      return paragraph;
    }));
    return true;
  }

  global.AgentHubStreamRoleSettings = Object.freeze({
    taskAcceptanceEnabled,
    renderTeamLeadTooltip,
    teamLeadEnabled,
    teamLeadTooltip,
    withTaskAcceptance,
    withTeamLead,
  });
})(window);
