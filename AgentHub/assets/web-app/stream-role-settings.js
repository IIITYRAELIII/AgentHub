(function streamRoleSettingsModule(global) {
  "use strict";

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

  global.AgentHubStreamRoleSettings = Object.freeze({
    taskAcceptanceEnabled,
    teamLeadEnabled,
    withTaskAcceptance,
    withTeamLead,
  });
})(window);
